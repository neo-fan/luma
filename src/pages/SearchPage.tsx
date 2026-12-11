import { FolderOpen, Search, SearchX } from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import { SHORT_UI_TICK_MS } from "../lib/constants";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Navigate } from "../lib/nav";
import Empty from "../components/Empty";
import ErrorBar from "../components/ErrorBar";
import Icon from "../components/Icon";
import IconButton from "../components/IconButton";
import SiteSelect, { ALL_SITES } from "../components/SiteSelect";
import SearchSkeleton from "../components/Skeleton";
import VodCard from "../components/VodCard";
import { api, errorMessage, toAppError } from "../lib/invoke";
import { usePageState } from "../lib/usePageState";
import { MIN_TITLE_MATCH_SCORE, rankByTitle, titleMatchScore } from "../lib/format";
import { favoriteFirst } from "../lib/siteFavorites";
import { capItems } from "../lib/listLimits";
import { scopeBySite } from "../lib/searchScope";
import { putDetailSeed } from "../lib/handoff";
import {
  clearSearchHistory,
  pushSearchHistory,
  readSearchHistory,
  removeSearchHistory,
} from "../lib/searchHistory";
import { publishSearchResults } from "../lib/sourceCache";
import { useAppStore } from "../stores/appStore";
import { classifyFailure, groupFailures } from "../lib/failureReason";
import { log } from "../lib/logger";
import type { Site, VodInfo } from "../types/luma";
import type { AggregateResult, AggregateRow } from "../lib/sources";

// 流式全站搜索不限总墙钟：每站受后端默认 15s 单站超时约束，
// 结果陆续上屏、全部站点跑完才收尾；用户随时可取消。

/** 一次搜索最多保留的卡片数；统计仍按全量结果，界面明确提示截断。 */
const MAX_SEARCH_HITS = 1200;

interface SearchPageProps {
  sites: Site[];
  navigate: Navigate;
  /** 带着片名跳进来（空详情页的「全站搜索此片」）：落地即搜一次。 */
  initialKeyword?: string;
}

interface SearchHit {
  siteKey: string;
  siteName: string;
  vod: VodInfo;
  /** 片名与关键词的相关度，见 titleMatchScore；用于置顶和「只看匹配」。 */
  matchScore: number;
}

/** 聚合失败的一行：够用户判断「是源挂了还是我关键词错了」，也够我们定位。 */
interface FailureRow {
  siteKey: string;
  siteName: string;
  /** 归类后的短标签（如「源站超时」）——界面只展示这个。 */
  message: string;
  /** 一句话解释这类失败（如「单站超时 15 秒」）。 */
  detail: string;
  /** 原始报错全文——只进日志与「复制诊断」，不进界面。 */
  raw: string;
  /** 单站重试进行中。 */
  busy?: boolean;
}

/** 搜索页：单站点直连，全部站点走后端一次并发聚合。 */
export default function SearchPage({
  sites,
  navigate,
  initialKeyword,
}: SearchPageProps) {
  // 选剧 → 详情弹框（不跳路由）；弹框里点播放才跳播放路由。
  const openDetailModal = useAppStore((s) => s.openDetailModal);
  // P2: jar sites are dispatchable now. Keep them selectable so a failing
  // source shows its reason instead of silently disappearing from the list.
  const selectableSites = sites.filter((item) => item.enabled);
  // 聚合搜索要 12~20 秒；点进详情再返回时不应把结果清空重搜。
  // 只有 loading / error 是瞬时状态，其余都留在页面快照里。
  const K = "search:state:";
  const [keyword, setKeyword] = usePageState<string>(`${K}keyword`, "");
  // A 100-site config makes single-site search the wrong default: users expect
  // one keyword to cover the whole active config.
  const [target, setTarget] = usePageState<string>(`${K}target`, ALL_SITES);
  const [hits, setHits] = usePageState<SearchHit[]>(`${K}hits`, []);
  const [matchCount, setMatchCount] = usePageState<number>(`${K}matchCount`, 0);
  /** 截断前的总数与提示标记：统计按全量算，显示只保留前 MAX_SEARCH_HITS 条。 */
  const [totalHits, setTotalHits] = usePageState<number>(`${K}totalHits`, 0);
  const [hitsTruncated, setHitsTruncated] = usePageState<boolean>(
    `${K}hitsTruncated`,
    false,
  );
  /**
   * 视图偏好，跨搜索保留；不改后端返回，只影响渲染哪些卡片。
   * 默认收敛到片名匹配：搜索过程中流式上屏的无关推荐不进可见列表，
   * 用户可以关掉开关查看各站点返回的原始结果。
   */
  const [onlyMatches, setOnlyMatches] = usePageState<boolean>(
    `${K}onlyMatches`,
    true,
  );
  const [failures, setFailures] = usePageState<number>(`${K}failures`, 0);
  /** 因配置规则被跳过（禁用 / 屏蔽的源）的站点数：与「失败」分开报，不混算。 */
  const [skipped, setSkipped] = usePageState<number>(`${K}skipped`, 0);
  /** 源级降级原因（规格 14 节）：按出现次数取前三条，避免刷屏。 */
  const [failureReasons, setFailureReasons] = usePageState<string[]>(
    `${K}failureReasons`,
    [],
  );
  /** 逐站失败明细：用户能看到是哪一站、什么错，并对单站重试。 */
  const [failureRows, setFailureRows] = usePageState<FailureRow[]>(
    `${K}failureRows`,
    [],
  );
  const [showFailures, setShowFailures] = useState(false);
  /** 站点响应的展示口径（与日志的 aggregateStats 同源，这里只给 UI 读）。 */
  const [siteStats, setSiteStats] = useState({ total: 0, ok: 0 });
  const [progress, setProgress] = usePageState<string>(`${K}progress`, "");
  const [searched, setSearched] = usePageState<boolean>(`${K}searched`, false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  /** 等待期已耗时（秒），驱动进度条文案；每次搜索/取消都重新起表。 */
  const [elapsed, setElapsed] = useState(0);
  /**
   * 计时纪元：每次真正开始一次搜索就递增，计时 effect 依赖它（而不是 loading）。
   * 只依赖 loading 时，「搜索中改词重搜」loading 保持 true → effect 不重跑 →
   * 计时器沿用上次的 startedAt 继续累加，表现为「重新搜索了却还显示已等待 54 秒」。
   */
  const [timerEpoch, setTimerEpoch] = useState(0);
  /**
   * 搜索代次。后端没有中断通道（一次 IPC 扇出到底），所以「取消」和
   * 「搜索中改词重搜」都是纯前端语义：递增代次 → 旧请求的迟到结果（含
   * 流式 chunk）整批丢弃，新请求立刻开始。源站请求仍会跑完，换取的是
   * 用户不用先点取消、也不用干等 20 秒。
   */
  const searchGenRef = useRef(0);
  /** 搜索输入框 ref：清除后把焦点拉回，方便立刻重输。 */
  const inputRef = useRef<HTMLInputElement>(null);
  /** 用户实际搜过的词，跨重启保留；与页面快照分开存。 */
  const [recent, setRecent] = useState<string[]>(() => readSearchHistory());
  /** 最近搜索默认只铺一行，多了折叠；展开状态是临时的，不必跨页保留。 */
  const [recentExpanded, setRecentExpanded] = useState(false);

  /**
   * 所有 hits 写入都走这里：先按全量算匹配数，再截断显示列表。
   * 流式批、收尾全量、单站重试三条路径若不共用，任何一条漏掉都会把几千条
   * 结果重新塞回 renderer——这里必须是唯一出口。
   */
  const commitHits = useCallback(
    (ranked: SearchHit[]) => {
      setMatchCount(ranked.filter((hit) => hit.matchScore >= MIN_TITLE_MATCH_SCORE).length);
      const capped = capItems(ranked, MAX_SEARCH_HITS);
      setTotalHits(capped.total);
      setHitsTruncated(capped.truncated);
      setHits(capped.items);
    },
    [setHits, setMatchCount, setTotalHits, setHitsTruncated],
  );

  // 等待期计时：每次搜索（timerEpoch 递增）都从 0 重新起表，500ms 粒度足够。
  // 依赖 timerEpoch 而非 loading：改词重搜时 loading 不变，只有纪元能感知新搜索。
  useEffect(() => {
    if (!loading) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsed(Math.round((Date.now() - startedAt) / 1000));
    }, SHORT_UI_TICK_MS);
    return () => window.clearInterval(timer);
    // loading 进依赖仅为「结束即停 / 取消即停」；重搜由 timerEpoch 触发重起。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timerEpoch, loading]);

  const runSearch = async (wordOverride?: string) => {
    const word = (wordOverride ?? keyword).trim();
    if (!word) {
      setError("请输入搜索关键词");
      return;
    }
    const gen = searchGenRef.current + 1;
    searchGenRef.current = gen;
    // 每次新搜索都推进计时纪元：无论上一次 loading 是否结束，计时从 0 重来。
    setTimerEpoch(gen);
    const alive = () => searchGenRef.current === gen;
    // 提交一次就记一次（即使这次失败，用户意图也值得保留）。
    setRecent(pushSearchHistory(word));
    const startedAt = Date.now();
    /** 聚合统计（日志用）；单站搜索补一条等价结构。 */
    let aggregateStats: {
      total: number;
      ok: number;
      failed: number;
      skipped: number;
      tookMs: number;
    } | null = null;
    setLoading(true);
    setError("");
    setSearched(false);
    setFailures(0);
    setSkipped(0);
    setFailureReasons([]);
    setFailureRows([]);
    setShowFailures(false);
    setSiteStats({ total: 0, ok: 0 });
    setHits([]);
    setMatchCount(0);
    setTotalHits(0);
    setHitsTruncated(false);
    setProgress("");

    try {
      const merged: SearchHit[] = [];
      /** 原始失败详情：只进日志，界面用归类后的标签。 */
      const rawFailures: Array<{ code?: string; message?: string }> = [];
      /** 掐掉未触发的流式合批（收尾/取消时必须调，避免旧数组回退最终结果）。 */
      let cancelStreamFlush: (() => void) | null = null;

      if (target !== ALL_SITES) {
        const site = selectableSites.find((item) => item.key === target);
        if (!site) {
          setError("所选站点不可用，请重新选择");
          return;
        }
        const result = await api.search(site.key, word, 1);
        if (!alive()) {
          // 已被取消 / 被新一次搜索取代：迟到的结果整批丢弃。
          log.info("search result discarded after cancel", {
            keyword: word.slice(0, 60),
            scope: target,
          });
          return;
        }
        for (const vod of result.list ?? []) {
          merged.push({
            siteKey: site.key,
            siteName: site.name,
            vod,
            matchScore: titleMatchScore(vod.vod_name, word),
          });
        }
        aggregateStats = {
          total: 1,
          ok: 1,
          failed: 0,
          skipped: 0,
          tookMs: Date.now() - startedAt,
        };
        setSiteStats({ total: 1, ok: 1 });
      } else {
        if (selectableSites.length === 0) {
          setError("请先导入一份订阅");
          return;
        }
        setProgress(`正在检索 ${selectableSites.length} 个站点…`);
        const names = new Map(
          selectableSites.map((item) => [item.key, item.name]),
        );
        const seen = new Set<string>();
        /** 流式增量（到达序）：每个 chunk 到达就并进 hits 上屏，不等全站。 */
        const streamed: SearchHit[] = [];
        const streamedFailures: Array<{ code?: string; message?: string }> = [];
        const streamedRows: FailureRow[] = [];
        let streamOk = 0;
        let streamFailed = 0;
        /**
         * 流式刷新节流：100+ 站每站一个 chunk，逐站全量重排 + setHits 会在几秒内
         * 触发上百次全列表调和（几千条元素）。80ms 合批对观感无影响，主线程省一个量级。
         */
        let flushTimer: number | null = null;
        const flushHits = () => {
          flushTimer = null;
          if (!alive()) return;
          // 每条在入列时已算过 matchScore，传 scoreOf 复用，省掉上百次正则重算。
          const ranked = favoriteFirst(
            rankByTitle(
              streamed,
              word,
              (hit) => hit.vod.vod_name,
              (hit) => hit.matchScore,
            ),
            (hit) => hit.siteKey,
          );
          commitHits(ranked);
          setSearched(true);
        };
        const scheduleHits = () => {
          if (flushTimer !== null) return;
          flushTimer = window.setTimeout(flushHits, 80);
        };
        cancelStreamFlush = () => {
          if (flushTimer !== null) {
            window.clearTimeout(flushTimer);
            flushTimer = null;
          }
        };
        /** 把一批成功/失败结果并入界面（去重 + 相关度重排 + 失败明细）。 */
        const absorbChunk = (row: AggregateRow) => {
          if (row.ok) {
            streamOk += 1;
            let added = false;
            for (const vod of row.data?.list ?? []) {
              const id = vod.vod_id ? `${row.siteKey}:${vod.vod_id}` : "";
              if (id && seen.has(id)) continue;
              if (id) seen.add(id);
              streamed.push({
                siteKey: row.siteKey,
                siteName: names.get(row.siteKey) ?? row.siteKey,
                vod,
                matchScore: titleMatchScore(vod.vod_name, word),
              });
              added = true;
            }
            if (added) {
              // 每批都按片名相关度稳定重排：先到的精确命中保持置顶，
              // 后到的按分数插队（陆续出来、始终有序）。
              // 收藏源优先：同一部片在多个站都有时，先把用户收藏过的站排上来；
              // 站内仍按片名相关度（favoriteFirst 稳定排序，不动同组顺序）。
              scheduleHits();
            }
          } else {
            streamFailed += 1;
            const raw = row.error?.message || row.error?.code || "未知错误";
            streamedFailures.push({ code: row.error?.code, message: raw });
            const reason = classifyFailure(row.error?.code, raw);
            streamedRows.push({
              siteKey: row.siteKey,
              siteName: names.get(row.siteKey) ?? row.siteKey,
              message: reason.label,
              detail: reason.hint,
              raw,
            });
            setFailureRows(
              streamedRows.sort((a, b) =>
                a.siteName.localeCompare(b.siteName, "zh-Hans-CN"),
              ),
            );
            setFailures(streamedRows.length);
            setFailureReasons(
              groupFailures(streamedFailures)
                .slice(0, 3)
                .map((group) => `${group.label}（${group.count} 个站点）`),
            );
          }
          setProgress(
            `已响应 ${streamOk + streamFailed}/${selectableSites.length} · 已出 ${streamed.length} 条`,
          );
          // 流式阶段就同步站点统计：否则「有命中但还在搜」时状态条只有条数，
          // 看不出后面还有多少站点没回（剩余的会继续补结果）。
          setSiteStats({
            total: selectableSites.length,
            ok: streamOk,
          });
        };
        // 流式订阅要在发请求前挂上：后端每完成一个站点就推一行。
        const unlisten = await api.onSearchChunk((row) => {
          // 只收本代次的 chunk：改词重搜后上一轮的站点仍会陆续回包，
          // 没有 streamId 过滤的话旧词的结果会混进新词列表。
          if (alive() && row.streamId === String(gen)) {
            absorbChunk(row);
          }
        });
        try {
          // 一次 IPC 让 Rust 并发扇出；串行逐站调用在 100+ 站点的配置下要等几分钟。
          // 不传 timeoutMs：流式模式不限总墙钟，每站用后端默认 15s 单站超时。
          const agg = (await api.spiderInvoke({
            siteKey: "all",
            method: "searchContent",
            args: [word, false, 1],
            stream: true,
            streamId: String(gen),
          })) as AggregateResult;
          if (!alive()) {
            // 被取消 / 被新搜索取代：迟到的聚合结果整批丢弃。
            log.info("search result discarded after cancel", {
              keyword: word.slice(0, 60),
              scope: "all",
            });
            return;
          }
          await finalizeAggregate(agg, names);
        } finally {
          unlisten();
          if (flushTimer !== null) {
            window.clearTimeout(flushTimer);
            flushTimer = null;
          }
        }

        async function finalizeAggregate(
          agg: AggregateResult,
          names: Map<string, string>,
        ) {
          // 对账用独立的去重集（流式期的 seen 已含全部增量，复用会把
          // 整份结果误判成重复）；条目写进**外层 merged**——runSearch 末尾
          // 的 commitHits(ranked) 读的是它。
          const finalSeen = new Set<string>();
          for (const row of agg.results ?? []) {
            if (!row.ok) {
              continue;
            }
            for (const vod of row.data?.list ?? []) {
              // A site can appear in several aggregate rows, and some sources
              // repeat an id. De-duplicate before rendering so no duplicate
              // cards show up; entries without an id are left untouched.
              const id = vod.vod_id ? `${row.siteKey}:${vod.vod_id}` : "";
              if (id && finalSeen.has(id)) {
                continue;
              }
              if (id) {
                finalSeen.add(id);
              }
              merged.push({
                siteKey: row.siteKey,
                siteName: names.get(row.siteKey) ?? row.siteKey,
                vod,
                matchScore: titleMatchScore(vod.vod_name, word),
              });
            }
          }
          setProgress(
            `${agg.ok ?? 0}/${agg.total ?? selectableSites.length} 个站点响应，耗时 ${((agg.tookMs ?? 0) / 1000).toFixed(1)} 秒`,
          );
          // 搜索结果就是换源候选：立刻发布给 sourceCache，点进详情后
          // 换源图标直接读缓存，不必再发一次 20s 全站聚合。
          // 单站搜索只覆盖一个站点，不发布（否则会被误判为「已检索全站」），
          // 由详情页的后台预取补全。
          publishSearchResults(
            word,
            agg.results ?? [],
            selectableSites,
            {
              total: agg.total ?? selectableSites.length,
              ok: agg.ok ?? 0,
              failed: agg.failed ?? 0,
              skipped: agg.skipped ?? 0,
              tookMs: agg.tookMs ?? 0,
              matched: 0, // 由 sourceCache 按当前片名重算
            },
            "search",
          );
          // 后端可能一个站点都没跑（active 配置为空 / 站点全被过滤）。
          // 静默显示空结果会让人以为是片源没搜到，明确提示去重新导入。
          if (agg.total === 0) {
            setError("当前订阅没有可搜索的站点，请到「设置」重新导入订阅");
          }
          // 失败原因归类：原始报错（完整 URL、协议名、解析器行列号）**不进界面**，
          // 只归类成「源站超时 / 需要验证码 / 内容无法解析」这类人能懂的说法；
          // 原文保留在 row.raw 里，供日志与「复制诊断」用。
          const breakdown: FailureRow[] = [];
          for (const row of agg.results ?? []) {
            if (row.ok) {
              continue;
            }
            const raw = row.error?.message || row.error?.code || "未知错误";
            rawFailures.push({ code: row.error?.code, message: raw });
            const reason = classifyFailure(row.error?.code, raw);
            breakdown.push({
              siteKey: row.siteKey,
              siteName: names.get(row.siteKey) ?? row.siteKey,
              message: reason.label,
              detail: reason.hint,
              raw,
            });
          }
          // 摘要按类型聚合成「源站超时（22 个站点）」，不再逐条罗列原始报错。
          setFailureReasons(
            groupFailures(rawFailures)
              .slice(0, 3)
              .map((group) => `${group.label}（${group.count} 个站点）`),
          );
          // 明细按站点名排序：用户找「某某站怎么没结果」时能直接扫。
          setFailureRows(
            breakdown.sort((a, b) =>
              a.siteName.localeCompare(b.siteName, "zh-Hans-CN"),
            ),
          );
          // 计数口径与明细对齐：**只算真正失败的源**。
          // 原先把 skipped（按配置规则跳过的禁用源）也算进「失败」，
          // 于是摘要写 41 个失败、明细只列 5 行，用户会问「另外 36 个去哪了」。
          // skipped 单独作为「已跳过」说明，不再冒充失败。
          setFailures(breakdown.length);
          setSkipped(agg.skipped ?? 0);
          aggregateStats = {
            total: agg.total ?? 0,
            ok: agg.ok ?? 0,
            failed: agg.failed ?? 0,
            skipped: agg.skipped ?? 0,
            tookMs: agg.tookMs ?? 0,
          };
          setSiteStats({ total: agg.total ?? 0, ok: agg.ok ?? 0 });
        }
      }

      if (!alive()) {
        return;
      }
      // 源站回退推荐列表 / 单字模糊匹配会把精确命中冲到几十条之后。
      // 先按片名相关度稳定置顶，再交给 UI；不丢弃任何结果。
      // 收尾用对账后的 merged 全量结果，需先掐掉未触发的流式合批，
      // 否则它会在最终 setHits 之后用旧数组把结果回退。
      cancelStreamFlush?.();
      cancelStreamFlush = null;
      const ranked = rankByTitle(merged, word, (hit) => hit.vod.vod_name);
      commitHits(ranked);
      setSearched(true);
      log.info("search done", {
        keyword: word.slice(0, 60),
        scope: target === ALL_SITES ? "all" : target,
        ...(aggregateStats ?? {}),
        hits: ranked.length,
        matched: ranked.filter((hit) => hit.matchScore >= MIN_TITLE_MATCH_SCORE).length,
        elapsedMs: Date.now() - startedAt,
        // 归类后的分组计数：便于事后按类型统计（超时/验证码/解析…）。
        failureGroups: groupFailures(rawFailures).map(
          (g) => `${g.kind}:${g.count}`,
        ),
      });
      // 原始报错全文只进日志（界面已换成归类后的中文标签）。
      if (rawFailures.length > 0) {
        log.info("search failure details", {
          keyword: word.slice(0, 60),
          failures: rawFailures.map((f) => ({
            code: f.code ?? "",
            message: (f.message ?? "").slice(0, 300),
          })),
        });
      }
    } catch (err) {
      if (!alive()) {
        return;
      }
      const appError = toAppError(err);
      setFailures(1);
      // 界面只出归类结论：原始 message 里常带完整请求 URL 与解析器行列号，
      // 直出会让搜索页变成日志（原文留在下面这行 warn 里）。
      setError(
        `搜索失败（${classifyFailure(appError.code, appError.message).label}）`,
      );
      log.warn("search failed", {
        keyword: word.slice(0, 60),
        message: appError.message,
      });
    } finally {
      // 旧请求结束时不能把新请求的 loading 关掉。
      if (alive()) {
        setLoading(false);
      }
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // 搜索中允许直接改词重搜：新一次 runSearch 会递增代次，旧结果整批作废。
    void runSearch();
  };

  /** 取消等待：递增代次让迟到的结果失效，立即退出等待态。 */
  const onCancel = () => {
    if (!loading) {
      return;
    }
    searchGenRef.current += 1;
    setLoading(false);
    setProgress("");
    log.info("search cancelled by user");
  };

  /** 点历史词直接重搜：setKeyword 是异步的，所以把词显式传给 runSearch。 */
  const onRecentPick = (word: string) => {
    setKeyword(word);
    void runSearch(word);
  };

  /**
   * 输入框内嵌的 ×：有内容时才出现。点击清空关键词，并复位搜索结果/状态——
   * 否则「空关键词 + 残留结果」会停在页面上，用户不知道算搜了还是没搜。
   * 同时递增代次让可能的在途搜索作废，避免旧结果随后又冒出来。
   */
  const onClear = () => {
    searchGenRef.current += 1;
    setLoading(false);
    setProgress("");
    setKeyword("");
    setHits([]);
    setMatchCount(0);
    setTotalHits(0);
    setHitsTruncated(false);
    setOnlyMatches(false);
    setFailures(0);
    setSkipped(0);
    setFailureReasons([]);
    setFailureRows([]);
    setShowFailures(false);
    setSearched(false);
    setError("");
    inputRef.current?.focus();
  };

  const onRecentClear = () => setRecent(clearSearchHistory());
  const onRecentRemove = (word: string) => setRecent(removeSearchHistory(word));

  /**
   * 带着片名跳进来（空详情页的「全站搜索此片」）时落地即搜一次。
   * - 用 ref 记住已自动搜过的词：dev 的 StrictMode 会把 effect 跑两遍，
   *   聚合搜索白烧一轮 20 秒；重复渲染同理。
   * - 与当前 keyword 相同时不重搜：用户可能只是从结果页点回搜索页。
   */
  const bootKeywordRef = useRef("");
  useEffect(() => {
    const word = (initialKeyword || "").trim();
    if (!word || bootKeywordRef.current === word) {
      return;
    }
    bootKeywordRef.current = word;
    setKeyword(word);
    if (word !== keyword.trim()) {
      void runSearch(word);
    }
    // keyword / runSearch 故意不列依赖：这里只关心「跳进来时带的是哪个词」。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialKeyword]);

  /**
   * 单站重试：聚合时超时的慢源往往单独再跑一次就能出结果。成功则把结果
   * 合并进当前列表（仍按片名相关度排序），并把该站从失败明细里移除。
   */
  const retrySite = async (row: FailureRow) => {
    const word = keyword.trim();
    if (!word) {
      return;
    }
    setFailureRows((current) =>
      current.map((item) =>
        item.siteKey === row.siteKey ? { ...item, busy: true } : item,
      ),
    );
    try {
      const result = await api.search(row.siteKey, word, 1, true);
      const added: SearchHit[] = (result.list ?? []).map((vod) => ({
        siteKey: row.siteKey,
        siteName: row.siteName,
        vod,
        matchScore: titleMatchScore(vod.vod_name, word),
      }));
      const merged = rankByTitle(
        [...hits, ...added],
        word,
        (hit) => hit.vod.vod_name,
      );
      // 同一站可能重复点重试；按 (siteKey, vodId) 去重后再落盘。
      const deduped: SearchHit[] = [];
      const seen = new Set<string>();
      for (const hit of merged) {
        const id = `${hit.siteKey}:${hit.vod.vod_id}`;
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        deduped.push(hit);
      }
      commitHits(deduped);
      setFailureRows((current) =>
        current.filter((item) => item.siteKey !== row.siteKey),
      );
      setFailures((count) => Math.max(0, count - 1));
      log.info("search retry ok", {
        siteKey: row.siteKey,
        hits: added.length,
        keyword: word.slice(0, 60),
      });
    } catch (err) {
      // 重试失败：界面同样只显示归类后的标签，原始报错进日志。
      const raw = errorMessage(err);
      const reason = classifyFailure(undefined, raw);
      setFailureRows((current) =>
        current.map((item) =>
          item.siteKey === row.siteKey
            ? {
                ...item,
                busy: false,
                message: reason.label,
                detail: reason.hint,
                raw,
              }
            : item,
        ),
      );
      log.warn("search retry failed", {
        siteKey: row.siteKey,
        keyword: word.slice(0, 60),
        message: raw,
      });
    }
  };

  // 默认收敛到片名匹配：搜索过程中流式上屏时就只展示命中的条目，
  // 把源站「无匹配时回退整页推荐」的无关卡片挡在可见列表之外。
  // 关口只放在渲染层，hits 始终保留全量——用户关掉开关还能看原始结果。
  //
  // 站点下拉同样在渲染层收敛：选了某一站就立刻只看这一站的结果，
  // 不必再点一次「搜索」重跑一遍 12~20 秒的聚合（切回全部站点即还原）。
  const scopedSite = target === ALL_SITES ? null : selectableSites.find((item) => item.key === target);
  const scopedSiteName = scopedSite?.name ?? target;
  const scopedHits = scopeBySite(hits, target, ALL_SITES);
  /** 该站本次是否失败：决定空态文案是「没条目」还是「源挂了」。 */
  const scopedFailure = scopedSite
    ? failureRows.find((row) => row.siteKey === scopedSite.key)
    : undefined;
  const visibleHits = onlyMatches
    ? scopedHits.filter((hit) => hit.matchScore >= MIN_TITLE_MATCH_SCORE)
    : scopedHits;
  /** 头部主结论跟随收敛：选了站点就报这一站的命中数，否则仍报全局。 */
  const scopeMatchCount =
    target === ALL_SITES
      ? matchCount
      : scopedHits.filter((hit) => hit.matchScore >= MIN_TITLE_MATCH_SCORE).length;

  /**
   * 状态条右侧的诊断统计，逐项只在有意义时出现，用 ` · ` 连接。
   * 全部为空时不留尾巴分隔符——否则完成态会显示「12 个失败 · 」。
   */
  const statsLine = [
    // 收敛到某一站时，先报「在看哪一站、这一站多少条」：全局的
    // 「47/70 站点 · 共 346 条」在这个视图下只会和卡片数打架。
    scopedSite
      ? `${scopedSiteName} · ${scopedHits.length} 条`
      : siteStats.total > 0
        ? `${siteStats.ok}/${siteStats.total} 站点`
        : "",
    // 总条数等于命中数时只报命中数，不把同一个数字说两遍。
    !scopedSite && hits.length > 0 && (totalHits || hits.length) !== matchCount
      ? `共 ${totalHits || hits.length} 条`
      : "",
    hitsTruncated ? `仅显示前 ${hits.length} 条` : "",
    // 失败数由右侧「查看 N 个失败源」按钮承担；少于 3 个时按钮不出现，
    // 才在统计里提一句，避免同一个数字在相邻位置说两遍。
    failures > 0 && failureRows.length < 3 ? `${failures} 个失败` : "",
    skipped > 0 ? `${skipped} 个跳过` : "",
    loading ? `已等待 ${elapsed} 秒` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="page">
      {/* 页头 + 搜索条在滚动区之外：翻结果时还能改词、换站、再搜一次。 */}
      <header className="page-head">
        <h1 className="page-title">搜索</h1>
      </header>

      <form className="search-bar" onSubmit={onSubmit}>
        <div
          className={`search-input-wrap${keyword.trim() !== "" ? " has-clear" : ""}`}
        >
          <input
            ref={inputRef}
            className="input"
            type="text"
            value={keyword}
            placeholder="输入片名关键词"
            onChange={(event) => setKeyword(event.target.value)}
          />
          {keyword.trim() !== "" ? (
            <button
              type="button"
              className="search-clear"
              aria-label="清除搜索"
              title="清除搜索"
              onClick={onClear}
            >
              <Icon name="close" />
            </button>
          ) : null}
        </div>
        <SiteSelect
          sites={selectableSites}
          value={target}
          onChange={setTarget}
        />
        {/* 等待中也能提交：这次提交会打断上一次，不用先点「取消」。 */}
        <button type="submit" className="btn btn--primary">
          <Icon name="search" />
          {loading ? "重新搜索" : "搜索"}
        </button>
      </form>
      <div className="page-body">
        {recent.length > 0 ? (
          <div className="recent-searches">
            <div className="recent-searches__head">
              <span className="recent-searches__label">最近搜索</span>
              {recent.length > 6 ? (
                <button
                  type="button"
                  className="recent-searches__toggle"
                  onClick={() => setRecentExpanded((value) => !value)}
                >
                  {recentExpanded ? "收起" : `展开全部 ${recent.length}`}
                </button>
              ) : null}
              <IconButton
                name="trash"
                label="清空最近搜索"
                size="sm"
                tone="danger"
                onClick={onRecentClear}
              />
            </div>
            <div className="recent-row">
              {(recentExpanded ? recent : recent.slice(0, 6)).map((word) => (
                <span className="recent-chip" key={word}>
                  <button
                    type="button"
                    className="recent-chip__word"
                    title={word}
                    onClick={() => onRecentPick(word)}
                  >
                    {word}
                  </button>
                  <button
                    type="button"
                    className="recent-chip__remove"
                    aria-label={`删除搜索词 ${word}`}
                    title="删除"
                    onClick={() => onRecentRemove(word)}
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {!loading && !searched && keyword.trim() === "" ? (
          selectableSites.length > 0 ? (
            <Empty
              icon={Search}
              title="输入片名或关键词开始搜索"
              description="默认跨全部已启用站点检索；也可以在上方选一个站点，只搜这一个。"
            />
          ) : (
            <Empty
              icon={FolderOpen}
              title="还没有可搜索的站点"
              description="导入一份订阅后，这里会跨站点检索片名与剧集。"
              action={
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => navigate({ name: "settings" })}
                >
                  去导入配置
                </button>
              }
            />
          )
        ) : null}

        {error ? <ErrorBar message={error} /> : null}

        {/* 一个状态条承载全部阶段（保留 .search-progress 供探针判 loading）：
            骨架期给脉冲/等待/取消，有结果后同一位置换成命中数与诊断统计。
            不再叠两层各报一遍「站点响应/结果条数」。 */}
        {loading || searched ? (
          <div className="search-progress" role="status" aria-live="polite">
            {loading && matchCount === 0 ? (
              <>
                <span className="search-progress__pulse" aria-hidden="true" />
                <span className="search-progress__label">
                  {progress || "正在检索…"}
                </span>
                <span className="search-progress__meta">已等待 {elapsed} 秒</span>
              </>
            ) : (
              <>
                {/* 主结论：用户问的是「找到几部匹配的片」，先给这个数。
                    选了站点就只报这一站，和下面的卡片数保持一致。 */}
                <span className="search-progress__count">{scopeMatchCount}</span>
                <span className="search-progress__label">
                  {scopedSite ? `部片名匹配（仅 ${scopedSiteName}）` : "部片名匹配"}
                </span>
                {/* .result-meta 是回归探针约定的「聚合已收尾」信号（6 个探针 +
                    2 个校验脚本读它），只在非检索中挂上；改版时别按视觉需要删掉。 */}
                <span
                  className={
                    loading ? "search-progress__meta" : "search-progress__meta result-meta"
                  }
                >
                  {statsLine}
                </span>
              </>
            )}
            {/* 开关常驻（骨架阶段就可见）；失败源走弹窗入口。
                开关开着时左侧主结论已经是同一个数，标签里不再重复报一遍。 */}
            <label className="filter-toggle">
              <input
                type="checkbox"
                checked={onlyMatches}
                onChange={(event) => setOnlyMatches(event.target.checked)}
              />
              只看片名匹配
              {!onlyMatches && scopeMatchCount > 0 ? `（${scopeMatchCount} 条）` : ""}
            </label>
            {/* 失败源入口：一两个失败是常态，不值得在检索途中报一次；
                ≥3 才算「源大面积不通」，此时展开才有诊断价值。 */}
            {failureRows.length >= 3 ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setShowFailures(true)}
              >
                查看 {failureRows.length} 个失败源
              </button>
            ) : null}
            {loading ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={onCancel}
              >
                取消
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 骨架网格只垫空窗期：流式结果陆续上屏后让位给真实卡片。
            不用 .vod-card 类名，探针计数不受干扰。 */}
        {loading && hits.length === 0 ? <SearchSkeleton count={12} /> : null}

        {/* 失败源明细走弹窗：31 个失败源内联展开会把结果网格整体下推，
            用户看结果要来回滚动。弹窗里逐站可重试，关闭即回到原位。 */}
        <Dialog.Root open={showFailures} onOpenChange={setShowFailures}>
          <Dialog.Portal>
            <Dialog.Content
              asChild
              className="overlay"
              aria-label="失败源明细"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                  setShowFailures(false);
                }
              }}
            >
              <div className="overlay">
                <div className="failure-dialog" role="dialog" aria-modal="true">
                  <header className="failure-dialog__head">
                    <div>
                      <Dialog.Title className="failure-dialog__title">
                        失败源（{failureRows.length}）
                      </Dialog.Title>
                      <Dialog.Description className="failure-dialog__desc">
                        这些站点本次没返回结果。超时多为源站慢或不可达；配置/解析失败需要换源或改配置。
                      </Dialog.Description>
                    </div>
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label="关闭失败源明细"
                      >
                        关闭
                      </button>
                    </Dialog.Close>
                  </header>
                  {failureReasons.length > 0 ? (
                    <p className="result-meta result-meta--reason">
                      失败原因：{failureReasons.join("；")}
                    </p>
                  ) : null}
                  <ul className="failure-list">
                    {failureRows.map((row) => (
                      <li className="failure-item" key={row.siteKey}>
                        <span className="failure-item__name" title={row.siteKey}>
                          {row.siteName}
                        </span>
                        <span className="failure-item__reason" title={row.detail}>
                          {row.message}
                        </span>
                        <IconButton
                          name="refresh"
                          label={row.busy ? "重试中" : "重试"}
                          size="sm"
                          busy={row.busy}
                          disabled={row.busy}
                          onClick={() => void retrySite(row)}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>

        {!loading && searched && visibleHits.length === 0 ? (
          // 收敛到某一站后空，跟「整个搜索没结果」是两件事：
          // 前者要么该站这次真没条目，要么该站失败了，得把出口说清楚。
          scopedSite && hits.length > 0 ? (
            <Empty
              title={`${scopedSiteName} 本次没有结果`}
              description={
                scopedFailure
                  ? `这一站在本次搜索里失败（${scopedFailure.message}）。可以看全部站点，或只搜这一站再试一次。`
                  : "这一站在本次聚合里没有返回片名匹配的条目。可以看全部站点，或只搜这一站再试一次。"
              }
              icon={SearchX}
              action={
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => setTarget(ALL_SITES)}
                >
                  看全部站点
                </button>
              }
            />
          ) : (
            <Empty
              title={
                hits.length === 0 ? "没有找到相关内容" : "没有片名匹配的结果"
              }
              description={
                hits.length === 0
                  ? "换个关键词，或选择其它站点再试。"
                  : "关闭「只看片名匹配」可查看其它站点返回的结果。"
              }
              icon={SearchX}
            />
          )
        ) : null}

        {visibleHits.length > 0 ? (
          <div className="vod-grid">
            {visibleHits.map((hit) => (
              <VodCard
                // key 里不能带数组下标：流式搜索每来一批结果列表就会增长/重排，
                // 下标一变 React 会当成新卡片重新挂载，<img> 跟着重新下载封面。
                key={`${hit.siteKey}-${hit.vod.vod_id}`}
                title={hit.vod.vod_name}
                pic={hit.vod.vod_pic}
                remarks={hit.vod.vod_remarks}
                sub={hit.siteName}
                onOpen={() => {
                  // 搜索结果已经带着片名/海报/年份/豆瓣 id：直接交给详情框做首帧。
                  // 弹框里点播放才跳播放路由，不再先跳一次整页详情。
                  putDetailSeed(hit.siteKey, hit.vod);
                  openDetailModal({
                    siteKey: hit.siteKey,
                    vodId: String(hit.vod.vod_id),
                    title: hit.vod.vod_name,
                  });
                }}
              />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
