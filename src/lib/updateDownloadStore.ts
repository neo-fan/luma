/**
 * 更新下载的**会话级**状态。
 *
 * 为什么不能放在组件里：后端下载是一个独立的异步任务 + 互斥闸门，界面只是
 * 观察者。设置页一卸载（切去别的路由），组件 state 就丢了、进度事件也退订了，
 * 而后端仍在传字节；回到设置页看到的是 idle，再点「下载更新」直接撞上
 * 「已经有一个下载在进行」——用户读成「路由切换把下载弄坏了」。
 *
 * 所以状态提到模块级：
 * - 进度订阅整个会话只建一次（`connectProgress`），组件卸载不退订；
 * - 面板用 `useSyncExternalStore` 直接读，切走切回都是同一份进度；
 * - 后端仍拒绝（例如下载在本次订阅建立前就已开始）时，用 `adoptRunning()`
 *   把界面切到「下载中」，让后续事件继续把进度画出来。
 */
import type { UpdateProgress } from "../types/luma";
import { mergeProgress, type ProgressView } from "./updateProgress";

export type DownloadPhase = "idle" | "downloading" | "ready";

export interface DownloadState {
  phase: DownloadPhase;
  view: ProgressView | null;
  /** 已校验通过的安装包路径，`ready` 才有值。 */
  installer: string;
}

const INITIAL: DownloadState = { phase: "idle", view: null, installer: "" };

let state: DownloadState = INITIAL;
const listeners = new Set<() => void>();

function emit(next: DownloadState): void {
  state = next;
  // 快照必须是稳定引用：useSyncExternalStore 靠引用变化判断是否重渲染。
  for (const listener of listeners) {
    listener();
  }
}

export function getDownloadState(): DownloadState {
  return state;
}

export function subscribeDownload(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 开始一次下载：清掉上一轮的进度与安装包。 */
export function beginDownload(): void {
  emit({ phase: "downloading", view: null, installer: "" });
}

/** 进度事件合并：同一通道内单调不减，换通道才允许回退（见 mergeProgress）。 */
export function applyProgress(next: UpdateProgress): void {
  // 已就绪时忽略迟到事件：这一轮的下载早就结束了。
  if (state.phase === "ready") {
    return;
  }
  // 事件比界面先到（或在本次订阅建立前就开始了）时，以事件为准切到下载中。
  emit({ phase: "downloading", view: mergeProgress(state.view, next), installer: "" });
}

/** 下载完成且 SHA256 校验通过。 */
export function completeDownload(installer: string): void {
  emit({ phase: "ready", view: state.view, installer });
}

/**
 * 后端说「已经有一个下载在进行」：说明有任务在跑，而界面不知道。
 * 切到下载中（保留已有进度），后续事件会把它补齐；比让用户反复撞错误好。
 */
export function adoptRunning(): void {
  if (state.phase !== "downloading") {
    emit({ phase: "downloading", view: state.view, installer: "" });
  }
}

/** 失败后回到 idle：这一轮没留下可用安装包。 */
export function failDownload(): void {
  emit(INITIAL);
}

let connected = false;

/**
 * 接上进度事件源。整个会话只接一次——组件卸载**不能**退订，
 * 否则切走路由后进度就断了（这正是修复前的问题）。
 */
export function connectProgress(
  connect: (onProgress: (progress: UpdateProgress) => void) => void,
): void {
  if (connected) {
    return;
  }
  connected = true;
  connect(applyProgress);
}

/** 仅供测试：把模块状态复位。 */
export function resetDownloadStateForTest(): void {
  state = INITIAL;
  listeners.clear();
  connected = false;
}
