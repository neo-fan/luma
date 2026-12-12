import { Star } from "lucide-react";
import { useEffect, useState } from "react";
import type { Navigate } from "../lib/nav";
import AsyncBoundary from "../components/AsyncBoundary";
import ConfirmDialog from "../components/ConfirmDialog";
import FavStar from "../components/FavStar";
import GoHomeButton from "../components/GoHomeButton";
import PlayButton from "../components/PlayButton";
import VodCard from "../components/VodCard";
import { api, errorMessage } from "../lib/invoke";
import { backfillCovers, mergeMeta } from "../lib/coverBackfill";
import { detailTargetFor, resolvePlayRecord, vodSeedFromRef } from "../lib/playbackTarget";
import { putDetailSeed } from "../lib/handoff";
import { usePageState } from "../lib/usePageState";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { sameTitle } from "../lib/format";
import { notify } from "../lib/notify";
import { useAppStore } from "../stores/appStore";
import type { FavoriteItem, HistoryItem, VodRef } from "../types/luma";

interface FavoritesPageProps {
  navigate: Navigate;
}

/** 收藏页：列表 + 取消收藏。 */
export default function FavoritesPage({ navigate }: FavoritesPageProps) {
  // 点卡片弹详情框（与首页/搜索页一致）；续播按钮仍直接进播放页。
  const openDetailModal = useAppStore((s) => s.openDetailModal);
  // 收藏是本地 SQLite 读，成本极低：列表先直出，再静默刷新（详情页刚点过
  // 星标时能立刻反映出来），有数据时不再闪 Spinner。
  const [items, setItems] = usePageState<FavoriteItem[]>("favorites:items", []);
  /**
   * `siteKey:vodId → 分辨率`，来自历史记录。
   *
   * 收藏表本身不存分辨率：它只有「想看的」这层语义，而分辨率是「真播出过画」
   * 才拿得到的事实。历史里既然存了，就在这里联查一次，收藏条目才显示角标。
   */
  const [resolutions, setResolutions] = useState<Record<string, string>>({});
  /**
   * 历史行列表：收藏只是书签，进哪条源 / 看到哪集要以**历史**为准。两入口共用
   * `detailTargetFor` 解析，收藏落后于历史时也跟着最后看的源走，进度才一致。
   */
  const [historyRows, setHistoryRows] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { busy: busyKey, run: runAction } = useAsyncAction<string>();
  const [reload, setReload] = useState(0);
  /** 批量管理：多选后一次删除，替代逐条点星标。 */
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBatch, setConfirmBatch] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  const rowKey = (item: FavoriteItem) => `${item.siteKey}-${item.vodId}`;
  const toggleSelected = (item: FavoriteItem) => {
    const key = rowKey(item);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };
  const exitManaging = () => {
    setManaging(false);
    setSelected(new Set());
  };

  /** 进详情前把收藏行的片名/封面交出去，详情页首帧不用等 detailContent。 */
  const openDetail = (item: FavoriteItem) => {
    const target = detailTargetFor(item, historyRows);
    // 缺 siteKey / vodId 会拼出 `#/detail//123` 这种路由匹配不上的地址，以前会被
    // 兜底静默送回首页（看起来就是「点播放跳首页」）。残缺数据不交给任何入口。
    if (!target.siteKey || !target.vodId) {
      notify.error("这条收藏缺少片源信息，无法打开");
      return;
    }
    putDetailSeed(target.siteKey, vodSeedFromRef(item, target));
    // 与首页 / 搜索页一致：点卡片弹详情框，不跳整页详情。
    openDetailModal({
      siteKey: target.siteKey,
      vodId: target.vodId,
      title: target.title,
    });
  };

  /**
   * 卡片上的「播放」按钮：**能续播就直接进播放页**，不再绕一道详情页。
   *
   * 收藏行只有片名/海报（书签语义），真正的播放数据在历史里——按同一套
   * `resolvePlayRecord` 规则找到那部剧的历史行，带 `playUrl` 就照「播放」页
   * 的继续播放一样直接开播（同一个载荷形状，播放页首帧直接成型）；从没看过
   * 才回落到详情页选集。
   */
  const playNow = (item: FavoriteItem) => {
    const identity = resolvePlayRecord(item, historyRows);
    if (!identity.siteKey || !identity.vodId) {
      notify.error("这条收藏缺少片源信息，无法播放");
      return;
    }
    const record = historyRows.find(
      (row) => row.siteKey === identity.siteKey && row.vodId === identity.vodId,
    );
    if (!record?.playUrl) {
      openDetail(item);
      return;
    }
    navigate({
      name: "player",
      siteKey: record.siteKey,
      vodId: record.vodId,
      vodName: record.name || item.name,
      playUrl: record.playUrl,
      episodeName: record.episodeName ?? "",
      playFrom: record.playFrom,
    });
  };

  useEffect(() => {
    let alive = true;
    const run = async () => {
      if (items.length === 0) {
        setLoading(true);
      }
      setError("");
      try {
        const [list, history] = await Promise.all([
          api.favoritesList(),
          // 历史读取失败不影响收藏列表，最多是角标不显示。
          api.historyList().catch(() => [] as HistoryItem[]),
        ]);
        if (alive) {
          // 直播历史（siteKey="live"）不是「一部片」：拿去解析收藏会造成
          // `#/player/live/…` 这种看不懂的落点，历史页同样把它挡在外面。
          const rows = history.filter((row) => row.siteKey !== "live");
          setItems(list);
          setHistoryRows(rows);
          setResolutions(
            rows.reduce<Record<string, string>>((acc, one) => {
              if (one.resolution) {
                acc[`${one.siteKey}:${one.vodId}`] = one.resolution;
              }
              return acc;
            }, {}),
          );
        }
      } catch (err) {
        if (alive) {
          setItems([]);
          setError(errorMessage(err));
        }
      } finally {
        if (alive) {
          setLoading(false);
        }
      }
    };
    void run();
    return () => {
      alive = false;
    };
    // items 故意不进依赖：只在挂载 / 手动刷新时读库，渲染写入不再触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);

  // 从播放页「详情还没到就点收藏」产生的条目没有封面：回查一次详情补上。
  useEffect(() => {
    if (items.length === 0) {
      return;
    }
    let alive = true;
    void backfillCovers(items, "favorites", (patch) => {
      if (!alive) {
        return;
      }
      setItems((list) =>
        list.map((one) =>
          one.siteKey === patch.siteKey && one.vodId === patch.vodId
            ? mergeMeta(one, patch)
            : one,
        ),
      );
    });
    return () => {
      alive = false;
    };
    // 只跟条数：回填改写条目时长度不变，不会重跑。
  }, [items.length, setItems]);

  const remove = async (item: FavoriteItem) => {
    const key = `${item.siteKey}-${item.vodId}`;
    setError("");
    const ref: VodRef = {
      siteKey: item.siteKey,
      vodId: item.vodId,
      name: item.name,
      pic: item.pic,
      remarks: item.remarks,
      siteName: item.siteName,
    };
    await runAction(key, async () => {
      await api.favoritesToggle(ref);
      setItems((list) =>
        list.filter(
          (one) =>
            !(
              sameTitle(one.name, item.name) ||
              (one.siteKey === item.siteKey && one.vodId === item.vodId)
            ),
        ),
      );
      notify.info("已取消收藏");
    }).catch((err) => {
      setError(`取消收藏失败：${errorMessage(err)}`);
    });
  };

  /** 批量删除：逐条 toggle（与单条删除同一套后端语义），成功后一次性收起选择态。 */
  const removeSelected = async () => {
    setConfirmBatch(false);
    setBatchBusy(true);
    setError("");
    const picked = items.filter((item) => selected.has(rowKey(item)));
    const done: string[] = [];
    try {
      for (const item of picked) {
        await api.favoritesToggle({
          siteKey: item.siteKey,
          vodId: item.vodId,
          name: item.name,
          pic: item.pic,
          remarks: item.remarks,
          siteName: item.siteName,
        });
        done.push(rowKey(item));
      }
      setItems((list) => list.filter((one) => !done.includes(rowKey(one))));
      notify.success(`已移除 ${done.length} 条收藏`);
      exitManaging();
    } catch (err) {
      // 部分成功也要反映到列表，不能让用户看到「还在」却已经删掉的条目。
      if (done.length > 0) {
        setItems((list) => list.filter((one) => !done.includes(rowKey(one))));
        setSelected((prev) => {
          const next = new Set(prev);
          done.forEach((key) => next.delete(key));
          return next;
        });
      }
      setError(`批量删除未完成：${errorMessage(err)}`);
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <section className="page">
      <header className="page-head">
        <div className="page-head__main">
          <h1 className="page-title">收藏</h1>
          <span className="page-meta">共 {items.length} 条</span>
        </div>
        {items.length > 0 ? (
          <div className="fav-toolbar">
            {managing ? (
              <>
                <span className="page-meta">已选 {selected.size} 条</span>
                <button
                  type="button"
                  className="btn btn--sm btn--danger"
                  disabled={selected.size === 0 || batchBusy}
                  onClick={() => setConfirmBatch(true)}
                >
                  删除选中
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={batchBusy}
                  onClick={exitManaging}
                >
                  完成
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => setManaging(true)}
              >
                管理
              </button>
            )}
          </div>
        ) : null}
      </header>
      <div className="page-body">
        <AsyncBoundary
          loading={loading}
          error={error}
          isEmpty={items.length === 0}
          loadingLabel="正在加载收藏…"
          emptyTitle="还没有收藏任何影片"
          emptyDescription="在影片详情弹框里点右上角星标，就能把影片收进这里。"
          emptyIcon={Star}
          onRetry={() => setReload((value) => value + 1)}
          emptyAction={<GoHomeButton navigate={navigate} />}
        >
          <div className="vod-grid">
            {items.map((item) => {
              const key = rowKey(item);
              return (
                <div
                  className={`fav-item${managing ? " is-managing" : ""}`}
                  key={key}
                >
                  {managing ? (
                    <button
                      type="button"
                      className="fav-select"
                      aria-pressed={selected.has(key)}
                      aria-label={`选择《${item.name}》`}
                      onClick={() => toggleSelected(item)}
                    >
                      <span className="fav-select__box" aria-hidden="true" />
                    </button>
                  ) : (
                    <>
                      <PlayButton label="播放" onPlay={() => playNow(item)} />
                      {/* 已收藏用实心金星表示，点它即取消——和详情页那颗星是同一套语言，
                          比一个「×」更能说明「这条已经在收藏里」。 */}
                      <FavStar
                        on
                        busy={busyKey === key}
                        onToggle={() => void remove(item)}
                        className="fav-item__unfav"
                      />
                    </>
                  )}
                  <VodCard
                    title={item.name}
                    pic={item.pic}
                    remarks={item.remarks}
                    resolution={resolutions[`${item.siteKey}:${item.vodId}`]}
                    sub={item.siteName}
                    doubanTitle={item.name}
                    onOpen={
                      managing ? () => toggleSelected(item) : () => openDetail(item)
                    }
                  />
                </div>
              );
            })}
          </div>
          {!managing && items.length <= 4 ? (
            <p className="fav-hint">
              点卡片选集或换源；点右上角「管理」可批量移除。
            </p>
          ) : null}
        </AsyncBoundary>

        <ConfirmDialog
          open={confirmBatch}
          title="移除选中的收藏"
          message={`确定移除选中的 ${selected.size} 条收藏吗？`}
          confirmText="移除"
          danger
          onConfirm={() => void removeSelected()}
          onCancel={() => setConfirmBatch(false)}
        />
      </div>
    </section>
  );
}
