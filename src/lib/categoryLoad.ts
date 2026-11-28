/**
 * 分类分页请求的兜底：**空结果立即重试一次**。
 *
 * 痛点：py 源常把网络异常在脚本里 catch 成 `{"list":[]}`，源站一次抖动就会让
 * 这一页空白。用户已经在等下一页，让 ta 自己再点一次的成本远高于我们重发一次。
 *
 * 「空结果不入缓存」不在这里负责：那是 `queryClient.loadCached` 的 `isEmpty`
 * 统一约束（首页补推荐流、分类重试、详情按名回查三处共用同一条）。本模块只
 * 决定「要不要再问一次」，两次都空才把空结果交给 UI。
 */
import type { ResultPage } from "../types/luma";

export async function loadCategoryPage(
  load: (force: boolean) => Promise<ResultPage>,
  force = false,
  onRetry?: (reason: "empty" | "error", attempt: number) => void,
): Promise<ResultPage> {
  let first: ResultPage;
  try {
    first = await load(force);
  } catch (err) {
    onRetry?.("error", 1);
    // 异常本来就不进缓存，直接绕过新鲜度重试；再失败由 UI 显示错误条。
    return load(true).catch((retryErr) => {
      onRetry?.("error", 2);
      throw retryErr;
    });
  }
  if (first?.list?.length) {
    return first;
  }
  onRetry?.("empty", 1);
  const retry = await load(true).catch((err) => {
    onRetry?.("error", 2);
    throw err;
  });
  if (!retry?.list?.length) {
    onRetry?.("empty", 2);
  }
  return retry;
}
