/**
 * 竞态与即时反馈的结构性契约。
 *
 * 用户反复提的两条要求：① 操作在点击那一帧就要有 loading 反馈；② 异步结果
 * 迟到时不能覆盖新意图。这两件事的根因是同一处——过去每个流程各自拿一份
 * state/ref，写的时候漏一处、读的时候靠优先级链缝。这里钉住收口后的不变量：
 *
 * - 落地动作按身份归属，旧结果不能清掉新意图；
 * - 每个在途 attempt 都能被结算（dispose 不只是拆资源）；
 * - 错误只在「本轮没有在途」时显示；loading 在事件处理器里同步产生；
 * - 卸载会作废 token / 队列 / 导航。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  displayTarget,
  playbackReducer,
  type PlaybackState,
  type PlaybackTarget,
} from "../../src/hooks/playback/playbackTarget";

const read = (path: string) => readFileSync(resolve(__dirname, "../../", path), "utf8");

const target = (siteKey: string, line: number, ep: number): PlaybackTarget => ({
  siteKey,
  siteName: "源",
  vodId: "v",
  vodName: "片",
  lines: [],
  lineIndex: line,
  episodeIndex: ep,
});

describe("播放目标：落地按身份归属", () => {
  it("旧切换迟到落地时保留用户的新意图", () => {
    const old = target("s", 0, 0);
    const fresh = target("s", 1, 3);
    const state: PlaybackState = { committed: old, intent: fresh };
    const next = playbackReducer(state, { type: "commit", target: old });
    expect(next.committed).toBe(old);
    // 上一版无条件 intent: null → UI 闪回旧集，直到新切换自己落地。
    expect(next.intent).toBe(fresh);
    expect(displayTarget(next)).toBe(fresh);
  });

  it("只有本次意图真正落地才清掉 intent", () => {
    const committed = target("s", 0, 0);
    const fresh = target("s", 1, 3);
    const state: PlaybackState = { committed, intent: fresh };
    const next = playbackReducer(state, { type: "commit", target: fresh });
    expect(next.intent).toBeNull();
    expect(displayTarget(next)).toBe(fresh);
  });

  it("跨源时同号同集不算同一个目标", () => {
    const old = target("s1", 1, 3);
    const fresh = target("s2", 1, 3);
    const next = playbackReducer({ committed: old, intent: fresh }, { type: "commit", target: old });
    expect(next.intent).toBe(fresh);
  });
});

describe("切换生命周期：在途必须能结算", () => {
  const engine = read("src/hooks/usePlayerEngine.ts");
  const controller = read("src/hooks/playback/usePlaybackController.ts");

  it("dispose 先结算等待者再拆资源，不让 await 永久悬挂", () => {
    expect(engine).toContain("const switchSettlers = new Set<() => void>();");
    expect(engine).toContain("const trackSwitchSettler = (settle: () => void): void => {");
    const dispose = engine.slice(
      engine.indexOf("const disposeSwitchCycle = (): void => {"),
      engine.indexOf("// 首帧标志真源"),
    );
    // 先结算、后回收：顺序反了就还是那套只清 timer 的死锁实现。
    expect(dispose.indexOf("switchSettlers")).toBeLessThan(dispose.indexOf("switchDisposers)"));
    // 两段 await（attach 与等出画）都要登记结算器。
    expect(engine).toContain("trackSwitchSettler(resolve);");
    expect(engine).toContain("trackSwitchSettler(() => finish(false));");
  });

  it("代次在 USER_SWITCH 之后立即捕获，不在 await 之后事后取", () => {
    const atSend = engine.indexOf('type: "USER_SWITCH"');
    const atCapture = engine.indexOf("const cycleGen = sessionGen();");
    expect(atCapture).toBeGreaterThan(atSend);
    // 捕获点之后很长一段才到 await（中间是偏好重放与抓帧），窗口要给足。
    expect(engine.slice(atCapture, atCapture + 8000)).toContain("if (sessionGen() !== cycleGen)");
  });

  it("旧解码器的 fatal 不能判死已经进入 switching 的新会话", () => {
    expect(engine).toContain('if (actor.getSnapshot().matches("switching"))');
  });

  it("落地前二次校验代次，卸载后不写态 / 不导航", () => {
    const apply = controller.slice(
      controller.indexOf("const applySwitch = useCallback("),
      controller.indexOf("/** 点选集："),
    );
    expect(apply.match(/isCurrent\(gen\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(apply).toContain("aliveRef.current");
    expect(controller).toContain("switchToken.current.abortCurrent();");
    expect(controller).toContain("switchQueueRef.current?.cancelPending();");
  });
});

describe("即时反馈：loading 在点击帧产生，错误按代次归属", () => {
  const stage = read("src/components/player/PlayerStage.tsx");
  const playerPage = read("src/pages/PlayerPage.tsx");
  const livePage = read("src/pages/LivePage.tsx");
  const resolution = read("src/hooks/usePlayResolution.ts");
  const detail = read("src/pages/DetailPage.tsx");

  it("本轮在途压住上一轮的错误卡", () => {
    expect(stage).toContain("const errorVisible = Boolean(playbackError) && !switching;");
    expect(stage).toContain("} else if (switching) {");
    // 切换提示也不能被旧结论压掉。
    expect(playerPage).toContain("const text = switchTip || (playbackError ? \"\" : slowNotice);");
  });

  it("刷新与换台在事件处理器里同步进入 loading", () => {
    const reload = resolution.slice(
      resolution.indexOf("const reload = useCallback("),
      resolution.indexOf("/**\n   * 直播换台"),
    );
    expect(reload).toContain("setReloading(true);");
    const begin = resolution.slice(
      resolution.indexOf("const beginSwitch = useCallback("),
      resolution.indexOf("useEffect(() => {", resolution.indexOf("const beginSwitch")),
    );
    expect(begin).toContain("setSwitching(true);");
    expect(livePage).toContain("beginSwitch();");
    expect(livePage).toContain("engineRef.current?.setLoading(true);");
    // 保留实例的换台没有自绘卡片：提示必须在点击帧同步写进原生 notice。
    expect(livePage).toContain('engineRef.current?.notice(`正在切换到「${name}」…`)');
    // 解析链是 tip 的第二写者，不能覆盖动作提示。
    expect(resolution).toContain("setSwitchTip((prev) => prev || `解析来自「${target.parser}」`)");
    expect(livePage).toContain("resolving || reloading || streamSwitching");
  });

  it("解析错误按地址归属，两个页面都消费 errorPlayUrl", () => {
    for (const page of [playerPage, livePage]) {
      expect(page).toContain("errorPlayUrl,");
      expect(page).toContain("errorPlayUrl && errorPlayUrl !== playUrl ? \"\" : rawResolveError");
    }
  });

  it("直播显示态按尝试归属，换台只切一次而不是清理七份 state", () => {
    const hook = read("src/hooks/useLiveDisplay.ts");
    expect(hook).toContain("const keyRef = useRef(\"\");");
    expect(hook).toContain("if (key !== undefined && key !== keyRef.current)");
    expect(hook).toContain("setError(\"\");\n    setSlow(\"\");\n    setTip(nextTip);");
    // 页面里不再有逐项清理：一次 begin 换掉整份显示态。
    expect(livePage).toContain("display.begin(`${sourceKey}|${name}|${idx}`");
    expect(livePage).not.toContain("setVideoStage");
    expect(livePage).not.toContain("setRecovering");
    expect(livePage).not.toContain("switchOrFailoverRef");
    expect(livePage).not.toContain("verdictTimer");
  });

  it("详情页的「正在打开播放器」有完整复位与失败出口", () => {
    expect(detail).toContain("const resetBoot = useCallback(");
    expect(detail).toContain("bootAliveRef.current = false;");
    expect(detail).toContain("notify.error(\"打开播放器失败，请重试\")");
    expect(detail).toContain("}, 8000);");
    // 首帧就该是骨架：loading 初值由「这次本来就要取数」派生。
    expect(detail).toContain("useState(bootstrap.needFetch)");
  });
});
