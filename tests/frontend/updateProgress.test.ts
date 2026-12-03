/**
 * 更新下载进度：换通道时的「归零」必须被识别出来，同一通道内不许倒退。
 *
 * 现实里的形状（2.3.2 实测）：第一条加速通道下到 20.9MB（87%）断流，换通道后
 * 从 0 重下，界面上的数字从 87% 掉回 1% 再往上爬——用户读到的就是「进度条
 * 乱跳」。这些用例钉住合并规则：同通道单调、跨通道允许重置但要打标记。
 */
import { describe, expect, it } from "vitest";
import {
  channelLabel,
  mergeProgress,
  percentOf,
  type ProgressView,
} from "../../src/lib/updateProgress";
import type { UpdateProgress } from "../../src/types/luma";

const total = 24_000_000;

function event(partial: Partial<UpdateProgress> = {}): UpdateProgress {
  return {
    downloaded: 0,
    total,
    attempt: 1,
    attempts: 4,
    source: "https://ghfast.top/",
    resumed: false,
    ...partial,
  };
}

describe("mergeProgress", () => {
  it("keeps the first event as is", () => {
    const view = mergeProgress(null, event({ downloaded: 12_000_000 }));
    expect(view.progress.downloaded).toBe(12_000_000);
    expect(view.rewound).toBe(false);
  });

  it("never walks backwards inside the same channel", () => {
    let view: ProgressView = mergeProgress(null, event({ downloaded: 20_900_000 }));
    // 乱序 / 重复投递：同一个 attempt 里拿到更小值，不能把条子拽回去
    view = mergeProgress(view, event({ downloaded: 19_000_000 }));
    expect(view.progress.downloaded).toBe(20_900_000);
    expect(view.rewound).toBe(false);
    // 时间戳等字段仍取最新一条
    expect(view.progress.attempt).toBe(1);
  });

  it("resumes across channels without rewinding", () => {
    let view = mergeProgress(null, event({ downloaded: 20_900_000 }));
    view = mergeProgress(
      view,
      event({
        attempt: 2,
        source: "https://gh-proxy.com/",
        downloaded: 20_900_000,
        resumed: true,
      }),
    );
    expect(view.rewound).toBe(false);
    expect(view.progress.attempt).toBe(2);
    expect(view.progress.resumed).toBe(true);
    expect(percentOf(view.progress)).toBe(87);
  });

  it("flags a real restart when the channel ignores Range", () => {
    let view = mergeProgress(null, event({ downloaded: 20_900_000 }));
    view = mergeProgress(
      view,
      event({ attempt: 2, source: "", downloaded: 0, resumed: false }),
    );
    expect(view.rewound).toBe(true);
    expect(view.progress.downloaded).toBe(0);
    expect(percentOf(view.progress)).toBe(0);
  });

  it("treats a new attempt at a higher offset as normal progress", () => {
    let view = mergeProgress(null, event({ downloaded: 1_000_000 }));
    view = mergeProgress(
      view,
      event({ attempt: 2, downloaded: 8_000_000, resumed: true }),
    );
    expect(view.rewound).toBe(false);
    expect(view.progress.downloaded).toBe(8_000_000);
  });
});

describe("percentOf", () => {
  it("is 0 before the first event and never exceeds 100", () => {
    expect(percentOf(null)).toBe(0);
    expect(percentOf(event({ downloaded: 24_000_000 }))).toBe(100);
    expect(percentOf(event({ downloaded: 30_000_000 }))).toBe(100);
  });

  it("stays 0 when the manifest carries no size", () => {
    expect(percentOf(event({ downloaded: 5_000_000, total: 0 }))).toBe(0);
  });
});

describe("channelLabel", () => {
  it("names the direct connection instead of showing an empty string", () => {
    expect(channelLabel("")).toBe("直连 GitHub");
    expect(channelLabel("https://ghfast.top/")).toBe("加速 https://ghfast.top/");
  });
});
