/**
 * 卡顿提示的契约：阈值、速率文案、用户暂停 / 判死时撤提示、长卡顿只记一次日志。
 * 假元素 + 注入定时器与时钟，不依赖 jsdom。
 */
import { describe, expect, it } from "vitest";
import { createStallHint, formatStallText } from "./playerStallHint";
import type { StallHintVideo } from "./playerStallHint";

interface HarnessOptions {
  showAfterMs?: number;
  logAfterMs?: number;
  /** 下载速率（字节/秒）；不给 = 还没采到。 */
  rate?: number | null;
  /** 当前播放位置的缓冲余量（秒）；给 0 表示已播到缓存末端。 */
  bufferedAheadSec?: number;
  enabled?: boolean;
  current?: boolean;
}

function harness(options: HarnessOptions) {
  const element = { textContent: "", style: { opacity: "0" } };
  const listeners = new Map<string, Array<() => void>>();
  const logs: Array<{ stage: string; context: Record<string, unknown> }> = [];
  let clock = 1_000;
  let pending: (() => void) | null = null;
  let cleared = false;

  const video = {
    paused: false,
    ended: false,
    readyState: 4,
    addEventListener: (type: string, cb: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), cb]);
    },
    removeEventListener: (type: string, cb: () => void) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((item) => item !== cb),
      );
    },
  };

  const hint = createStallHint({
    element,
    video: video as unknown as StallHintVideo,
    rateBps: () => options.rate ?? null,
    bufferedAhead: () => options.bufferedAheadSec ?? 0,
    showAfterMs: options.showAfterMs,
    logAfterMs: options.logAfterMs,
    isEnabled: () => options.enabled ?? true,
    isCurrent: () => options.current ?? true,
    log: (stage, context) => logs.push({ stage, context }),
    now: () => clock,
    setInterval: (cb) => {
      pending = cb;
      return 7;
    },
    clearInterval: () => {
      cleared = true;
    },
  });
  const stop = hint.start();

  const fire = (type: string) => {
    for (const cb of listeners.get(type) ?? []) {
      cb();
    }
  };
  /** 推进时钟并跑一拍（与真实 500ms 轮询等价）。 */
  const advance = (ms: number) => {
    clock += ms;
    pending?.();
  };
  return {
    element,
    video,
    logs,
    hint,
    stop,
    fire,
    advance,
    cleared: () => cleared,
    listenerCount: (type: string) => (listeners.get(type) ?? []).length,
  };
}

describe("stall hint", () => {
  it("文案：秒数封顶 + 速率可缺省", () => {
    expect(formatStallText(1_400, 53_248)).toBe("已等待 1s · ↓ 52 KB/s");
    // 还没采到读数：只报时长，不留一个空的「↓」
    expect(formatStallText(9_000, null)).toBe("已等待 9s");
    // 0 秒不该写成「已等待 0s」——提示出现即已经等了一会
    expect(formatStallText(300, null)).toBe("已等待 1s");
    // 一路翻到 906s 是 1.1.x 的真实投诉，封顶在 60s+
    expect(formatStallText(906_000, null)).toBe("已等待 60s+");
  });

  it("文案：几乎无数据时报结论，长了才补「建议换线」", () => {
    // 死链上反代会搬回几百字节错误页：写 `↓ 87 B/s` 像是还在慢慢下。
    expect(formatStallText(3_000, 87)).toBe("已等待 3s · 源几乎无数据");
    // 0 B/s 同样是证据，不是「没有读数」
    expect(formatStallText(3_000, 0)).toBe("已等待 3s · 源几乎无数据");
    expect(formatStallText(13_000, 15_360, { suggestSwitch: true })).toBe(
      "已等待 13s · ↓ 15 KB/s · 建议换线",
    );
    expect(formatStallText(13_000, null, { suggestSwitch: true })).toBe(
      "已等待 13s · 建议换线",
    );
  });

  it("阈值前不显示，越过阈值显示「已等待 · 速率」，playing 后撤掉", () => {
    const h = harness({ rate: 53_248, showAfterMs: 1_200 });
    h.fire("waiting");
    h.advance(600);
    expect(h.element.style.opacity).toBe("0");
    h.advance(1_000);
    expect(h.element.textContent).toBe("已等待 1s · ↓ 52 KB/s");
    expect(h.element.style.opacity).toBe("1");
    expect(h.hint.visible).toBe(true);
    h.fire("playing");
    expect(h.element.style.opacity).toBe("0");
    expect(h.hint.visible).toBe(false);
  });

  it("没有速率读数时只报等待时长（不写一条空的 ↓）", () => {
    const h = harness({ rate: null, showAfterMs: 500 });
    h.fire("waiting");
    h.advance(2_000);
    expect(h.element.textContent).toBe("已等待 2s");
  });

  it("首帧前（isEnabled=false）不显示——那段交给 onSlowNotice", () => {
    const h = harness({ enabled: false, rate: 10_240 });
    h.fire("waiting");
    h.advance(10_000);
    expect(h.element.style.opacity).toBe("0");
    expect(h.element.textContent).toBe("");
  });

  it("用户暂停：撤提示，且不把「暂停」记成一次卡顿恢复", () => {
    const h = harness({ showAfterMs: 500, logAfterMs: 1_000 });
    h.fire("waiting");
    h.advance(8_000);
    expect(h.hint.visible).toBe(true);
    h.video.paused = true;
    h.advance(500);
    expect(h.element.style.opacity).toBe("0");
    expect(h.logs.map((item) => item.stage)).toEqual(["stall buffering"]);
  });

  it("长卡顿只记一条 buffering，恢复时补一条带时长的 recovered", () => {
    const h = harness({ rate: 3_072, showAfterMs: 500, logAfterMs: 3_000 });
    h.fire("waiting");
    h.advance(3_500);
    h.advance(3_500);
    h.advance(3_500);
    expect(h.logs.filter((item) => item.stage === "stall buffering")).toHaveLength(1);
    h.fire("playing");
    const recovered = h.logs.filter((item) => item.stage === "stall recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0].context.waitedMs).toBe(10_500);
    expect(recovered[0].context.rateBps).toBe(3_072);
  });

  it("短卡顿不写 recovered（抖动不该刷满日志）", () => {
    const h = harness({ showAfterMs: 300, logAfterMs: 6_000 });
    h.fire("waiting");
    h.advance(1_000);
    h.fire("playing");
    expect(h.logs).toHaveLength(0);
  });

  it("stalled 与 waiting 同义：重复事件不重开一轮计时", () => {
    const h = harness({ showAfterMs: 500 });
    h.fire("waiting");
    h.advance(800);
    h.fire("stalled");
    h.advance(200);
    // 秒数从最初那次卡顿算起，不因为第二个事件归零
    expect(h.element.textContent).toBe("已等待 1s");
  });

  it("卡满 12s 还没画：在提示后面补一句「建议换线」", () => {
    const h = harness({ rate: 15_360, showAfterMs: 500 });
    h.fire("waiting");
    h.advance(3_000);
    expect(h.element.textContent).toBe("已等待 3s · ↓ 15 KB/s");
    h.advance(10_000);
    expect(h.element.textContent).toBe("已等待 13s · ↓ 15 KB/s · 建议换线");
  });

  it("速率低到「几乎无数据」时，文案不再出现 ↓ 读数", () => {
    const h = harness({ rate: 87, showAfterMs: 500 });
    h.fire("waiting");
    h.advance(3_000);
    expect(h.element.textContent).toBe("已等待 3s · 源几乎无数据");
    expect(h.element.textContent).not.toContain("↓");
  });

  it("缓存还有可播内容时不报源死，也不催换线", () => {
    expect(
      formatStallText(13_000, 87, {
        bufferedAheadSec: 12,
        suggestSwitch: true,
      }),
    ).toBe("已等待 13s · 已缓存 12s · 上游无新增");

    const h = harness({ rate: 87, bufferedAheadSec: 12, showAfterMs: 500 });
    h.fire("waiting");
    h.advance(13_000);
    expect(h.element.textContent).toBe("已等待 13s · 已缓存 12s · 上游无新增");
    expect(h.element.textContent).not.toContain("建议换线");
  });

  it("stop 幂等、撤监听并停定时器", () => {
    const h = harness({});
    h.stop();
    h.stop();
    expect(h.cleared()).toBe(true);
    expect(h.listenerCount("waiting")).toBe(0);
    expect(h.listenerCount("playing")).toBe(0);
  });
});
