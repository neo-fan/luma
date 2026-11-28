import type { ReactNode } from "react";
import IconButton from "./IconButton";

interface Props {
  query: string;
  onQueryChange: (value: string) => void;
  reverse: boolean;
  onToggleReverse: () => void;
  /** 当前展示的集数（筛选后的数量）。 */
  shown: number;
  /** 行尾附加信息，如详情页的「上次看到：第 N 集」。 */
  children?: ReactNode;
}

/**
 * 选集筛选行：详情页与播放页选集面板共用。
 *
 * 抽出来是为了「同一个词在两处筛出同一批集」——之前 placeholder、命中口径、
 * 计数文案各写一份，改一处漏一处。
 */
export default function EpisodeFilterBar({
  query,
  onQueryChange,
  reverse,
  onToggleReverse,
  shown,
  children,
}: Props) {
  return (
    <div className="episode-tools">
      <input
        className="input"
        type="text"
        value={query}
        placeholder="筛选剧集名称 / 集号"
        aria-label="筛选剧集"
        onChange={(event) => onQueryChange(event.target.value)}
      />
      <IconButton
        name="sort"
        label={reverse ? "正序" : "倒序"}
        pressed={reverse}
        className="icon-btn--flip"
        onClick={onToggleReverse}
      />
      <span className="page-meta">显示 {shown} 集</span>
      {children}
    </div>
  );
}
