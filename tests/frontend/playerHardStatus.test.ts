/**
 * 连续 HTTP 错误熔断的边界：只能用在「还没出画」的会话上。
 *
 * 2026-12-03 现场（2.3.2 正式版）：一部已播到 25:20 的剧集，源站个别分片
 * 连续返回 404，程序却 stopLoad() + 弹「线路连续返回错误」，错误卡盖在还在
 * 播的画面上；9 秒后源自己就恢复了（stall recovered，3.9 Mbps）。用户看到
 * 的是「缓冲条明明正常，为什么说失败」。
 *
 * 根因：连续 4xx 熔断是给「死链、转圈 15s 都不出画」准备的快速出口，出过画
 * 之后它的前提已经不成立——分片偶发 404 时 hls.js 会跳过继续播，停流反而
 * 制造中断。这一层用源码契约钉住「已出画不熔断、真死了仍由 fatal 分支报错」。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const decoders = readFileSync(resolve(here, "../../src/hooks/playerDecoders.ts"), "utf8");

/** countHardStatus 的函数体（不含后续 ERROR handler）。 */
const gate = () => {
  const start = decoders.indexOf("const countHardStatus = (data: HlsErrorView): boolean => {");
  const end = decoders.indexOf("hls.on(Hls.Events.ERROR", start);
  return decoders.slice(start, end);
};

describe("hard HTTP status breaker only applies before first frame", () => {
  it("bails out for an already-playing session instead of stopping the stream", () => {
    const body = gate();
    const played = body.indexOf("if (host.session.hasPlayed())");
    const stop = body.indexOf("hls.stopLoad();");
    const gaveUp = body.indexOf("gaveUp = true;", body.indexOf("HARD_STATUS_RUN_LIMIT"));
    expect(played).toBeGreaterThan(-1);
    // 判定必须在停流与置 gaveUp 之前；顺序反了等于先停流再后悔。
    expect(played).toBeLessThan(stop);
    expect(played).toBeLessThan(gaveUp);
    // 已出画分支返回 false = 不接管，交回 ERROR handler 让 hls.js 照常退避。
    const branch = body.slice(played, body.indexOf("gaveUp = true;", played));
    expect(branch).toContain("return false;");
  });

  it("still breaks hard on a line that never produced a frame", () => {
    const body = gate();
    expect(body).toContain("gaveUp = true;");
    expect(body).toContain("hls.stopLoad();");
    expect(body).toContain('reportLineFailure(\n      `线路连续返回错误（HTTP ${status}）`');
    // 没出画才记 source http errors：日志是「这次真的停了」的证据。
    expect(body).toContain('host.log("source http errors"');
  });

  it("keeps the fatal path as the backstop for a genuinely dead line", () => {
    // 已出画后 404 不再熔断，真死了必须有界地报错，不能永远转圈。
    const handler = decoders.slice(decoders.indexOf("hls.on(Hls.Events.ERROR"));
    expect(handler).toContain("if (!data.fatal) {");
    expect(handler).toContain("reportLineFailure(");
    // 出过画只报错、不自动换线（状态机判死的入口仍只在未出画分支）。
    const report = decoders.slice(
      decoders.indexOf("const reportLineFailure ="),
      decoders.indexOf("const countHardStatus ="),
    );
    expect(report).toContain("if (host.session.hasPlayed())");
    expect(report).toContain("host.session.invalidateAddress();");
    // failover（判死换线）只在未出画分支：hasPlayed 之后是 return，不可达。
    const played = report.indexOf("if (host.session.hasPlayed())");
    const failover = report.indexOf("host.session.failover(");
    expect(report.slice(played, failover)).toContain("return;");
  });

  it("does not count 408/429 as a hard failure", () => {
    // 超时与限流会自己好；把它们算进来等于给 CDN 边缘抖动判死刑。
    const gateFn = decoders.slice(
      decoders.indexOf("function countsAsLineFailure"),
      decoders.indexOf("const AUDIO_ONLY_CONFIRM_MS"),
    );
    expect(gateFn).toContain("if (status === 408 || status === 429)");
    expect(gateFn).toContain('return /^(frag|level|manifest)Load/');
  });
});
