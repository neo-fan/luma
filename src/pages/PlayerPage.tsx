import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Navigate } from "../lib/nav";
import SourcePicker from "../components/SourcePicker";
import PlayerHeader from "../components/player/PlayerHeader";
import PlayerStage from "../components/player/PlayerStage";
import PlayerAbout from "../components/player/PlayerAbout";
import EpisodePanel from "../components/player/EpisodePanel";
import PlayerResolution from "../components/player/PlayerResolution";
import { SkipOverlay } from "../components/player/SkipOverlay";
import { SkipSettingsDialog } from "../components/player/SkipSettingsDialog";
import { usePlaybackController } from "../hooks/playback/usePlaybackController";
import { sameTitle, toVodRef } from "../lib/format";
import { EXTERNAL_PLAY_ENABLED } from "../lib/features";
import { resolveEpisodeTarget } from "../lib/episodeResolve";
import { invalidateEpisodePlayCache, setEpisodePlayCache } from "../lib/episodePlayCache";
import { buildImageUrl, needsProxy, normalizePic } from "../lib/imageUrl";
import { getProxyBaseUrl, resolveProxiedImageSync } from "../hooks/useProxiedImage";
import {
  consumeAutoNav,
  ledgerMarkSite,
  ledgerReset,
} from "../lib/failoverLedger";
import { resolutionBadge, resolutionDetail } from "../lib/resolution";
import type { VideoMeta } from "../lib/resolution";

import { prefetchSources } from "../lib/sourceCache";
import { log } from "../lib/logger";
import { notify } from "../lib/notify";
import { api, errorMessage } from "../lib/invoke";
import { fetchDoubanMeta } from "../lib/douban";
import type { DoubanMeta } from "../lib/douban";
import type { Site, VodInfo } from "../types/luma";
import { usePlayResolution } from "../hooks/usePlayResolution";
import { usePlaybackIndicator } from "../hooks/usePlaybackIndicator";
import { usePlaybackHistory } from "../hooks/usePlaybackHistory";
import { usePlayerRevive } from "../hooks/usePlayerRevive";
import { usePlayerEngine, BUILTIN_KINDS } from "../hooks/usePlayerEngine";
import type {
  EpisodeNavControl,
  UsePlayerEngineHandle,
} from "../hooks/usePlayerEngine";
import {
  formatSkipSummary,
  introMs,
  outroMs,
  type SkipKind,
  type SkipSegment,
} from "../lib/skipSegments";
import { useAutoSkipPrompt } from "../hooks/useAutoSkipPrompt";

/** 下一集预解析的触发点：播放头越过这个秒数才预取（媒体事实，不是墙钟等待）。 */
const PRE_RESOLVE_AT_SEC = 5;

interface PlayerPageProps {
  siteKey: string;
  vodId: string;
  vodName: string;
  episodeName: string;
  playUrl: string;
  /** TVBox 线路名；有值时先走 playerContent 解析，再交给本地代理。 */
  playFrom?: string;
  /** 站点 `changeable: 0` 时禁止跨站自动换源；缺省允许。手动换源不受限。 */
  allowFailover?: boolean;
  /** 自动换线记账 key：自动跳转时透传；缺省用 vodName（跨站片名可能微变）。 */
  failoverKey?: string;
  /** 手动换源需要站点清单做名称映射与可用性过滤。 */
  sites: Site[];
  siteName?: string;
  /**
   * 当前是否停在播放路由（来自 PlayerHost）。false＝用户在别的页面、本会话
   * 在后台播：此时**自动**换线/换源必须暂停——自愈跳转会把用户当前路由整个
   * 拽回播放页；用户回来时自然会看到结果，届时再由可见的交互继续。
   */
  active?: boolean;
  navigate: Navigate;
  onBack: () => void;
}

/**
 * 播放页：解析地址 → 内置播放 → 记录历史；必要时换源 / 换线路。
 *
 * 重构后「当前播放目标」只有一份真源（`PlaybackController.display`）：
 * `intent ?? committed`。页面不再自己拼 `pendingPick ?? manualPick ??
 * switchedSource ?? 路由` 的优先级链，只做渲染组装。
 */
export default function PlayerPage({
  siteKey,
  vodId,
  vodName,
  episodeName,
  playUrl,
  playFrom,
  allowFailover = true,
  failoverKey,
  sites,
  siteName,
  active = true,
  navigate,
  onBack,
}: PlayerPageProps) {
  /** ArtPlayer 托管原生 <video>；换源、兜底、历史逻辑仍基于它。 */
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** 卸载时 ArtPlayer 会清掉 src，进度必须独立留一份快照。 */
  const lastMediaRef = useRef<{ positionMs: number; durationMs?: number }>({
    positionMs: 0,
  });
  /** ArtPlayer 挂载点；实例会在这个容器里生成真正的 <video>。 */
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [videoError, setVideoError] = useState("");
  /**
   * 「还没出画，但源确实在响应」的软提示。
   *
   * 与 `videoError` 严格分开：慢源只该看到中性的加载文案，不该看到红色错误条
   * ——更不该因为它慢就被自动换走（2026-11-14 用户实测：多等十几秒能出画，
   * 却被 12 秒定时器判死跳到别的源）。
   */
  const [slowNotice, setSlowNotice] = useState("");
  const [switchTip, setSwitchTip] = useState("");
  /** 本次挂载是否已从 sessionStorage 恢复过一次性提示。 */
  const tipRestored = useRef(false);
  /**
   * 自动换线记账 key：首轮是片名；自动跳转透传同一 key（跨站片名微变也不失联）。
   * 「试过的地址 / 站点 / 跳转次数」记在模块级 failoverLedger——之前放组件 ref，
   * 而 PlayerPage 每次自动跳转都换 key 重建，ref 清零后 A↔B 站来回横跳无限循环。
   */
  const ledgerKey = failoverKey || vodName.trim();
  const failoverStarted = useRef(false);
  const lineSwitchStarted = useRef(false);
  /**
   * 点播「下一集」控制栏按钮。用 ref 转发：剧集列表异步到达，若把它直接做进
   * 播放内核的 effect 依赖，就会为了一个按钮把正在播的实例整个重建（双声）。
   */
  const episodeNavRef = useRef<EpisodeNavControl | null>(null);
  /** 播放内核句柄：controller 需要它换流，而内核又要 controller 的切换态——用 ref 解环。 */
  const engineRef = useRef<UsePlayerEngineHandle | null>(null);

  const [playerRoot, setPlayerRoot] = useState<HTMLDivElement | null>(null);
  const [videoMeta, setVideoMeta] = useState<VideoMeta>({
    width: 0,
    height: 0,
  });

  const [showSources, setShowSources] = useState(false);
  /** 收藏状态：与详情页共用同一份 SQLite 数据，这里只做镜像。 */
  const [favorite, setFavorite] = useState(false);
  const [favBusy, setFavBusy] = useState(false);

  // 地址解析编排：playUrl → PlayResolved（原地换集/换源不改路由，仍按路由解析）。
  const {
    resolved,
    resolving,
    stage,
    reloading,
    resolveError: rawResolveError,
    errorPlayUrl,
    resolveRetryable,
    reload,
  } = usePlayResolution({
    siteKey,
    playUrl,
    playFrom,
    vodId,
    setSwitchTip,
    setVideoError,
  });
  /**
   * 解析错误带地址归属：hook 已经把「错误 + 当时的 playUrl」成对写入，但此前
   * 没有任何消费方读它。换集点击后，新地址的 intent 已经乐观显示，旧地址的
   * 解析错误却还挂在页面上，闪一帧再被下一轮清掉。这里统一过滤。
   */
  const resolveError = errorPlayUrl && errorPlayUrl !== playUrl ? "" : rawResolveError;

  /** 续播起点：再次打开同一影片时从历史 positionMs 跳过去；刷新重建时由 reloadRef 写入。 */
  const resumeMsRef = useRef(0);
  /** 立即写一次历史：换集 / 换源 / 改倍速后 flush，不等 5 秒节流。 */
  const flushHistoryRef = useRef<(() => void) | null>(null);
  const [skipSettingsOpen, setSkipSettingsOpen] = useState(false);
  /** 控制栏「刷新」回调：ref 转发，避免它进播放内核的依赖导致实例重建。 */
  const reloadRef = useRef<(() => void) | null>(null);
  /**
   * 「出过画之后地址失效」的自动补救额度（长时间暂停 → 签名过期 / 上游拒绝）。
   *
   * 绑定在集身份上：换集 / 换源后重新计数。同一地址只自动补一次——源若再次返回
   * 同一条陈旧地址，再补没有意义；整个会话最多两次，用完就出错误卡把控制权交还
   * 用户（换线 / 换源始终由 UI 发起，这里只重新要同一集同一线路的地址）。
   */
  const staleRetryRef = useRef<{ key: string; url: string; count: number }>({
    key: "",
    url: "",
    count: 0,
  });
  reloadRef.current = () => {
    resumeMsRef.current = Math.round(
      (videoRef.current?.currentTime ?? 0) * 1000,
    );
    // 用户主动点刷新 = 新意图：重新给自动补救额度。
    staleRetryRef.current = { key: "", url: "", count: 0 };
    setVideoError("");
    reload();
  };

  /**
   * 切换编排（单一播放目标真源 + 意图队列 + 串行提交 + 自愈总线）。
   * 目录拉取、选集、换源、换线全部收敛在这里；页面只消费 display / committed。
   */
  const controller = usePlaybackController({
    siteKey,
    siteName,
    vodId,
    vodName,
    episodeName,
    playUrl,
    playFrom,
    navigate,
    engineRef,
    videoRef,
    resolved,
    setSwitchTip,
    setVideoError,
    setShowSources,
    flushHistoryRef,
    resumeMsRef,
    episodeNavRef,
  });

  const {
    display,
    committed,
    lines,
    vod,
    catalogStatus,
    catalogError,
    retryCatalog,
    panelLine,
    setPanelLine,
    switching,
    canPlayNext,
    nextLineBusy,
    switchedUrlRef,
    selectEpisode,
    goEpisode,
    switchSource,
    nextLine,
  } = controller;

  /** 显示真源：乐观意图优先，否则已落地。 */
  const activeSiteKey = display.siteKey;
  const activeSiteName = display.siteName || siteName;
  const activeVodId = display.vodId;
  const activeVodName = display.vodName || vodName;
  const activeLine = display.lines[display.lineIndex] ?? null;
  const activeEpisode = activeLine?.episodes[display.episodeIndex];
  const activeEpisodeName = activeEpisode?.name || episodeName;
  /** 乐观显示是否已领先于已落地（表现「排队中」）。 */
  const pendingPick =
    display !== committed
      ? { lineIndex: display.lineIndex, episodeIndex: display.episodeIndex }
      : null;

  /**
   * 被直播播放器夺用后原地复活：registry 硬停本实例时会明确通知，带上进度
   * 快照重新解析。不再轮询 DOM 猜 video 的 src。
   */
  const { onDisplaced } = usePlayerRevive({
    active,
    revive: () => {
      resumeMsRef.current = lastMediaRef.current.positionMs || resumeMsRef.current;
      reload();
    },
  });

  /**
   * 首帧前海报：影片封面过 /image 代理（防盗链 / 内联 header），供播放内核
   * 构造 poster 与舞台解析期背景共用。
   */
  const [posterUrl, setPosterUrl] = useState<string | null>(() =>
    resolveProxiedImageSync(vod?.vod_pic),
  );
  useEffect(() => {
    const value = normalizePic(vod?.vod_pic);
    if (!value) {
      setPosterUrl(null);
      return;
    }
    if (!needsProxy(value)) {
      setPosterUrl(value);
      return;
    }
    let alive = true;
    void getProxyBaseUrl().then((base) => {
      if (alive) {
        setPosterUrl(buildImageUrl(value, base));
      }
    });
    return () => {
      alive = false;
    };
  }, [vod?.vod_pic]);

  /**
   * 历史写入需要「当前线路名 / 当前集名」，用 ref 取值避免把 lines 放进
   * 历史 effect 依赖（那会重建监听并立刻写一次）。
   */
  const historyLabelRef = useRef({ episodeName: "", playFrom: "", playUrl: "" });
  historyLabelRef.current = {
    episodeName: activeEpisodeName,
    playFrom: activeLine?.name || playFrom || "",
    // 原地换集不改路由：路由里的 playUrl 只代表进入时那一集。写历史必须用
    // 当前在播那一集的源地址，否则会存出「地址是第40集、集名是第37集」，
    // 详情页按地址 + 集名各命中一次，两集同时标「上次看到」。
    playUrl: activeEpisode?.url || playUrl,
  };

  /**
   * 豆瓣补全：播放页和详情页同一口径——命中就替掉源站的元数据。
   */
  const [doubanMeta, setDoubanMeta] = useState<DoubanMeta | null>(null);
  useEffect(() => {
    const name = (vod?.vod_name || vodName || "").trim();
    if (!name) {
      setDoubanMeta(null);
      return;
    }
    let alive = true;
    void fetchDoubanMeta(name, vod?.vod_year?.trim() || undefined, {
      priority: true,
      subjectId: vod?.vod_douban_id?.trim() || undefined,
    }).then((meta) => {
      if (alive && meta) {
        setDoubanMeta(meta);
      }
    });
    return () => {
      alive = false;
    };
  }, [vod?.vod_name, vod?.vod_year, vod?.vod_douban_id, vodName]);

  /** 收藏需要完整 vod（封面 / 备注）；详情还没到时用路由参数兜底。 */
  const favVod = useMemo<VodInfo | null>(() => {
    if (vod) {
      return vod;
    }
    if (!vodName.trim()) {
      return null;
    }
    return {
      vod_id: vodId,
      vod_name: vodName,
      vod_pic: "",
      vod_play_from: "",
      vod_play_url: "",
    };
  }, [vod, vodId, vodName]);

  /** 历史要带封面 / 备注 / 站点名，详情晚到时由节流写入补上。 */
  const historyMetaRef = useRef({ pic: "", remarks: "", siteName: "" });
  historyMetaRef.current = {
    pic: vod?.vod_pic?.trim() || "",
    remarks: vod?.vod_remarks?.trim() || "",
    siteName: activeSiteName || "",
  };
  /**
   * 单集电影的跨源续播：不同源的集名可能是「正片 / HD国语 / 1080P」，
   * 不能要求集名相同，否则换源后从 0 起播并覆盖同一剧名下的进度。
   * 用 ref 读取，避免线路数据晚到时把正在播的实例重建一次。
   */
  const singleEpisodeRef = useRef(false);
  singleEpisodeRef.current = Boolean(activeLine && activeLine.episodes.length === 1);

  // 历史数据层（续播/倍速/片头片尾记忆 + 5 秒节流写回）。
  const {
    historyReady,
    readRememberedRate,
    readRememberedSkip,
    rememberedRateRef,
    rememberedSkipRef,
    skipConfig,
    setSkipConfig,
    skipEnabled,
    setSkipEnabled,
  } = usePlaybackHistory({
    siteKey,
    vodId,
    vodName,
    episodeName,
    playUrl,
    ledgerKey,
    videoRef,
    resolved,
    activeSiteKey,
    activeVodId,
    activeVodName,
    resumeMsRef,
    lastMediaRef,
    historyMetaRef,
    singleEpisodeRef,
    historyLabelRef,
    flushHistoryRef,
    attachSignal: playerRoot,
  });

  /** 详情没到就点了收藏，只能存空封面：等详情到达后补一次元数据。 */
  const favNeedsCover = useRef(false);
  useEffect(() => {
    if (!favNeedsCover.current || !favorite || !vod?.vod_pic?.trim()) {
      return;
    }
    favNeedsCover.current = false;
    void api.favoritesPatchMeta(toVodRef(activeSiteKey, activeSiteName, vod)).catch(() => {
      // 补封面失败不影响收藏本身。
    });
  }, [favorite, vod, activeSiteKey, activeSiteName]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await api.favoritesList();
        if (alive) {
          setFavorite(
            list.some(
              (item) =>
                sameTitle(item.name, vod?.vod_name || vodName) ||
                (item.siteKey === activeSiteKey && item.vodId === activeVodId),
            ),
          );
        }
      } catch {
        if (alive) {
          setFavorite(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeSiteKey, activeVodId]);

  const toggleFavorite = async () => {
    if (!favVod || favBusy) {
      return;
    }
    setFavBusy(true);
    try {
      const favRef = toVodRef(activeSiteKey, activeSiteName, favVod);
      const next = await api.favoritesToggle(favRef);
      setFavorite(next);
      favNeedsCover.current = next && !favRef.pic;
      if (next) {
        notify.success("已加入收藏");
      } else {
        notify.info("已取消收藏");
      }
    } catch (err) {
      notify.error("收藏失败，请重试");
      log.warn("favorite toggle failed", { message: errorMessage(err) });
    } finally {
      setFavBusy(false);
    }
  };

  const playable = resolved !== null && BUILTIN_KINDS.includes(resolved.kind);

  /**
   * 与详情页共用的换源候选缓存：播放页多是从详情跳转过来，缓存已就绪；
   * 从历史/收藏直接播放时这里补一次精确片名的后台检索。
   *
   * 预取的本意是「不打断开播」，原来的 `setTimeout 5s` 是在猜首帧什么时候出来。
   * 改成由首帧事件（`playing`）驱动：出画了才后台检索，本身就是明确的「此刻
   * 空闲」信号；首帧一直不来就一直不预取——那种情况下换源面板也用不上候选。
   * video 由内核异步挂到 `playerRoot`，所以 effect 挂在就绪信号上、内部取
   * `videoRef.current`（与 `usePlaybackHistory` 的 attachSignal 同口径）。
   */
  const sourcesPrefetchedRef = useRef(false);
  useEffect(() => {
    sourcesPrefetchedRef.current = false;
  }, [vodName, siteKey]);
  useEffect(() => {
    if (!vodName.trim() || !playerRoot) {
      return;
    }
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const onFirstFrame = () => {
      if (sourcesPrefetchedRef.current) {
        return;
      }
      sourcesPrefetchedRef.current = true;
      void prefetchSources(vodName, sites);
      video.removeEventListener("playing", onFirstFrame);
    };
    video.addEventListener("playing", onFirstFrame);
    return () => video.removeEventListener("playing", onFirstFrame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vodName, siteKey, sites.length, playerRoot]);

  const ledgerInited = useRef(false);
  useEffect(() => {
    if (!ledgerInited.current) {
      ledgerInited.current = true;
      if (!consumeAutoNav()) {
        ledgerReset(ledgerKey);
      }
      ledgerMarkSite(ledgerKey, siteKey);
    }
    failoverStarted.current = false;
    lineSwitchStarted.current = false;
    const carried = window.sessionStorage.getItem("luma:autoSwitch");
    if (carried) {
      window.sessionStorage.removeItem("luma:autoSwitch");
      setSwitchTip(carried);
      tipRestored.current = true;
    } else if (!tipRestored.current) {
      setSwitchTip("");
    }
  }, [siteKey, playUrl]);

  // 取不到流 / 解析失败时不再自动换线或换源：只留错误条与手动按钮。
  // 切换一律由用户点选发起（乐观切换，不预先探活）。

  /**
   * 播放内核：ArtPlayer + hls.js / mpegts.js + 偏好记忆 + stalled watchdog。
   * 必须先于 history / ended 两个 effect（它们直接读内核写入的 videoRef.current）。
   */
  const engine = usePlayerEngine({
    containerRef,
    videoRef,
    lastMediaRef,
    failoverStarted,
    lineSwitchStarted,
    episodeNavRef,
    canNext: canPlayNext,
    reloadRef,
    resumeMsRef,
    onDisplaced,
    historyReady,
    rememberedRate: readRememberedRate,
    onRememberedRate: (rate) => {
      rememberedRateRef.current = rate;
      flushHistoryRef.current?.();
    },
    rememberedSkip: readRememberedSkip,
    onOpenSkipSettings: () => setSkipSettingsOpen(true),
    resolved,
    resolving,
    siteKey,
    vodName,
    vodId,
    poster: posterUrl ?? undefined,
    onVideoMeta: setVideoMeta,
    onPlayerRoot: setPlayerRoot,
    onSlowNotice: (text) => setSlowNotice(text ?? ""),
    setVideoError,
    onPlayFailed: () => {
      // 判死的是「真正在播的那一集」（原地换集后路由 playUrl 不变，不能用 props）。
      const id = controller.playingEpisodeRef.current;
      invalidateEpisodePlayCache(id.siteKey, id.playFrom, id.url);
      log.info("episode play cache invalidated", { siteKey: id.siteKey, playFrom: id.playFrom });
    },
    onStaleAddress: () => {
      // 只补救正在播的那一集；直播没有 playerContent，地址是频道直链，不适用。
      const id = controller.playingEpisodeRef.current;
      if (id.siteKey === "live" || !resolved?.proxyUrl) {
        return false;
      }
      const key = `${id.siteKey}|${id.playFrom ?? ""}|${id.url}`;
      if (staleRetryRef.current.key !== key) {
        staleRetryRef.current = { key, url: "", count: 0 };
      }
      const state = staleRetryRef.current;
      // 同一地址已经补过一次就停手：源若又给同一条旧地址，再刷只是原地打转。
      if (state.url === resolved.proxyUrl && state.count >= 1) {
        return false;
      }
      staleRetryRef.current = {
        key,
        url: resolved.proxyUrl,
        count: state.count + 1,
      };
      log.info("stale address retry", {
        siteKey: id.siteKey,
        playFrom: id.playFrom,
        attempt: staleRetryRef.current.count,
      });
      // 与控制栏「刷新」同一条路径：保留进度、清旧错、作废缓存、重解析并重建实例。
      // 这里手动展开而不调 reloadRef.current——后者会重置刚写下的补救额度。
      resumeMsRef.current = Math.round(
        (videoRef.current?.currentTime ?? 0) * 1000,
      );
      setVideoError("");
      reload();
      return true;
    },
  });
  engineRef.current = engine;

  /**
   * 舞台上的「播放失败」唯一来源。
   *
   * 两处并集：`videoError` 是显式错误（解析失败 / 解码失败 / 交棒文案），
   * `engine.sessionFailure` 是机器 `failed` 状态派生出来的——后者兜住「交棒副作用
   * 在实例重建窗口里静默丢失」那种情况，否则机器已判死、界面却只有一个转圈。
   */
  const playbackError = videoError || engine.sessionFailure;

  // 常驻层切页不卸载播放器：播放状态进全局 store，侧栏图标才能亮小圆点。
  usePlaybackIndicator(videoRef, "vod", resolved);

  // 换集 / 换源后旧分辨率不属于新画面：先清空，等新一集 loadedmetadata 再上报。
  useEffect(() => {
    setVideoMeta({ width: 0, height: 0 });
  }, [resolved]);

  /**
   * 接下一集：自然播完（ended）与「跳过片尾」共用同一条路径。返回 false 表示
   * 没有下一集（最后一集或线路数据未就绪），调用方自行决定停在哪。
   *
   * 提示只走播放器内的 notice：换流本来就发生在画面里，页面级 toast 在这里
   * 是重复噪声（用户看到的是画面切走 + 顶部弹一条，两处同时动）。
   */
  const advanceToNext = useCallback(() => {
    // 用户刚点了别的集、意图还没落地：自动接下一集以 `committed` 为基线算，
    // 这时再跳会把用户的选择直接覆盖掉（实测点第 3 集，5 秒后被切到第 4 集）。
    if (display !== committed) {
      return false;
    }
    if (!canPlayNext || !activeLine) {
      return false;
    }
    const next = activeLine.episodes[display.episodeIndex + 1];
    log.info("auto next episode", {
      siteKey,
      vodId,
      from: display.episodeIndex,
      to: display.episodeIndex + 1,
    });
    engine.notice(`正在播放下一集${next ? `：${next.name}` : ""}`);
    goEpisode(1);
    return true;
  }, [activeLine, canPlayNext, committed, display, engine, goEpisode, siteKey, vodId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const onEnded = () => {
      advanceToNext();
    };
    video.addEventListener("ended", onEnded);
    return () => video.removeEventListener("ended", onEnded);
  }, [resolved, advanceToNext]);

  const playExternal = async () => {
    if (!EXTERNAL_PLAY_ENABLED) {
      return;
    }
    const target = switchedUrlRef.current || resolved?.url || playUrl;
    try {
      await api.openExternal(target);
    } catch (err) {
      setVideoError(`打开外部播放器失败：${errorMessage(err)}`);
    }
  };

  /**
   * 下一集预解析：当前集播放头推进过阈值后，后台把下一集解析好写进按集缓存。
   *
   * 触发条件从 `playing` 后等 5s 改成播放头推进——「已经播了几秒」是视频给的
   * 显式事实，5 秒墙钟只是猜。暂停时播放头不动，天然不会误触发，也就不需要
   * pause 时清定时器；拖动进度条直接越过阈值也能立刻触发（用户确实在看了）。
   */
  const preResolveRef = useRef<{ done: boolean; busy: boolean; gen: number }>({
    done: false,
    busy: false,
    gen: 0,
  });
  const preResolveTargetRef = useRef<{
    siteKey: string;
    playFrom: string;
    url: string;
  } | null>(null);
  const nextEpisodeForPreResolve =
    canPlayNext && activeLine ? activeLine.episodes[display.episodeIndex + 1] : null;
  preResolveTargetRef.current =
    nextEpisodeForPreResolve?.url && activeLine
      ? {
          siteKey: activeSiteKey,
          playFrom: activeLine.name,
          url: nextEpisodeForPreResolve.url,
        }
      : null;
  const preResolveGuardRef = useRef({ resolving: true, switching: false });
  preResolveGuardRef.current = { resolving, switching };

  const runPreResolve = useCallback(async () => {
    const state = preResolveRef.current;
    const target = preResolveTargetRef.current;
    const video = videoRef.current;
    if (
      state.busy ||
      !target ||
      !video ||
      video.paused ||
      video.ended ||
      preResolveGuardRef.current.resolving ||
      preResolveGuardRef.current.switching
    ) {
      return;
    }
    state.busy = true;
    const gen = state.gen;
    try {
      const next = await resolveEpisodeTarget(target.siteKey, target.playFrom, target.url);
      if (next.unresolvable) {
        return;
      }
      const play = await api.resolvePlay({
        siteKey: target.siteKey,
        url: next.url,
        ua: next.ua,
        referer: next.referer,
        cookie: next.cookie,
      });
      const now = preResolveTargetRef.current;
      if (
        gen === state.gen &&
        now &&
        now.siteKey === target.siteKey &&
        now.playFrom === target.playFrom &&
        now.url === target.url
      ) {
        setEpisodePlayCache(target.siteKey, target.playFrom, target.url, play);
        log.info("next episode pre-resolved", {
          siteKey: target.siteKey,
          kind: play.kind,
        });
      }
    } catch {
      // 预解析失败不影响任何现有链路：用户真点下一集时会重新解析。
    } finally {
      state.busy = false;
    }
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const state = preResolveRef.current;
    if (!video || siteKey === "live") {
      return;
    }
    // 新的一集 / 新地址：本集的预解析额度复位。gen 同时作废上一集在途的解析
    // 结果（写回前比对），与 timer 版本同一份竞态保护。
    state.done = false;
    const onTimeUpdate = () => {
      if (state.done || video.paused || video.ended) {
        return;
      }
      // 播放头越过阈值 = 用户确实在看这一集，才值得预解析下一集。用媒体时间
      // 而非墙钟：暂停、后台标签页、慢源缓冲都不会误触发。
      if (video.currentTime < PRE_RESOLVE_AT_SEC) {
        return;
      }
      state.done = true;
      void runPreResolve();
    };
    video.addEventListener("timeupdate", onTimeUpdate);
    return () => {
      state.gen += 1;
      video.removeEventListener("timeupdate", onTimeUpdate);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolved, siteKey, runPreResolve]);

  useEffect(() => {
    // 已经有结论（错误卡）时不能同时压一句「源侧响应较慢，正在等待」——两条
    // 相反的判断叠在一起，用户不知道该等还是该换。判死即撤慢提示。
    // 新一轮切换的提示优先级最高：点击那一帧就要显示，不能被上一轮的
    // 判死结论压掉（那会变成「点了没反应」）。
    const text = switchTip || (playbackError ? "" : slowNotice);
    engine.notice(text || null);
    if (!switchTip) {
      return;
    }
    const timer = window.setInterval(() => engine.notice(text), 1500);
    return () => window.clearInterval(timer);
  }, [engine, switchTip, slowNotice, playbackError]);

  /** 当前集名：剧集列表到达后用列表里的名字，否则用路由参数。 */
  const nowEpisode = activeEpisode?.name || episodeName;

  /**
   * 选集区只关心「目录有没有拿到」：换源/换集的线路数据在 intent 落地前就已经
   * 写进 `display.lines`，再罩一层 loading 等于二次加载（用户已经能看到剧集）。
   * 只有首次从历史/收藏进入、目录尚未回来时才遮。
   */
  const panelBusy = switching && lines.length === 0;

  /** 片头/片尾配置改动统一入口：写 ref + 镜像 state + 齿轮行 tooltip + 即时落库。 */
  const applySkipConfig = (segs: SkipSegment[]) => {
    rememberedSkipRef.current = segs;
    setSkipConfig(segs);
    engine.setSkipSettingTooltip(formatSkipSummary(segs, skipEnabled));
    flushHistoryRef.current?.();
  };
  /** 这部剧的「跳过」开关：只切是否发起跳转，已配好的时长原样留着。 */
  const applySkipEnabled = (next: boolean) => {
    setSkipEnabled(next);
    engine.setSkipSettingTooltip(formatSkipSummary(skipConfig, next));
    flushHistoryRef.current?.();
  };
  /** 自定义弹窗「取当前播放时间」读实时播放头 / 时长。 */
  const getPlayhead = () => {
    const v = videoRef.current;
    if (!v) {
      return null;
    }
    return {
      currentMs: (v.currentTime || 0) * 1000,
      durationMs: Number.isFinite(v.duration) ? v.duration * 1000 : Number.NaN,
    };
  };
  // 齿轮行 tooltip 跟随当前配置与开关（历史载入 / 弹窗改动都覆盖到）。
  useEffect(() => {
    engine.setSkipSettingTooltip(formatSkipSummary(skipConfig, skipEnabled));
  }, [skipConfig, skipEnabled, engine]);

  // 自动跳过：进入片头/片尾窗口先给 5 秒可取消倒计时，到点才真正 seek。边沿判定与
  // 倒计时在 `useAutoSkipPrompt`；这里只给「执行跳转」的动作 + 媒体身份（换集/换源复位）。
  const doSkipIntro = () => {
    const v = videoRef.current;
    const intro = introMs(skipConfig);
    // 只在「还落在片头里」才跳：历史续播可能已经落到片头之后（倒计时是在
    // 0 秒那一下起的），这时再 seek 就是把用户从续播点拽回去。
    if (v && intro > 0 && v.currentTime * 1000 < intro) {
      try {
        v.currentTime = intro / 1000;
      } catch {
        /* seek 未就绪时忽略 */
      }
    }
  };
  const doSkipOutro = () => {
    // 用户刚选了别的集：这一轮片尾倒计时作废，别用「下一集」覆盖他的选择。
    if (pendingPick) {
      return;
    }
    // 有下一集就直接接：seek 到 duration-0.5 等 ended 不可靠，流末尾不触发
    // ended（或视频刚好暂停）时会停在最后一帧，表现成「跳过片尾就暂停」。
    if (advanceToNext()) {
      return;
    }
    // 没有可接的下一集：保持当前画面，不 seek 到结尾制造一次暂停。
    engine.notice("没有可接的下一集");
  };
  const autoSkipMediaKey = [activeSiteKey, display.vodId, display.lineIndex, display.episodeIndex].join(":");
  const { pending: autoSkipPending, cancel: cancelAutoSkip } = useAutoSkipPrompt({
    videoRef,
    mediaKey: autoSkipMediaKey,
    // 实例重建（换源失败退回整页 / HMR）也是新的一次播放：重新判一次片头。
    attachSignal: playerRoot,
    enabled: skipEnabled,
    introMs: introMs(skipConfig),
    outroMs: outroMs(skipConfig),
    onTrigger: (kind: SkipKind) => (kind === "intro" ? doSkipIntro() : doSkipOutro()),
  });
  // 切换在途 → ArtPlayer 原生 loading；收口即隐藏。
  useEffect(() => {
    engine.setLoading(switching || engine.switching);
  }, [switching, engine]);

  // 「下一集」按钮：详情未到时 lines 为空，按钮先以禁用态存在。
  episodeNavRef.current = {
    canNext: canPlayNext,
    onNext: () => goEpisode(1),
    switching,
  };

  /* 播放舞台：画面 + 分辨率角标（角标是 portal，渲染进 ArtPlayer 根节点）。 */
  const stageNode = (
    <>
      <PlayerStage
        resolving={resolving}
        stage={stage}
        reloading={reloading}
        switching={switching || engine.switching}
        playable={playable}
        pending={resolved === null}
        resolveError={resolveError}
        hasNextLine={lines.length > 1}
        playbackError={playbackError}
        retryable={resolveRetryable}
        containerRef={containerRef}
        poster={posterUrl ?? undefined}
        onNextLine={nextLine}
        nextLineBusy={nextLineBusy}
      />
      <PlayerResolution
        host={playerRoot}
        label={resolutionBadge(videoMeta)}
        detail={resolutionDetail(videoMeta.width, videoMeta.height)}
        episode={activeEpisodeName}
        bitrate={videoMeta.bitrateKbps}
      />
      <SkipOverlay
        host={playerRoot}
        pending={autoSkipPending}
        onCancelAuto={cancelAutoSkip}
      />
      <SkipSettingsDialog
        host={playerRoot}
        open={skipSettingsOpen}
        config={skipConfig}
        enabled={skipEnabled}
        onEnabledChange={applySkipEnabled}
        getPlayhead={getPlayhead}
        onConfigChange={applySkipConfig}
        onClose={() => setSkipSettingsOpen(false)}
      />
    </>
  );

  return (
    <section className="page page--player">
      <PlayerHeader
        vodName={activeVodName}
        episodeName={activeEpisodeName}
        onBack={onBack}
        favorite={favorite}
        favBusy={favBusy}
        onToggleFavorite={() => void toggleFavorite()}
      />

      <div className="page-body">
        {/* 播放/解析错误统一在播放器画面里展示（PlayerStage），页面顶部不再挂红条。 */}
        {stageNode}
        <PlayerAbout
          vod={vod}
          fallbackName={activeVodName}
          siteKey={activeSiteKey}
          siteName={activeSiteName}
          lineName={activeLine?.name}
          episodeLabel={nowEpisode || undefined}
          douban={doubanMeta}
          loading={catalogStatus === "loading"}
          detailError={catalogStatus === "error" ? catalogError : ""}
          onRetryDetail={retryCatalog}
          // 换源入口必须独立于剧集数据存在：目录没取到时它是唯一可用的出路，
          // 不能跟着选集区一起消失（「地址拿不到 → 换源也没了」就是这么做出来的）。
          onSwitchSource={sites.length > 0 ? () => setShowSources(true) : undefined}
          onPlayExternal={
            EXTERNAL_PLAY_ENABLED ? () => void playExternal() : undefined
          }
        />

        {/* 选集区同样按目录状态独立渲染：加载中有占位、失败有原因与重试，
            不再「没有剧集就整块消失」——那会让用户以为换集功能坏了。 */}
        {lines.length > 0 || catalogStatus !== "ready" ? (
          <EpisodePanel
            lines={lines}
            panelLine={panelLine}
            lineIndex={display.lineIndex}
            episodeIndex={display.episodeIndex}
            pendingPick={pendingPick}
            loading={panelBusy}
            status={catalogStatus}
            error={catalogError}
            onRetry={retryCatalog}
            setPanelLine={setPanelLine}
            goToEpisode={selectEpisode}
            onSwitchSource={sites.length > 0 ? () => setShowSources(true) : undefined}
          />
        ) : null}

        {showSources ? (
          <SourcePicker
            title={activeVodName}
            currentSiteKey={activeSiteKey}
            currentSiteName={activeSiteName}
            sites={sites}
            notice={
              allowFailover
                ? undefined
                : "当前源禁止自动换源，手动切换仍由你决定。"
            }
            onPick={switchSource}
            onClose={() => setShowSources(false)}
          />
        ) : null}
      </div>
    </section>
  );
}
