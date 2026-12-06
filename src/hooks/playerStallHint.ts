/**
 * 卡顿提示：再次卡住时，在转圈下方补一行「已等待 Ns · ↓ x KB/s」。
 *
 * 卡顿时画面只剩转圈，用户分不清「源慢但还在走」和「已经死了」。速率取反代
 * `/meter` 的真实下载量（hls.js 量的是 MSE 回环速度，没有参考价值），数字每拍
 * 刷新本身就是「还在动」的持续证据；每秒不到 1KB 报结论「源几乎无数据」，卡满
 * 12s 补「建议换线」——只报等了多久，等于让用户一直等下去。
 *
 * 只做展示，不参与判决：判死与换线在会话状态机和 UI 里，读数只用来描述「还在不在
 * 动」。首帧前不显示（那段交给 `onSlowNotice`）；暂停 / 判死 / 实例被换掉即撤。
 *
 * 依赖只有 `<video>` 的事件与 `style.opacity`，不 import ArtPlayer，可在 node 下
 * 用假元素测（见 `playerStallHint.test.ts`）。
 */
import { formatBytesPerSec } from "../lib/bytes";

/** 只用到 opacity 与文本；真实 `<div>` 结构上满足。 */
export interface StallHintElement {
  textContent: string;
  style: { opacity: string };
}

/** 判定「停住了没」需要的最小媒体面。 */
export interface StallHintVideo {
  readonly paused: boolean;
  readonly ended: boolean;
  readonly readyState: number;
  addEventListener: HTMLVideoElement["addEventListener"];
  removeEventListener: HTMLVideoElement["removeEventListener"];
}

export interface StallHintOptions {
  /** 提示节点：调用方已挂进播放器根（`.art-video-player`），初始 opacity=0。 */
  element: StallHintElement;
  video: StallHintVideo;
  /** 当前下载速率（字节/秒）；`null` = 还没采到，提示里就不写速率。 */
  rateBps?: () => number | null;
  /** 当前播放位置的缓冲余量（秒）：有缓存时不能把上游停下拉流说成「源死了」。 */
  bufferedAhead?: () => number;
  /** 卡顿持续多久才显示（过滤重缓冲抖动，避免每 0.5s 闪一下）。 */
  showAfterMs?: number;
  /** 卡顿持续多久记一条 warn（release 现场没有卡顿日志，这是唯一取证点）。 */
  logAfterMs?: number;
  /** 允许在此刻提示（调用方按「已经在看」给，首帧前交给 onSlowNotice）。 */
  isEnabled?: () => boolean;
  /** 身份校验：实例已被换掉时不写已释放的节点。 */
  isCurrent?: () => boolean;
  log?: (stage: string, context: Record<string, unknown>) => void;
  tickMs?: number;
  now?: () => number;
  setInterval?: (cb: () => void, ms: number) => number;
  clearInterval?: (handle: number) => void;
}

export interface StallHintHandle {
  /** 挂事件与定时器，返回停止函数（幂等）。 */
  start: () => () => void;
  /** 是否正在显示（测试与探针用）。 */
  readonly visible: boolean;
}

/** 1.2s：低于此值的抖动是正常重缓冲，提示只会闪。 */
const DEFAULT_SHOW_AFTER_MS = 1_200;
/** 6s：到这个量级才值得留一条日志。 */
const DEFAULT_LOG_AFTER_MS = 6_000;
const DEFAULT_TICK_MS = 500;
/** 秒数封顶：涨到三位数既没有信息量，也让人以为应用在傻等（1.1.x 踩过）。 */
const MAX_SHOWN_SEC = 60;
/** 到这个量级还没出画，光报「等了多久」不够用：得给一条出路。 */
const SWITCH_HINT_MS = 12_000;
/** 每秒不到这么多字节 = 上游几乎没在交付（死链上反代仍会搬回几百字节错误页）。 */
const DRY_BPS = 1024;
/** 当前位置还有这么多秒可播，就不报「源几乎无数据 / 建议换线」。 */
const BUFFERED_MIN_SEC = 1;

/** `已等待 6s · ↓ 52 KB/s`；`bps` 为 null 时只报等待时长。 */
export function formatStallText(
  waitedMs: number,
  bps: number | null,
  options: { suggestSwitch?: boolean; bufferedAheadSec?: number } = {},
): string {
  const sec = Math.min(MAX_SHOWN_SEC, Math.max(1, Math.floor(waitedMs / 1000)));
  const parts = [sec >= MAX_SHOWN_SEC ? `已等待 ${MAX_SHOWN_SEC}s+` : `已等待 ${sec}s`];
  const ahead = options.bufferedAheadSec ?? 0;
  if (ahead > BUFFERED_MIN_SEC) {
    // hls.js 缓冲够时本来就会停止拉流，反代速率为 0 不能读成「源死了」。
    parts.push(`已缓存 ${Math.max(1, Math.round(ahead))}s · 上游无新增`);
  } else if (bps !== null) {
    // 结论优先于读数：`↓ 87 B/s` 会让人以为还在慢慢下。
    parts.push(bps < DRY_BPS ? "源几乎无数据" : `↓ ${formatBytesPerSec(bps)}`);
  }
  // 还有缓存可播时不催换线：播完缓存再给结论。
  if (options.suggestSwitch && ahead <= BUFFERED_MIN_SEC) {
    parts.push("建议换线");
  }
  return parts.join(" · ");
}

export function createStallHint(options: StallHintOptions): StallHintHandle {
  const { element, video } = options;
  const rateBps = options.rateBps ?? (() => null);
  const bufferedAhead = options.bufferedAhead ?? (() => 0);
  const showAfterMs = options.showAfterMs ?? DEFAULT_SHOW_AFTER_MS;
  const logAfterMs = options.logAfterMs ?? DEFAULT_LOG_AFTER_MS;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const isCurrent = options.isCurrent ?? (() => true);
  const isEnabled = options.isEnabled ?? (() => true);
  const now = options.now ?? (() => Date.now());
  const timer = options.setInterval ?? ((cb, ms) => window.setInterval(cb, ms));
  const clearTimer = options.clearInterval ?? ((handle) => window.clearInterval(handle));
  const log = options.log ?? (() => {});

  /** 本轮卡顿的起点（0 = 当前没在卡）。 */
  let since = 0;
  let visible = false;
  let logged = false;
  let handle: number | null = null;
  let disposed = false;

  const hide = () => {
    visible = false;
    element.style.opacity = "0";
  };

  /**
   * 结束本轮卡顿。`report` 只对「真的恢复了」为真：暂停 / 判死 / 换实例是这一轮
   * 被中断，记成 recovered 会在日志里留下假的恢复时长。
   */
  const endRound = (report: boolean) => {
    const startedAt = since;
    const wasVisible = visible;
    since = 0;
    logged = false;
    if (wasVisible) {
      hide();
    }
    if (!report || !startedAt) {
      return;
    }
    const waitedMs = now() - startedAt;
    if (waitedMs >= logAfterMs) {
      log("stall recovered", { waitedMs, rateBps: rateBps() });
    }
  };

  const begin = () => {
    if (disposed || since || video.paused || video.ended) {
      return;
    }
    if (!isCurrent() || !isEnabled()) {
      return;
    }
    since = now();
    logged = false;
  };

  const tick = () => {
    if (!since) {
      return;
    }
    // 判死 / 用户暂停 / 实例被换掉：撤下即可，不算本轮「已恢复」。
    if (!isCurrent() || !isEnabled() || video.paused || video.ended) {
      endRound(false);
      return;
    }
    const waitedMs = now() - since;
    if (waitedMs >= showAfterMs) {
      visible = true;
      element.textContent = formatStallText(waitedMs, rateBps(), {
        suggestSwitch: waitedMs >= SWITCH_HINT_MS,
        bufferedAheadSec: bufferedAhead(),
      });
      element.style.opacity = "1";
    }
    if (!logged && waitedMs >= logAfterMs) {
      logged = true;
      log("stall buffering", {
        waitedMs,
        rateBps: rateBps(),
        readyState: video.readyState,
      });
    }
  };

  /** 事件与处理一一对应：waiting/stalled 同义，其余三个都是「这一轮结束」。 */
  const EVENTS: Array<[string, () => void]> = [
    ["waiting", begin],
    ["stalled", begin],
    ["playing", () => endRound(true)],
    ["pause", () => endRound(false)],
    ["ended", () => endRound(false)],
    ["emptied", () => endRound(false)],
  ];

  const stop = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const [type, handler] of EVENTS) {
      video.removeEventListener(type, handler);
    }
    if (handle !== null) {
      clearTimer(handle);
      handle = null;
    }
    endRound(false);
  };

  return {
    get visible() {
      return visible;
    },
    start: () => {
      if (!disposed && handle === null) {
        for (const [type, handler] of EVENTS) {
          video.addEventListener(type, handler);
        }
        handle = timer(tick, tickMs);
      }
      return stop;
    },
  };
}
