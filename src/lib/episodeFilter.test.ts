import { describe, expect, it } from "vitest";
import { EPISODE_FILTER_AT, filterEpisodes } from "./episodeFilter";
import type { Episode } from "./format";

const ep = (name: string): Episode => ({ name, url: `https://example.test/${name}` });

/** 120 集长篇：用来验证「12」不会把 120 一起带出来。 */
const longSeries = Array.from({ length: 120 }, (_, i) => ep(`第${i + 1}集`));

describe("filterEpisodes", () => {
  it("没有关键词时原样返回，index 就是原下标", () => {
    const input = [ep("第1集"), ep("第2集")];
    expect(filterEpisodes(input, "  ", false)).toEqual([
      { episode: input[0], index: 0 },
      { episode: input[1], index: 1 },
    ]);
  });

  it("文字关键词按名称包含匹配（「第2季」「SP」这类集名）", () => {
    const input = [ep("第1集"), ep("第2季 01"), ep("SP")];
    expect(filterEpisodes(input, "第2季", false).map((item) => item.episode.name)).toEqual([
      "第2季 01",
    ]);
    expect(filterEpisodes(input, "sp", false).map((item) => item.index)).toEqual([2]);
  });

  it("纯数字按集号精确匹配，不会把第 120 集算作「12」", () => {
    const names = filterEpisodes(longSeries, "12", false).map((item) => item.episode.name);
    expect(names).toEqual(["第12集"]);
  });

  it("纯数字时不再看集名：名称里带 12 但集号不是 12 的不算命中", () => {
    const input = Array.from({ length: 12 }, (_, i) => ep(`第${i + 1}集`));
    // 集号 1 的集名里也带「12」，按名称包含会被误当成第 12 集。
    input[0] = ep("第12集 特别篇");
    expect(filterEpisodes(input, "12", false).map((item) => item.index)).toEqual([11]);
    expect(filterEpisodes(input, "1", false).map((item) => item.index)).toEqual([0]);
  });

  it("倒序只换展示顺序，index 仍指向原始剧集", () => {
    const input = [ep("第1集"), ep("第2集"), ep("第3集")];
    expect(filterEpisodes(input, "", true).map((item) => item.index)).toEqual([2, 1, 0]);
  });

  it("筛选之后再倒序，命中集合与顺序无关", () => {
    const forward = filterEpisodes(longSeries, "1", false);
    const backward = filterEpisodes(longSeries, "1", true);
    expect(backward.map((item) => item.index)).toEqual(forward.map((item) => item.index).reverse());
    expect(forward.length).toBe(1);
  });

  it("阈值：短剧不显示筛选行", () => {
    expect(EPISODE_FILTER_AT).toBe(24);
  });
});
