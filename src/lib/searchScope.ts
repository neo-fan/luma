/**
 * 搜索页的「按站收敛」。
 *
 * 下拉框有两个语义，缺一个都像坏了：
 *  1. 下一次搜索只查这一站（提交时读 `target`）；
 *  2. **已经拿到的结果立刻按源过滤**——用户搜完再换站，是把它当筛选用，
 *     不是想再等一次 12~20 秒的聚合。
 *
 * 只在渲染层收敛：`hits` 始终保留全量，切回「全部站点」立刻还原，
 * 也不需要重新请求任何源。
 */
export function scopeBySite<T extends { siteKey: string }>(
  hits: T[],
  siteKey: string,
  allKey: string,
): T[] {
  if (siteKey === allKey) {
    return hits;
  }
  return hits.filter((hit) => hit.siteKey === siteKey);
}
