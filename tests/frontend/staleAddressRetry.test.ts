/**
 * 长时间暂停后地址失效的自愈：出过画的地址连续报错时，先重新解析一次地址，
 * 而不是立刻把「换一条线路」的错误卡甩给用户。
 *
 * 这一层不跑真实 MSE（jsdom 没有），按源码文本钉住三个约束：
 * 1. 自动重解析只发生在「已经出画」的失败路径，没出画的线路判死语义不变；
 * 2. 回调走 ref 转发，身份每帧变也不得进内核 effect 依赖（否则正在播的实例被重建）；
 * 3. 同一地址只补一次、直播不适用，坏源不会陷入「刷新→同一地址→再刷新」的死循环。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p: string) => readFileSync(resolve(here, "../..", p), "utf8");
const decoders = src("src/hooks/playerDecoders.ts");
const engine = src("src/hooks/usePlayerEngine.ts");
const page = src("src/pages/PlayerPage.tsx");

describe("stale play address retry after long pause", () => {
  it("offers a re-resolve only on the already-played failure path", () => {
    // reportLineFailure 的两个分支顺序不能反：出过画先作废地址、再给自动补救机会，
    // 只有补救拒绝才出「换一条线路」的卡；没出画仍照旧判死。
    const fn = decoders.slice(decoders.indexOf("const reportLineFailure"));
    const hasPlayed = fn.indexOf("if (host.session.hasPlayed())");
    const invalidate = fn.indexOf("host.session.invalidateAddress();");
    const retry = fn.indexOf("if (host.session.retryStaleAddress?.())");
    const errorCard = fn.indexOf("host.ui.error(card);", retry);
    const failover = fn.indexOf("host.session.failover(\"hlsFatal\", reason);");
    expect(hasPlayed).toBeGreaterThan(-1);
    expect(invalidate).toBeGreaterThan(hasPlayed);
    expect(retry).toBeGreaterThan(invalidate);
    expect(errorCard).toBeGreaterThan(retry);
    expect(failover).toBeGreaterThan(errorCard);
  });

  it("routes the callback through a ref, never through the engine deps", () => {
    expect(engine).toContain("const onStaleAddressRef = useRef(onStaleAddress);");
    expect(engine).toContain("onStaleAddressRef.current = onStaleAddress;");
    expect(engine).toContain("retryStaleAddress: () => onStaleAddressRef.current?.() ?? false");
    // 内核主 effect 的依赖表没有它——否则每次渲染的新函数身份都会重建播放器。
    const deps = engine.slice(engine.lastIndexOf("}, [resolved, resolving, historyReady, siteKey]);") - 200);
    expect(deps).not.toContain("onStaleAddress,");
  });

  it("dedupes by address and never retries a live channel", () => {
    expect(page).toContain('if (id.siteKey === "live" || !resolved?.proxyUrl)');
    expect(page).toContain("if (state.url === resolved.proxyUrl && state.count >= 1)");
  });

  it("preserves progress and bypasses the cache when re-resolving", () => {
    const fn = page.slice(page.indexOf("onStaleAddress: () =>"));
    expect(fn).toContain("resumeMsRef.current = Math.round(");
    expect(fn).toContain("setVideoError(\"\");");
    expect(fn).toContain("reload();");
    // 刷新按钮重置额度，自动补救不重置——两条路径必须分开。
    expect(page).toContain("staleRetryRef.current = { key: \"\", url: \"\", count: 0 };");
  });

  it("never relies on a timer to guess when a token expired", () => {
    // 触发证据是源明确返回的连续 4xx/5xx，不是暂停时长定时器。
    expect(page).not.toMatch(/onStaleAddress[\s\S]{0,600}setTimeout/);
  });
});
