/**
 * 历史续播的「同一部内容」判据。
 *
 * 历史按剧名合并成一行（`title_key`），换源后 site/vod/集名都会变。剧集靠集号
 * 区分；单集电影在不同源上会被写成「正片 / HD国语 / 1080P」，没有集号，若仍
 * 要求集名相同，新源就会从 0 起播并把同一行的进度覆盖掉。单集内容只允许按
 * 剧名续播，多集内容仍走原来的地址 / 集名判据。
 */
export interface HistoryResumeRef {
  playUrl?: string;
  episodeName?: string;
  episodeNumber?: number | null;
}

export interface CurrentResumeRef {
  playUrl: string;
  episodeName: string;
  episodeNumber?: number | null;
  /** 当前线路只有一集（单集电影 / 短片）。 */
  singleEpisode: boolean;
}

export function samePlaybackEpisode(
  hit: HistoryResumeRef | null | undefined,
  current: CurrentResumeRef,
): boolean {
  if (!hit) {
    return false;
  }
  if (hit.playUrl && hit.playUrl === current.playUrl) {
    return true;
  }
  if (hit.episodeName && hit.episodeName === current.episodeName) {
    return true;
  }
  return (
    current.singleEpisode &&
    hit.episodeNumber == null &&
    current.episodeNumber == null
  );
}
