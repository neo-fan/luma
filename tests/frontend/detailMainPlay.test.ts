/**
 * 详情页主播放按钮的落点。
 *
 * 它一度只认历史记录（`quickPlay`），于是「手动选线路」这条交互是假的：
 * 用户在下面点了「速博」，按钮仍然按历史里的「金鹰」播；从来没看过时更绝，
 * 点什么线路都回到第一条线的第 1 集。按钮文案写着「继续播放 / 播放第 1 集」，
 * 用户没有任何线索能知道选择被绕过了。
 *
 * 这里钉住的是**按钮必须跟着当前选中线路走**，只在「还停在历史那条线上」
 * 时才保留续播语义。表现层没有 dom 环境，用源码契约钉住这三点。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { blockAfter } from "./readSource";

const read = (path: string) => readFileSync(resolve(__dirname, "../../", path), "utf8");
const page = read("src/pages/DetailPage.tsx");

describe("详情页主播放按钮", () => {
  it("derives the target from the selected line, not straight from resume", () => {
    const block = blockAfter(page, "const mainPlay = useMemo(", "const mainIsResume");
    // 「是否还在历史那条线」只按线路名判断，不另起一份状态：
    // 用户的点击已经落在 lineIndex 上，再加标记只会多一处要同步的地方。
    expect(block).toContain("const onResumeLine = !resume?.playFrom || line?.name === resume.playFrom;");
    // 手选别的线路 → 落在那条线的对应集（同序号，集数不足夹到末集）。
    expect(block).toContain("Math.min(quickPlay.index, line.episodes.length - 1)");
    expect(block).toContain("return { line, episode: line.episodes[index], index };");
  });

  it("binds the primary button to mainPlay", () => {
    // 曾经是 quickPlay && playEpisode(quickPlay.line, quickPlay.episode)：
    // 选了线路也照旧播历史那条，等于把用户的选择吞掉。
    expect(page).toContain("mainPlay && playEpisode(mainPlay.line, mainPlay.episode)");
    expect(page).toContain("disabled={!mainPlay || bootPlaying}");
    expect(page).not.toContain("quickPlay && playEpisode(quickPlay.line, quickPlay.episode)");
  });

  it("says which episode it will play when the line is not the resumed one", () => {
    // 文案必须跟着落点变：手选线路后写「继续播放」会让人以为续的是上次那集。
    expect(page).toContain('mainIsResume ? "继续播放" : `播放第 ${mainPlay.index + 1} 集`');
    // 「上次看到」的悬停说明只在真的续播时给，否则标题会指向另一条线的那一集。
    expect(page).toContain("mainIsResume && mainPlay");
  });

  it("prefetches the target the button will actually play", () => {
    const block = blockAfter(page, "const prefetchedRef = useRef(", "点播放时先等播放器内核就位");
    expect(block).toContain("const episode = mainPlay.episode;");
    expect(block).toContain("prefetchEpisodePlay(siteKey, mainPlay.line.name, episode.url)");
  });
});
