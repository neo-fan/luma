/**
 * 播放页切换编排。
 *
 * 核心不变式：**只有一个播放目标真源**（`intent ?? committed`，详见
 * `playbackTarget.ts`），所有异步切换都围绕它产生意图、再落地。
 *
 * - 每次用户动作（选集 / 换源 / 下一集）只做一件事：产生一个 `PlaybackTarget`
 *   意图（`intent`），UI 立刻按它显示；后台解析完成后整体替换 `committed`
 *   （`commit`），`intent` 归零。显示恒为 `intent ?? committed`。
 * - 代次用 `switchToken`（单调 gen）：每产生一个意图就 `begin()` 抢占，解析
 *   可以并发，但落地前必须 `isCurrent(gen)`；真正切画面经 `commitGate` 串行，
 *   进锁后再校验一次代次 —— **最终落到画面的一定是最新一次选中**。
 * - 原地换集用 `switchQueue` 合并连点：忙时只保留最后一个意图；同步 `peek`
 *   判等（不走会滞后的渲染态），同一 tick 连点同一集不会「自己作废自己」。
 */
import { useCallback, useEffect, useRef, useReducer, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { createCommitGate, createSwitchToken, createManualHold } from "../../lib/switchToken";
import type { CommitGate, SwitchToken, ManualHold } from "../../lib/switchToken";
import { createSwitchQueue } from "../../lib/switchQueue";
import type { SwitchQueue } from "../../lib/switchQueue";
import { playbackReducer, displayTarget, resolvePanelLine } from "./playbackTarget";
import type { PanelBrowse, PlaybackState, PlaybackTarget } from "./playbackTarget";
import { api, cacheKeys } from "../../lib/invoke";
import { errorMessage } from "../../lib/invoke";
import { CACHE_TTL, peekFresh } from "../../lib/queryClient";
import { parsePlayLines } from "../../lib/format";
import type { PlayLine } from "../../lib/format";
import { pickMatchingEpisode } from "../../lib/sources";
import type { SourceOption } from "../../lib/sources";
import { locateEpisode, seedFromCachedDetail } from "../../lib/episodeSeed";
import type { EpisodeSeed } from "../../lib/episodeSeed";
import type { CatalogStatus } from "../../lib/catalogState";
import { invalidateEpisodePlayCache } from "../../lib/episodePlayCache";
import { peekPlaySeed } from "../../lib/handoff";
import { resolveEpisodePlay } from "./episodePlayResolve";
import { playerRoute, playTargetFromSwitch } from "./playerRoute";
import { replacePlayTarget } from "../../lib/nav";
import { log } from "../../lib/logger";
import { notify } from "../../lib/notify";
import type { Navigate } from "../../lib/nav";
import type { PlayResolved, VodInfo } from "../../types/luma";
import type { EpisodeNavControl, UsePlayerEngineHandle } from "../usePlayerEngine";

/** 手动意图持有期：覆盖「慢源 detail + 解析 + 50s 硬上限」的最坏手动路径。 */
const MANUAL_HOLD_MS = 60_000;
/** 「切换中」兜底：完成路径都收不回时，30s 后强制解除并作废在途结果。 */
const SWITCH_TIMEOUT_MS = 30_000;

export type PlaybackPhase = "idle" | "preparing" | "committing";

interface QueuePick {
  /** 目标所属源：跨源后同号集是不同目标，判等必须带上。 */
  siteKey: string;
  lineIndex: number;
  episodeIndex: number;
  gen: number;
}

export interface PlaybackControllerOptions {
  siteKey: string;
  siteName?: string;
  vodId: string;
  vodName: string;
  episodeName: string;
  playUrl: string;
  playFrom?: string;
  /** 站点 `changeable: 0` 时禁止跨站自动换源；手动换源不受限。 */
  allowFailover: boolean;
  ledgerKey: string;
  navigate: Navigate;
  /**
   * 播放内核句柄：由页面在渲染期回填。用 ref 而不用入参，是为了解开
   * 「controller 要 engine.switchSource、engine 要 controller.switching」的环。
   */
  engineRef: MutableRefObject<UsePlayerEngineHandle | null>;
  videoRef: MutableRefObject<HTMLVideoElement | null>;
  /** 当前路由地址的解析结论（usePlayResolution）。 */
  resolved: PlayResolved | null;
  setSwitchTip: Dispatch<SetStateAction<string>>;
  setVideoError: Dispatch<SetStateAction<string>>;
  setShowSources: Dispatch<SetStateAction<boolean>>;
  flushHistoryRef: MutableRefObject<(() => void) | null>;
  resumeMsRef: MutableRefObject<number>;
  /** 控制栏「下一集」的 ref：markPhase 直接改 switching 字段，抢先一拍。 */
  episodeNavRef: MutableRefObject<EpisodeNavControl | null>;
  failoverStarted: MutableRefObject<boolean>;
  lineSwitchStarted: MutableRefObject<boolean>;
}

export interface PlaybackController {
  /** 显示真源（intent ?? committed）。 */
  display: PlaybackTarget;
  /** 已落地真源：历史 / 收藏 / 下一集基线。 */
  committed: PlaybackTarget;
  lines: PlayLine[];
  vod: VodInfo | null;
  /**
   * 目录数据链的独立状态（简介 / 线路 / 剧集）。
   *
   * 与播放地址解析**完全无关**：解析失败不影响 `catalogStatus`，目录失败也不
   * 影响播放。UI 必须分开消费这两条链，否则又回到「地址拿不到 → 底下全没了」。
   */
  catalogStatus: CatalogStatus;
  /** 目录读取的失败原因（`catalogStatus === "error"` 时有值，可直接给用户看）。 */
  catalogError: string;
  /** 重读目录：绕过 10 分钟详情缓存，用户手动重试 / 换源失败回退时用。 */
  retryCatalog: () => void;
  panelLine: number;
  setPanelLine: (value: number) => void;
  phase: PlaybackPhase;
  switching: boolean;
  canPlayNext: boolean;
  nextLineBusy: boolean;
  /** 原地换后的真实播放地址（路由 playUrl 不跟改；页面渲染用它清错误条）。 */
  switchedUrlRef: MutableRefObject<string | null>;
  /** 真正在播的集身份：fatal 按它作废解析缓存。 */
  playingEpisodeRef: MutableRefObject<{ siteKey: string; playFrom: string; url: string }>;
  selectEpisode: (targetLine: number, index: number, tip?: string) => void;
  goEpisode: (delta: number) => void;
  switchSource: (option: SourceOption) => Promise<void>;
  nextLine: () => void;
}

/**
 * 首帧种子：**详情缓存优先**，其次才是详情页交过来的实体。
 *
 * 两者是同一部剧时缓存那份更全（有播放串），交接是它缺席时的补位（例如详情缓存
 * 已过期、但用户刚从详情页点进来）。两种来源都走同一个纯函数算线路与集定位。
 */
function readSeed(
  siteKey: string,
  vodId: string,
  playUrl: string,
  episodeName: string,
  playFrom: string,
): EpisodeSeed | null {
  if (siteKey === "live" || !vodId.trim()) {
    return null;
  }
  const cached = peekFresh<VodInfo[]>(cacheKeys.detail(siteKey, vodId), CACHE_TTL.detail);
  const source = cached ?? (() => {
    const handed = peekPlaySeed(siteKey, vodId, playUrl);
    return handed ? [handed] : undefined;
  })();
  return seedFromCachedDetail(source, playUrl, episodeName, playFrom);
}

export function usePlaybackController(
  options: PlaybackControllerOptions,
): PlaybackController {
  // 每渲染镜像最新入参；下面的回调身份稳定，读到的永远是最新渲染。
  const depsRef = useRef(options);
  depsRef.current = options;

  const {
    siteKey,
    siteName = "",
    vodId,
    vodName,
    episodeName,
    playUrl,
    playFrom = "",
    episodeNavRef,
    videoRef,
  } = options;

  const [seed] = useState<EpisodeSeed | null>(() =>
    readSeed(siteKey, vodId, playUrl, episodeName, playFrom),
  );

  const initialPlaybackState: PlaybackState = {
    committed: {
      siteKey,
      siteName,
      vodId,
      vodName,
      lines: seed?.lines ?? [],
      lineIndex: seed?.locus.line ?? 0,
      episodeIndex: seed?.locus.episode ?? 0,
    },
    intent: null,
  };
  const [state, dispatch] = useReducer(playbackReducer, initialPlaybackState);

  const [vod, setVod] = useState<VodInfo | null>(seed?.vod ?? null);
  /** 目录数据链状态：与 `resolved`（播放地址）无关，各自失败各自表达。 */
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus>(
    seed ? "ready" : "loading",
  );
  const [catalogError, setCatalogError] = useState("");
  /**
   * 面板浏览态（可空）：用户点了线路 chip 只想看那条线路的剧集，不动播放。
   * 它是**派生输入**而不是第二份显示真源——见下方 `panelLine`。
   */
  const [browse, setBrowse] = useState<PanelBrowse | null>(null);
  const [phase, setPhase] = useState<PlaybackPhase>("idle");
  const [nextLineBusy, setNextLineBusy] = useState(false);
  // 同步忙碌判等：同一 tick 双击「换下一条线路」时渲染态 nextLineBusy 还是
  // false，会连发两个意图，第一个立刻变成需要在锁里等待的过期切换。
  const nextLineBusyRef = useRef(false);

  const switchToken = useRef<SwitchToken>(createSwitchToken());
  const commitGate = useRef<CommitGate>(createCommitGate(switchToken.current));
  const manualHoldRef = useRef<ManualHold>(createManualHold());
  const switchRunRef = useRef<(pick: QueuePick) => Promise<void>>(async () => undefined);
  const switchQueueRef = useRef<SwitchQueue<QueuePick> | null>(null);
  if (switchQueueRef.current === null) {
    switchQueueRef.current = createSwitchQueue<QueuePick>({
      // 判等必须含 siteKey：原地换源后 display 已是新源，但旧源在途 pick 的
      // running 可能还没释放；只比 lineIndex/episodeIndex 会把新源同号集的
      // 点击误判成重复而吞掉（跨源后同号 = 不同目标）。同源连点仍正确去重。
      equals: (a, b) =>
        a.siteKey === b.siteKey && a.lineIndex === b.lineIndex && a.episodeIndex === b.episodeIndex,
      run: (pick) => switchRunRef.current(pick),
    });
  }

  const switchedUrlRef = useRef<string | null>(null);
  // 真正在播的集身份：用路由参数初始化，首播失败 paths 自愈才能按真实 key
  // 作废那条坏缓存（否则空 key 的 invalidate 是 no-op，用户返回该集再踩同一个坏地址）。
  // 之后的原地换集 / 换源在 commit 回调里覆盖为最新值。
  const playingEpisodeRef = useRef({ siteKey, playFrom, url: playUrl });
  // 手动换线/换源/换集都不再经过「自愈总线」：没有自动切换，也没有探活闸门。

  /**
   * 组件存活标记：异步解析不接 signal（底层 IPC 无法中止），卸载后仍会回来。
   * 所有会写显示态 / 写历史 / 跳路由的出口都必须先过这一关，否则用户已经
   * 离开播放页，还会被一次迟到的解析拽回来。
   */
  const aliveRef = useRef(true);
  useEffect(
    () => () => {
      aliveRef.current = false;
      switchToken.current.abortCurrent();
      switchQueueRef.current?.cancelPending();
    },
    [],
  );

  const display = displayTarget(state);
  const committed = state.committed;
  const displayRef = useRef(display);
  displayRef.current = display;
  const committedRef = useRef(committed);
  committedRef.current = committed;

  const committedLine = committed.lines[committed.lineIndex] ?? null;
  const canPlayNext = Boolean(
    committedLine && committed.episodeIndex + 1 < committedLine.episodes.length,
  );

  /**
   * 面板线路：**从显示目标派生**，不是独立 state。
   *
   * 换线 / 换集 / 换源落地时 `display.lineIndex` 变了，浏览覆盖的锚就对不上、
   * 自动失效，面板随之跟过去——不需要任何地方再补一次同步。浏览态只在
   * `setPanelLine` 里写入，且只在「用户翻线路不换流」这一种场景发生。
   */
  const panelLine = resolvePanelLine(browse, display);

  /** 统一切换态：state + 控制栏镜像一起动。 */
  const markPhase = useCallback(
    (next: PlaybackPhase) => {
      if (episodeNavRef.current) {
        episodeNavRef.current.switching = next !== "idle";
      }
      setPhase(next);
    },
    [episodeNavRef],
  );

  /**
   * 面板线路浏览：只换下方剧集表，不换流。
   *
   * 只记下「相对当前播放线路」的覆盖与锚点，显示仍旧从 `panelLine` 派生。
   * 换线 / 换源 / 目录重建都不需要再各自调一次——那正是这里删掉的四处补丁。
   */
  const setPanelLine = useCallback((value: number) => {
    setBrowse({ line: value, anchor: displayRef.current.lineIndex });
  }, []);

  /**
   * 切换发起就停掉旧流：拿到新地址之前，播放器不该继续出声 / 走时间。
   *
   * 只 pause 不清 src——清 src 会触发 emptied/error，和「切换中」的 loading
   * 抢画面；pause 保留最后一帧，由 loading 覆盖层表达「正在换」。
   * 用户仍可继续点选集（A 语义），队列合并、只认最新，但播放器一次都不切。
   */
  const haltCurrentPlayback = useCallback(() => {
    const video = videoRef.current;
    if (video && !video.paused) {
      try {
        video.pause();
      } catch {
        /* 内核正在重建时 pause 可能抛，忽略 */
      }
    }
  }, [videoRef]);

  /**
   * 用户在**发起这次切换时**是否想继续播。
   *
   * 必须在 `haltCurrentPlayback()` 之前取：停旧流之后 `video.paused` 恒为
   * true，把它当意图传给内核，新集就会停在第 0 秒（跳过片尾 / 换集「暂停」的
   * 实际成因）。而在一次切换的连点里不再重取：那时视频是我们自己按停的，
   * 重取会把「用户想接着看」误判成「用户想暂停」。
   */
  const resumeIntentRef = useRef(true);
  const phaseRef = useRef<PlaybackPhase>(phase);
  phaseRef.current = phase;
  const captureResumeIntent = useCallback(() => {
    if (phaseRef.current !== "idle") {
      return;
    }
    const video = videoRef.current;
    resumeIntentRef.current = Boolean(video && !video.paused && !video.ended);
  }, [videoRef]);

  /**
   * 目录代次：换源 / 手动重试 / 卸载都会递增，在途的旧响应回来时直接丢弃，
   * 不让「上一次的失败」覆盖「这一次的加载中」。
   */
  const catalogGen = useRef(0);

  /**
   * 读目录（详情 + 线路 + 剧集）。
   *
   * 独立数据链：不等待播放地址、不因播放失败而中止。失败落成
   * `catalogStatus="error"` 加原因，由 UI 给出「重试 / 换源」两个出口；不静默
   * 清空，否则简介与选集一起消失，用户无从判断是源没给还是自己网络的问题。
   */
  const loadCatalog = useCallback(async (force: boolean) => {
    const d = depsRef.current;
    if (d.siteKey === "live") {
      setVod(null);
      dispatch({ type: "catalog", lines: [] });
      setCatalogStatus("ready");
      setCatalogError("");
      return;
    }
    const gen = ++catalogGen.current;
    setCatalogStatus("loading");
    setCatalogError("");
    try {
      const list = await api.detail(d.siteKey, d.vodId, force);
      if (gen !== catalogGen.current) {
        return;
      }
      const first = list && list.length > 0 ? list[0] : null;
      setVod(first);
      const lines = first ? parsePlayLines(first.vod_play_from, first.vod_play_url) : [];
      const locus = locateEpisode(lines, d.playUrl, d.episodeName, d.playFrom);
      dispatch({
        type: "reset",
        target: {
          siteKey: d.siteKey,
          siteName: d.siteName ?? "",
          vodId: d.vodId,
          vodName: d.vodName,
          lines,
          lineIndex: locus.line,
          episodeIndex: locus.episode,
        },
      });
      if (first && lines.length > 0) {
        setCatalogStatus("ready");
        return;
      }
      // 有详情没线路 / 干脆空 list：这一源给不出可播目录。它不是播放错误，
      // 但也必须可见（否则简介区是空壳、选集区是空白，用户无从判断）。
      setCatalogStatus("error");
      setCatalogError(first ? "该源没有返回可播放的剧集" : "没有取到影片信息");
    } catch (err) {
      if (gen !== catalogGen.current) {
        return;
      }
      const message = errorMessage(err);
      setVod(null);
      dispatch({ type: "catalog", lines: [] });
      setCatalogStatus("error");
      setCatalogError(message);
      log.warn("player catalog failed", {
        siteKey: d.siteKey,
        vodId: d.vodId,
        message,
      });
    }
  }, []);

  /** 手动重试：`force` 绕过 10 分钟详情缓存（缓存里那份可能正是失败前的空结果）。 */
  const retryCatalog = useCallback(() => {
    void loadCatalog(true);
  }, [loadCatalog]);

  // 目录拉取：组件按 siteKey:vodId:playUrl 重建，这里首次挂载跑一次即可。
  useEffect(() => {
    if (siteKey === "live") {
      setVod(null);
      dispatch({ type: "catalog", lines: [] });
      setCatalogStatus("ready");
      return;
    }
    if (seed) {
      // 首帧种子已把 lines / 定位写进初始 state，无需再读一次同一条缓存。
      setVod(seed.vod);
      setCatalogStatus("ready");
      setCatalogError("");
      return;
    }
    void loadCatalog(false);
    return () => {
      // 卸载 / 换身份：在途结果作废，避免旧源的目录写进新页面。
      catalogGen.current += 1;
    };
    // seed 是挂载快照；sites/siteName 变化不该重拉详情。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteKey, vodId]);

  // 「切换中」兜底解除：完成路径漏收口时 30s 强制解除 UI 卡死态。
  //
  // 关键：这里 **只能复位 UI，绝不能作废在途代次 / 撤销意图 / 清队列**。
  // 解析硬上限是 50s（见 usePlayResolution 的 RESOLVE_HARD_CAP_MS），30s 兜底
  // 落在解析窗口内。若在此 begin()/cancel()/cancelPending()：
  //  - 在途解析 30~50s 真正完成时，成功路径的 commitGate.commit 与失败路径的
  //    fallback 都会被 isCurrent(gen) 判为过期而整段丢弃 → 画面停在旧帧、
  //    提示已被清空，用户看到「转半分钟圈后卡住」（实测 P0 竞态）；
  //  - 连点场景里 cancelPending 会丢掉最终意图（队列里最后那个 gen 才是要落地的），
  //    而当前 running 项又因代次过期被跳过 → 什么都不上屏。
  // 在途协程必须保留落地权利（manualHold 60s 保护期内自愈不会抢占），兜底只让
  // 转圈/提示消失，用户可继续操作，真正结果由 commit/fallback 正常收口。
  useEffect(() => {
    if (phase === "idle") {
      return;
    }
    const timer = window.setTimeout(() => {
      markPhase("idle");
      depsRef.current.setSwitchTip("");
    }, SWITCH_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [phase, markPhase]);

  // 新媒体 loadedmetadata 才撤「切换中」：旧媒体的早触发过，不会误清。
  useEffect(() => {
    if (phase === "idle") {
      return;
    }
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const onMeta = () => markPhase("idle");
    video.addEventListener("loadedmetadata", onMeta);
    return () => video.removeEventListener("loadedmetadata", onMeta);
  }, [phase, markPhase, videoRef]);

  /**
   * 落地一次切换：进串行提交门 → 换流 → 记「真正在播的集身份」→ 提交目标。
   *
   * 解析在锁外并发，进锁后再校验代次，所以最终上屏的一定是最新一次选中。
   * 换集与换源共用这一份，避免两边各写一遍后只有一边补了某项收口。
   */
  const applySwitch = useCallback(
    async (
      gen: number,
      play: PlayResolved,
      identity: { siteKey: string; playFrom: string; url: string },
      target: PlaybackTarget,
      resume: boolean,
    ): Promise<boolean> => {
      const d = depsRef.current;
      d.resumeMsRef.current = 0;
      let committed = false;
      await commitGate.current.commit(gen, async () => {
        // 进锁校验只覆盖「等锁期间」；锁内 await 了几秒到十几秒，期间完全可能
        // 有新的抢占或卸载。落地前必须再校验一次，否则旧结果会覆盖新意图。
        if (!switchToken.current.isCurrent(gen) || !aliveRef.current) {
          return;
        }
        const engine = d.engineRef.current;
        if (!engine) {
          throw new Error("播放内核未就绪");
        }
        await engine.switchSource(play.proxyUrl, resume);
        if (!switchToken.current.isCurrent(gen) || !aliveRef.current) {
          return;
        }
        committed = true;
        switchedUrlRef.current = play.proxyUrl;
        playingEpisodeRef.current = identity;
        dispatch({ type: "commit", target });
        // 原地切换成功：静默改写当前历史条目，使 CTRL+R 刷新按新源 / 新集重建。
        // 放在 commit 之后——失败路径走 fallback 的整页 navigate，不到这里。
        // 载荷与 fallback 共用 playTargetFromSwitch，字段不会各写一遍而漏项。
        replacePlayTarget(playTargetFromSwitch(target, identity.url, identity.playFrom));
      });
      return committed;
    },
    [],
  );

  /** 点选集：乐观显示 + 入队；后台解析，落地经串行提交门。 */
  const selectEpisode = useCallback(
    (targetLine: number, index: number, tip?: string) => {
      const current = displayRef.current;
      const line = current.lines[targetLine];
      if (!line || index < 0 || index >= line.episodes.length) {
        return;
      }
      // 新意图压过旧错误：播放器里的失败卡片不能带进下一次切换。
      depsRef.current.setVideoError("");
      // 同步判等（不用渲染态）：同一目标已在跑 / 已排队就忽略，避免自己作废自己。
      // 必须含 siteKey：跨源后 display 已是新源，旧源在途 pick 仍是同号集，
      // 若只比 line/ep 会把新源的这次点击误判成重复而吞掉（与 equals 同口径）。
      const queue = switchQueueRef.current;
      const same = (pick: QueuePick | null | undefined) =>
        Boolean(
          pick &&
            pick.siteKey === current.siteKey &&
            pick.lineIndex === targetLine &&
            pick.episodeIndex === index,
        );
      if (same(queue?.peekRunning()) || same(queue?.peekPending())) {
        return;
      }
      manualHoldRef.current.engage(MANUAL_HOLD_MS);
      const { gen } = switchToken.current.begin();
      // 播放意图必须在停旧流**之前**取（见 `captureResumeIntent`）。
      captureResumeIntent();
      // 立刻停旧流：拿到新地址前播放器不出声；用户仍可继续点（队列合并、只认最新）。
      haltCurrentPlayback();
      // 原生 loading 在点击帧亮起：PlayerPage 的 effect 驱动要等下一拍，
      // 慢源解析的那几秒正是用户判断「点没点上」的窗口。
      depsRef.current.engineRef.current?.setLoading(true);
      const next: PlaybackTarget = { ...current, lineIndex: targetLine, episodeIndex: index };
      markPhase("preparing");
      dispatch({ type: "intent", target: next });
      depsRef.current.setSwitchTip(tip ?? `正在切换到「${line.episodes[index].name}」…`);
      queue?.request({ siteKey: current.siteKey, lineIndex: targetLine, episodeIndex: index, gen });
    },
    [captureResumeIntent, haltCurrentPlayback, markPhase],
  );

  /** 队列执行器：原地换集；失败/冷路径退回整页 navigate。 */
  const runEpisodeSwitch = useCallback(
    async ({ lineIndex: targetLine, episodeIndex: index, gen }: QueuePick) => {
      const d = depsRef.current;
      const current = displayRef.current;
      const line = current.lines[targetLine];
      if (!line || index < 0 || index >= line.episodes.length) {
        return;
      }
      const episode = line.episodes[index];
      // 意图在点击时就取好了（`captureResumeIntent`）；这里读到的是「用户发起
      // 这一轮切换时是否在播」，不是「我们自己刚按停之后的状态」。
      const wasPlayingBefore = resumeIntentRef.current;
      markPhase("preparing");
      d.flushHistoryRef.current?.();

      const target: PlaybackTarget = { ...current, lineIndex: targetLine, episodeIndex: index };

      const fallback = () => {
        d.setSwitchTip("");
        videoRef.current = null;
        d.navigate(
          playerRoute(playTargetFromSwitch(target, episode.url, line.name)),
          true,
        );
      };

      if (!d.resolved) {
        // 冷路径也要确认仍是最新意图，被更新的选中抢先时不 navigate 回旧集。
        if (switchToken.current.isCurrent(gen)) {
          fallback();
        }
        return;
      }
      const previousKind = d.resolved.kind;
      try {
        const play = await resolveEpisodePlay(
          current.siteKey,
          line.name,
          episode.url,
          previousKind,
        );
        const committed = await applySwitch(
          gen,
          play,
          { siteKey: current.siteKey, playFrom: line.name, url: episode.url },
          target,
          wasPlayingBefore,
        );
        // 被抢占的旧切换根本没落地：不能替当前意图写「已切到…」，更不能
        // 动缓存——那会清掉新切换刚写好的同一集地址。
        if (
          committed &&
          switchToken.current.isCurrent(gen) &&
          aliveRef.current
        ) {
          d.setSwitchTip(!wasPlayingBefore ? `已切到「${episode.name}」，点播放继续` : "");
        }
      } catch (err) {
        if (switchToken.current.isCurrent(gen) && aliveRef.current) {
          invalidateEpisodePlayCache(current.siteKey, line.name, episode.url);
        }
        log.warn("in-place episode switch failed", { message: errorMessage(err) });
        if (switchToken.current.isCurrent(gen)) {
          fallback();
        }
      }
      // 「切换中」不在此处清：画面交给新 <video>，由 loadedmetadata / 30s 兜底收口。
    },
    [applySwitch, markPhase, videoRef],
  );
  switchRunRef.current = runEpisodeSwitch;

  /** 手动换源：取新源详情、续播同一集、原地换流；失败才整页重建。 */
  const switchSource = useCallback(
    async (option: SourceOption) => {
      const d = depsRef.current;
      const current = displayRef.current;
      // 换源是新的用户意图：播放器里的旧失败卡片先撤掉。
      d.setVideoError("");
      manualHoldRef.current.engage(MANUAL_HOLD_MS);
      const { gen } = switchToken.current.begin();
      // 同换集：先取播放意图，再停旧流（否则新源落地后停着不动）。
      captureResumeIntent();
      // 换源同换集：立刻停旧流，拿到新地址前不切画面。
      haltCurrentPlayback();
      d.engineRef.current?.setLoading(true);
      // 换源是最终意图：清掉换集乐观态与排队意图，显示收敛到即将落地的目标。
      dispatch({ type: "cancel" });
      switchQueueRef.current?.cancelPending();
      d.setShowSources(false);
      markPhase("preparing");
      d.setSwitchTip(`正在切换到「${option.siteName}」…`);

      /**
       * 这一轮换源的**唯一收口**。成功、失败、没匹配到、冷路径跳转都必须
       * 经过 `canWrite()`：上一版失败分支与冷路径没有守卫，用户改点别的集
       * 之后，旧源的失败 toast 会弹出来、转圈被清掉，甚至把路由拽回旧源。
       */
      const canWrite = () => switchToken.current.isCurrent(gen) && aliveRef.current;
      const fail = (message: string) => {
        if (!canWrite()) {
          return;
        }
        manualHoldRef.current.release();
        d.setSwitchTip("");
        markPhase("idle");
        notify.error(message);
      };

      let nextLines: PlayLine[] = [];
      let nextVod: VodInfo | null = null;
      let matched: ReturnType<typeof pickMatchingEpisode> | null = null;
      try {
        const list = await api.detail(option.siteKey, option.vodId);
        nextVod = list && list[0] ? list[0] : null;
        nextLines = nextVod
          ? parsePlayLines(nextVod.vod_play_from, nextVod.vod_play_url)
          : [];
        matched = pickMatchingEpisode(nextLines, {
          name: current.lines[current.lineIndex]?.episodes[current.episodeIndex]?.name ?? episodeName,
          index: current.episodeIndex,
        });
      } catch (err) {
        fail(`换源失败：${errorMessage(err)}`);
        return;
      }
      const match = matched;
      if (!match) {
        fail("该源没有可播放剧集，请换一个片源");
        return;
      }
      if (!canWrite()) {
        return;
      }

      const lineIndex = Math.max(0, nextLines.indexOf(match.line));
      const nextVodName = option.vodName || current.vodName;
      const nextTarget: PlaybackTarget = {
        siteKey: option.siteKey,
        siteName: option.siteName,
        vodId: option.vodId,
        vodName: nextVodName,
        lines: nextLines,
        lineIndex,
        episodeIndex: match.index,
      };
      dispatch({ type: "intent", target: nextTarget });
      // 换源也换了「简介 / 封面 / 演职员」的归属：不跟着换，信息卡会一直显示
      // 上一个源的元数据（片名相同、简介与封面却是别人的）。
      catalogGen.current += 1;
      setVod(nextVod);
      setCatalogStatus("ready");
      setCatalogError("");
      log.info("manual source switch", {
        from: current.siteKey,
        to: option.siteKey,
        vodId: option.vodId,
        episode: match.episode.name,
      });
      d.flushHistoryRef.current?.();

      const fallback = () => {
        d.setSwitchTip("");
        videoRef.current = null;
        d.navigate(
          playerRoute(playTargetFromSwitch(nextTarget, match.episode.url, match.line.name)),
          true,
        );
      };

      if (!d.resolved) {
        if (canWrite()) {
          fallback();
        }
        return;
      }
      const previousKind = d.resolved.kind;
      try {
        const play = await resolveEpisodePlay(
          option.siteKey,
          match.line.name,
          match.episode.url,
          previousKind,
        );
        const committed = await applySwitch(
          gen,
          play,
          { siteKey: option.siteKey, playFrom: match.line.name, url: match.episode.url },
          nextTarget,
          resumeIntentRef.current,
        );
        if (committed && canWrite()) {
          d.setSwitchTip("");
        }
      } catch (err) {
        if (canWrite()) {
          invalidateEpisodePlayCache(option.siteKey, match.line.name, match.episode.url);
        }
        log.warn("in-place source switch failed", { message: errorMessage(err) });
        // 整页跳转本身也是落地副作用：卸载 / 新意图都不许再导航。
        if (canWrite()) {
          fallback();
        }
      }
    },
    [applySwitch, captureResumeIntent, episodeName, haltCurrentPlayback, markPhase, videoRef],
  );

  /** 相对跳集（下一集/自动接）：以已落地集为基线，连点只 +1、不越界。 */
  const goEpisode = useCallback(
    (delta: number) => {
      const c = committedRef.current;
      const line = c.lines[c.lineIndex];
      if (!line) {
        return;
      }
      const target = c.episodeIndex + delta;
      if (target < 0 || target >= line.episodes.length) {
        return;
      }
      selectEpisode(c.lineIndex, target, "正在切换到下一集…");
    },
    [selectEpisode],
  );

  /** 面板「换下一条线路」：乐观切换——直接切到同序集，不做可用性预检。 */
  const nextLine = useCallback(() => {
    if (nextLineBusyRef.current) {
      return;
    }
    const c = committedRef.current;
    const total = c.lines.length;
    if (total <= 1) {
      depsRef.current.setVideoError("当前源没有其它线路，可以换一个源或稍后重试。");
      return;
    }
    const targetLine = (c.lineIndex + 1) % total;
    const episodes = c.lines[targetLine]?.episodes ?? [];
    if (episodes.length === 0) {
      depsRef.current.setVideoError("这条线路没有可播的剧集，请换一个源。");
      return;
    }
    const index = Math.min(Math.max(c.episodeIndex, 0), episodes.length - 1);
    nextLineBusyRef.current = true;
    setNextLineBusy(true);
    selectEpisode(targetLine, index, "正在切换线路…");
  }, [selectEpisode]);

  // 乐观切换的忙碌态由 phase 收口：selectEpisode 立刻进 preparing，落地或失败后回 idle。
  useEffect(() => {
    if (phase === "idle") {
      nextLineBusyRef.current = false;
      setNextLineBusy(false);
    }
  }, [phase]);

  return {
    display,
    committed,
    lines: display.lines,
    vod,
    catalogStatus,
    catalogError,
    retryCatalog,
    panelLine,
    setPanelLine,
    phase,
    switching: phase !== "idle",
    canPlayNext,
    nextLineBusy,
    switchedUrlRef,
    playingEpisodeRef,
    selectEpisode,
    goEpisode,
    switchSource,
    nextLine,
  };
}
