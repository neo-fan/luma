/**
 * 更新下载进度的收敛逻辑。
 *
 * 后端按通道逐条尝试：某条通道中途断流会换下一条，已落盘的字节通过 Range
 * 续传；通道不支持 Range 时只能从 0 重来。两种情形都会让「已下载」变小，
 * 直接渲染就会出现进度条往回跳——用户看到的是「乱跳」，实际是换通道。
 *
 * 这里把两件事分开：
 * - 同一通道内**单调不减**（事件乱序、重复投递都不许让条子后退）；
 * - 换通道才允许重置，并把「是否真的退回去了」作为 `rewound` 交给界面，
 *   由界面决定是平滑过渡还是直接落位。
 */
import type { UpdateProgress } from "../types/luma";

export interface ProgressView {
  progress: UpdateProgress;
  /** 这一条事件让进度条退回去了：通道不支持续传，只能从 0 重下。 */
  rewound: boolean;
}

export function mergeProgress(
  prev: ProgressView | null,
  next: UpdateProgress,
): ProgressView {
  if (!prev) {
    return { progress: next, rewound: false };
  }
  const before = prev.progress;
  if (next.attempt !== before.attempt) {
    return { progress: next, rewound: next.downloaded < before.downloaded };
  }
  if (next.downloaded < before.downloaded) {
    // 同一通道内不该后退，只可能是乱序或重复投递：留住较大值，别抖。
    return { progress: { ...next, downloaded: before.downloaded }, rewound: false };
  }
  return { progress: next, rewound: false };
}

export function percentOf(progress: UpdateProgress | null): number {
  if (!progress || progress.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((progress.downloaded / progress.total) * 100));
}

/** 通道名：与后端日志一致，空串说成「直连」。 */
export function channelLabel(source: string): string {
  return source ? `加速 ${source}` : "直连 GitHub";
}
