/**
 * 播放链路的定时器审计：能用显式事件表达的一律不用墙钟（工程铁律 13）。
 *
 * 这一层按源码文本钉住两类事实：
 * 1. 三处「用时间猜模块顺序」的写法已改成显式事件/前置条件驱动；
 * 2. 真正等外部信号的兜底（退避重连、看门狗、封顶超时）没被一刀切误删。
 *
 * 判据：问「如果这个事件永远不来，系统该挂死还是该超时？」——挂死不可接受
 * 的用超时，本来就不该等的用事件。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (p: string) => readFileSync(resolve(here, "../..", p), "utf8");
const page = src("src/pages/PlayerPage.tsx");
const engine = src("src/hooks/usePlayerEngine.ts");
const decoders = src("src/hooks/playerDecoders.ts");

describe("timer-driven flows are replaced by explicit events", () => {
  it("prefetches sources on first frame, not a 5s wall-clock guess", () => {
    const fn = page.slice(
      page.indexOf("const sourcesPrefetchedRef"),
      page.indexOf("const ledgerInited"),
    );
    expect(fn).toContain('video.addEventListener("playing", onFirstFrame)');
    expect(fn).toContain("void prefetchSources(vodName, sites)");
    expect(fn).not.toMatch(/setTimeout|5000/);
  });

  it("pre-resolves the next episode on playhead progress, not a 5s timer", () => {
    const fn = page.slice(
      page.indexOf("const preResolveRef"),
      page.indexOf("useEffect(() => {\n    // 已经有结论"),
    );
    expect(fn).toContain('video.addEventListener("timeupdate", onTimeUpdate)');
    expect(fn).toContain("video.currentTime < PRE_RESOLVE_AT_SEC");
    expect(fn).toContain("state.done = true;");
    // timer / pause-cancel 组合必须消失：那是墙钟驱动的旧形状。
    expect(fn).not.toMatch(/setTimeout|clearTimeout|addEventListener\("pause"/);
  });

  it("replays rate/volume after switchUrl resolves, without a 1250ms timer", () => {
    const switchBlock = engine.slice(
      engine.indexOf("switchRef.current = async"),
      engine.indexOf("noticeRef.current = null;"),
    );
    // 只查代码写法，不查注释里的历史说明（注释会提到被删掉的 1250ms）。
    expect(switchBlock).not.toMatch(/const swReplay|setTimeout\([^)]*1250/);
    // await switchUrl 是「新地址 loadedmetadata 已到」的显式事件，重放紧随其后。
    expect(switchBlock).toContain("art.switchUrl(url),");
    const replay = switchBlock.indexOf("video.playbackRate = swRate;");
    const attach = switchBlock.indexOf("await Promise.race([");
    expect(replay).toBeGreaterThan(attach);
  });
});

describe("legitimate external-signal timers are kept", () => {
  it("keeps in-place reconnect backoff (waits for network recovery)", () => {
    expect(decoders).toContain("const RETRY_DELAYS_MS = [800, 1_600, 3_200, 6_400] as const;");
  });

  it("keeps media observation windows (audio-only / FLV EOF)", () => {
    expect(decoders).toContain("audioOnlyTimer = window.setTimeout(");
    expect(decoders).toContain("const observe = window.setTimeout(");
  });

  it("keeps attach/paint cap timeouts (playing-never-comes fallback)", () => {
    expect(engine).toContain("SWITCH_URL_ATTACH_CAP_MS");
    expect(engine).toContain("SWITCH_SOURCE_CAP_MS");
  });

  it("keeps slow-notice and notice-refresh timers (UI feedback loops)", () => {
    expect(engine).toContain("const hintTimer = window.setInterval(");
    expect(page).toContain('window.setInterval(() => engine.notice(text), 1500)');
  });
});
