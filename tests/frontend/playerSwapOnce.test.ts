/**
 * 播放页换源入口只出现一次。
 *
 * 2026-12-11 现场：播放页同屏出现两个「换源」图标——PlayerAbout 标题区一个、
 * EpisodePanel 选集区一个，功能完全相同（都 openSources），用户截图反馈
 * 「UI 重复」。这是播放页自身的冗余，与详情页无关。
 *
 * 契约：正常态（有剧集）只有 PlayerAbout 的换源；EpisodePanel 的换源只在
 * 「选集区异常」（目录失败 / 为空）时出现——那里它是唯一出路，不能丢。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, p), "utf8");

describe("player swap entry is not duplicated", () => {
  it("PlayerAbout always offers the swap entry", () => {
    const player = read("../../src/pages/PlayerPage.tsx");
    const about = player.slice(player.indexOf("<PlayerAbout"), player.indexOf("/>", player.indexOf("<PlayerAbout")));
    expect(about).toContain("onSwitchSource");
  });

  it("EpisodePanel only shows swap in error/empty, not in the normal grid", () => {
    const panel = read("../../src/components/player/EpisodePanel.tsx");
    // 换源渲染必须被 view 条件收窄，不能无条件显示（那就是同屏两个换源）。
    expect(panel).toContain('onSwitchSource && (view === "error" || view === "empty")');
  });
});
