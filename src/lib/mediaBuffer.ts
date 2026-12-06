/**
 * 当前播放位置的缓冲余量。
 *
 * 只认覆盖 `currentTime` 的那一段 TimeRange：播放头不能跨过缓冲空洞，所以前方
 * 另一段再长也不算「现在可播」。源失败时用它决定「先播完缓存」还是「立即报错」。
 */
export interface BufferedVideo {
  readonly currentTime: number;
  readonly buffered: {
    readonly length: number;
    start(index: number): number;
    end(index: number): number;
  };
}

/** 覆盖当前播放头的缓冲段还剩多少秒；不在任何段内（空洞）返回 0。 */
export function bufferedAheadSeconds(video: BufferedVideo, tolerance = 0.25): number {
  const at = video.currentTime;
  for (let index = 0; index < video.buffered.length; index += 1) {
    const start = video.buffered.start(index);
    const end = video.buffered.end(index);
    if (start <= at + tolerance && end > at) {
      return Math.max(0, end - at);
    }
  }
  return 0;
}
