/**
 * 手动换源共享逻辑：详情页与播放页复用。
 *
 * TVBox 里「换源」是显式选择一个不同的站点；自动换源（PlayerPage 的
 * tryFailover）只在播放失败时按后端顺序探测。这里把「找候选」和「跨源
 * 保持当前集」抽成纯函数，聚合 IO 由 `fetchSourceRows()` 统一发出，
 * 缓存与去重交给 `sourceCache`，避免面板 / 详情 / 播放各写一套搜索规则。
 */
import { MIN_TITLE_MATCH_SCORE, titleMatchScore } from "./format";
import type { Episode, PlayLine } from "./format";
import { api } from "./invoke";
import type { ResultPage, Site, SpiderRequest } from "../types/luma";

/** `spider_invoke({ siteKey: "all" })` 返回的单站结果行。 */
/**
 * 单站耗时分解（后端 `aggregate` 扇出时测量，三段共用同一时间原点）。
 *
 * 拆这三段是为了分清「长尾是我的问题还是源站的问题」：
 * - `queueMs` 长 → 并发许可不够（扇出排队），改并发度或减站点；
 * - `runMs` 长 → 源站慢/死，接近单站超时即 `timeout`，是屏蔽候选；
 * - `doneMs` → 相对本次聚合起点的完成时刻，瀑布图 X 坐标。
 */
export interface SiteTiming {
  queueMs: number;
  runMs: number;
  doneMs: number;
  status: "ok" | "failed" | "timeout";
}

export interface AggregateRow {
  /** 由 `SpiderRequest.streamId` 回带；缺省 = 旧后端/其它来源，调用方按代次过滤。 */
  streamId?: string;
  siteKey: string;
  ok: boolean;
  data?: ResultPage;
  error?: { code?: string; message?: string };
  /** 本行站点的耗时分解；缺失 = 旧后端或非聚合调用。 */
  timing?: SiteTiming;
}

/** 派生候选只需要这几个字段；缓存里保存精简行，避免整份 ResultPage 常驻。 */
export interface SourceRowLike {
  siteKey: string;
  ok: boolean;
  data?: {
    list?: {
      vod_id?: string | number | null;
      vod_name?: string | null;
      vod_remarks?: string | null;
      vod_pic?: string | null;
    }[];
  } | null;
}

export interface AggregateResult {
  results?: AggregateRow[];
  ok?: number;
  failed?: number;
  skipped?: number;
  total?: number;
  tookMs?: number;
  /** 总预算耗尽被 abort、连回包都没来得及的站点 key（配置层屏蔽的候选）。 */
  dropped?: string[];
}

/** 一个可切换的片源：站点 + 该站里的影片条目。 */
export interface SourceOption {
  siteKey: string;
  siteName: string;
  runtime?: Site["runtime"];
  vodId: string;
  vodName: string;
  remarks?: string;
  pic?: string;
  /** 片名相关度 0..3，见 titleMatchScore。 */
  matchScore: number;
  /**
   * 该候选的线路数 / 最全线路的集数。只有 `sourceCache.warmDetails` 已经预热过
   * 详情的候选才有（面板打开时并发热前几条匹配候选），未热的留空，UI 不显示占位。
   */
  lineCount?: number;
  episodeCount?: number;
}

export interface SourceSearchStats {
  /** 实际参与检索的站点数（后端报告值，缺失时用前端可用站点数兜底）。 */
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  tookMs: number;
  /** 片名相关度 >= 2 的候选数。 */
  matched: number;
}

export const EMPTY_SOURCE_STATS: SourceSearchStats = {
  total: 0,
  ok: 0,
  failed: 0,
  skipped: 0,
  tookMs: 0,
  matched: 0,
};

/** 站点在候选列表里展示所需的字段子集；单测构造更轻。 */
export type SourceSite = Pick<Site, "key" | "name" | "runtime" | "enabled">;

/**
 * 聚合结果 → 每站一条最佳候选。
 *
 * 真实配置里的坑：部分站点无匹配时返回整页推荐，另一些做单字模糊匹配。
 * 因此按 titleMatchScore 过滤，并只保留每站得分最高的条目；不删除站点，
 * 由 UI 决定要不要展示相关度 1 的弱匹配。
 */
export function collectSourceOptions(
  rows: readonly SourceRowLike[] | undefined,
  keyword: string,
  sites: readonly SourceSite[],
  excludeSiteKey?: string,
  minScore = 1,
): SourceOption[] {
  const byKey = new Map(sites.map((site) => [site.key, site]));
  const best = new Map<string, SourceOption>();

  for (const row of rows ?? []) {
    if (!row.ok || !row.data?.list?.length) {
      continue;
    }
    if (excludeSiteKey && row.siteKey === excludeSiteKey) {
      continue;
    }
    const site = byKey.get(row.siteKey);
    // 运行配置已屏蔽 jvm（Android dex/jar）源；后端不会返回它们，这里再兜一层。
    if (site && (!site.enabled || site.runtime === "jvm")) {
      continue;
    }
    for (const vod of row.data.list) {
      if (!vod.vod_id || !vod.vod_name) {
        continue;
      }
      const score = titleMatchScore(vod.vod_name, keyword);
      if (score < minScore) {
        continue;
      }
      const previous = best.get(row.siteKey);
      if (previous && previous.matchScore >= score) {
        continue;
      }
      best.set(row.siteKey, {
        siteKey: row.siteKey,
        siteName: site?.name || row.siteKey,
        runtime: site?.runtime,
        vodId: String(vod.vod_id),
        vodName: vod.vod_name,
        remarks: vod.vod_remarks || undefined,
        pic: vod.vod_pic || undefined,
        matchScore: score,
      });
    }
  }

  return [...best.values()].sort(
    (a, b) =>
      b.matchScore - a.matchScore ||
      a.siteName.localeCompare(b.siteName, "zh-CN"),
  );
}

/** 一次聚合 IPC 取回原始行；换源缓存与手动检索共用，便于复用同一次结果。 */
export async function fetchSourceRows(
  keyword: string,
  sites: readonly Site[],
  timeoutMs = 20_000,
  invoke: (req: SpiderRequest) => Promise<unknown> = api.spiderInvoke,
): Promise<{ rows: AggregateRow[]; stats: SourceSearchStats }> {
  const word = keyword.trim();
  const eligible = sites.filter(
    (site) =>
      site.enabled &&
      site.runtime !== "jvm" &&
      // 显式 `searchable: 0` 的源不参与聚合搜索（后端同一口径，这里只为
      // 提前短路与统计对齐）。缺省不算：配置常不写这个字段。
      site.searchableDeclared !== false,
  );
  if (!word || eligible.length === 0) {
    return { rows: [], stats: { ...EMPTY_SOURCE_STATS } };
  }

  const agg = (await invoke({
    siteKey: "all",
    method: "searchContent",
    args: [word, false, 1],
    timeoutMs,
  })) as AggregateResult;

  const rows = agg.results ?? [];
  const options = collectSourceOptions(rows, word, sites);
  return {
    rows,
    stats: {
      total: agg.total ?? eligible.length,
      ok: agg.ok ?? eligible.length,
      failed: agg.failed ?? 0,
      skipped: agg.skipped ?? 0,
      tookMs: agg.tookMs ?? 0,
      matched: options.filter((item) => item.matchScore >= MIN_TITLE_MATCH_SCORE).length,
    },
  };
}

/** 剧集名里的第一个阿拉伯数字；「第01集」「1」「EP 01」都归一成 1。 */
export function episodeNumber(name: string | null | undefined): number | null {
  const match = String(name ?? "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

export interface MatchedEpisode {
  line: PlayLine;
  episode: Episode;
  /** 在该线路内的序号。 */
  index: number;
}

/**
 * 换源后尽量续播同一集：同名 → 同集号 → 同序号 → 第一条。
 * 找不到任何剧集时返回 null，由调用方提示「该源没有可播放剧集」。
 */
export function pickMatchingEpisode(
  lines: PlayLine[],
  current: { name?: string; index?: number },
): MatchedEpisode | null {
  const all = lines.flatMap((line) =>
    line.episodes.map((episode, index) => ({ line, episode, index })),
  );
  if (all.length === 0) {
    return null;
  }

  const name = current.name?.trim();
  if (name) {
    const exact = all.find((item) => item.episode.name.trim() === name);
    if (exact) {
      return exact;
    }
    const number = episodeNumber(name);
    if (number !== null) {
      const byNumber = all.find(
        (item) => episodeNumber(item.episode.name) === number,
      );
      if (byNumber) {
        return byNumber;
      }
    }
  }
  const index = Math.min(Math.max(current.index ?? 0, 0), all.length - 1);
  return all[index];
}

/** 所有线路的剧集总数；用于详情页「共 N 集」。 */
export function countEpisodes(lines: PlayLine[]): number {
  return lines.reduce((total, line) => total + line.episodes.length, 0);
}
