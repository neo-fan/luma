/**
 * 选集筛选与倒序的唯一口径。
 *
 * 详情页与播放页选集面板都要「按名称/集号筛、可倒序」，早先是两份实现：详情页
 * 命中 `名称包含 || 序号精确`，播放页只 `名称包含`。同一个「12」因此在播放页
 * 连「第 120 集」一起列出来，在详情页却精确落到第 12 集——两处对同一部剧给出
 * 不同的筛选结果。这里收成一份。
 *
 * 只提供纯函数与阈值；筛选词、倒序这些**状态**仍归各自页面：详情页存进
 * `usePageState`（切走再回来不丢），播放页选集面板只活在组件生命周期内。
 */
import type { Episode } from "./format";

/** 集数超过这个数才给筛选行：短剧多一个输入框纯属噪音。 */
export const EPISODE_FILTER_AT = 24;

export interface IndexedEpisode {
  episode: Episode;
  /** 在**原始**剧集数组里的下标：筛选与倒序只换展示顺序，不动这个值。 */
  index: number;
}

/**
 * 过滤 + 倒序。
 *
 * 关键词按「集号」还是「名称」解释，取决于它是不是纯数字，两者**不混用**：
 * 混着用（名称也 `includes`）会让「12」命中「第 120 集」，集号筛选在百集长篇
 * 里就形同虚设。纯数字要求集号**精确**相等；其余按名称包含（「第2季」「SP」）。
 */
export function filterEpisodes(
  episodes: Episode[],
  keyword: string,
  reverse: boolean,
): IndexedEpisode[] {
  const word = keyword.trim().toLowerCase();
  const byNumber = /^\d+$/.test(word);
  const visible: IndexedEpisode[] = [];
  episodes.forEach((episode, index) => {
    if (word) {
      const hit = byNumber
        ? String(index + 1) === word
        : episode.name.toLowerCase().includes(word);
      if (!hit) {
        return;
      }
    }
    visible.push({ episode, index });
  });
  return reverse ? visible.reverse() : visible;
}
