import { useEffect, useState } from "react";
import Icon from "./Icon";
import IconButton from "./IconButton";
import { useProxiedImage } from "../hooks/useProxiedImage";
import { fetchDoubanMeta } from "../lib/douban";
import type { HistoryItem } from "../types/luma";

interface HistoryRowProps {
  item: HistoryItem;
  /** 已看百分比（0 = 取不到时长，不画进度条）。 */
  watched: number;
  /** 一行副标题：线路 / 集数 / 来源 / 进度 / 时间（`historySubtitle`）。 */
  subtitle: string;
  /** 源站封面缺失 / 裂图时才懒加载的豆瓣片名（与 VodCard 一致的回退）。 */
  doubanTitle?: string;
  /** 直接续播（有 playUrl 时）。 */
  onResume: () => void;
  /** 打开详情弹框选集 / 换源。 */
  onOpen: () => void;
  onRemove: () => void;
  removing: boolean;
}

/**
 * 历史记录的一行（横向紧凑列表）。
 *
 * 历史的使用场景是「找回上次看到哪」，不是浏览挑选——大卡片网格一屏只放得下
 * 两行、海报还经常裂成色块，翻起来很费劲。改成一行一条：小海报 + 片名 + 进度
 * + 来源时间，右侧「继续播放 / 删除」，一屏能看七八条。
 *
 * 点整行 = 打开详情弹框（选集 / 换源）；点「继续播放」= 有播放串就直接续播，
 * 不绕详情——这才是历史页最常用的动作。
 */
export default function HistoryRow({
  item,
  watched,
  subtitle,
  doubanTitle,
  onResume,
  onOpen,
  onRemove,
  removing,
}: HistoryRowProps) {
  // 历史 / 收藏允许豆瓣封面兜底：源站封面能用就用源站的，缺失或裂图才去打
  // 豆瓣（列表页本身不打，避免为了封面频繁请求）。
  const sourcePic = item.pic?.trim() ?? "";
  const source = useProxiedImage(sourcePic || undefined);
  const [doubanPic, setDoubanPic] = useState("");
  const needsDouban = Boolean(doubanTitle) && (!sourcePic || source.broken);

  useEffect(() => {
    if (!needsDouban || doubanPic || !doubanTitle) {
      return;
    }
    let alive = true;
    void fetchDoubanMeta(doubanTitle).then((meta) => {
      const next = meta?.pic?.trim() || "";
      if (alive && next) {
        setDoubanPic(next);
      }
    });
    return () => {
      alive = false;
    };
  }, [needsDouban, doubanPic, doubanTitle]);

  const useDouban = Boolean(doubanPic) && (!sourcePic || source.broken);
  const poster = useProxiedImage(useDouban ? doubanPic : sourcePic || undefined);
  const canResume = Boolean(item.playUrl);

  return (
    <div className="history-row">
      <button
        type="button"
        className="history-row__main"
        onClick={onOpen}
        title={`打开《${item.name}》详情`}
      >
        <span className="history-row__poster">
          {poster.src && !poster.broken ? (
            <img
              src={poster.src}
              alt=""
              referrerPolicy="no-referrer"
              onError={poster.onError}
            />
          ) : (
            <span className="history-row__ph" aria-hidden="true" />
          )}
          {watched > 0 ? (
            <span className="history-row__progress" aria-hidden="true">
              <span style={{ width: `${watched}%` }} />
            </span>
          ) : null}
        </span>

        <span className="history-row__body">
          <span className="history-row__title">
            <span className="history-row__name">{item.name}</span>
            {item.favorite ? (
              <span className="history-row__star" title="已收藏" aria-label="已收藏">
                <Icon name="star" size={12} />
              </span>
            ) : null}
          </span>
          {subtitle ? <span className="history-row__meta">{subtitle}</span> : null}
        </span>
      </button>

      <div className="history-row__actions">
        <button
          type="button"
          className="btn btn--sm btn--primary history-row__resume"
          onClick={canResume ? onResume : onOpen}
        >
          <Icon name="play" size={13} />
          {watched > 0 ? "继续播放" : "播放"}
        </button>
        <IconButton
          name="close"
          label="删除这条历史"
          size="sm"
          // 行贴着右边缘：CSS 气泡会撑开 scrollWidth 造成整页横向溢出，
          // 这里退回原生 title（组件约定的「靠近容器边缘」用法）。
          tip="none"
          busy={removing}
          disabled={removing}
          onClick={onRemove}
        />
      </div>
    </div>
  );
}
