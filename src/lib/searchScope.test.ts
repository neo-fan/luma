import { describe, expect, it } from "vitest";
import { scopeBySite } from "./searchScope";

const ALL = "all";
const hits = [
  { siteKey: "a", siteName: "A", name: "1" },
  { siteKey: "b", siteName: "B", name: "2" },
  { siteKey: "a", siteName: "A", name: "3" },
];

describe("scopeBySite", () => {
  it("「全部站点」原样返回，不做拷贝", () => {
    // 同一个数组引用：切换下拉不该触发整列重渲染，也不该丢流式追加的引用。
    expect(scopeBySite(hits, ALL, ALL)).toBe(hits);
  });

  it("选中某站只留该站条目，并保持原有顺序", () => {
    expect(scopeBySite(hits, "a", ALL).map((h) => h.name)).toEqual(["1", "3"]);
  });

  it("该站没有结果时返回空数组，而不是回落到全量", () => {
    // 回落会让「选了 B 却看到 A 的卡片」重新出现——正是这条要防的。
    expect(scopeBySite(hits, "missing", ALL)).toEqual([]);
  });

  it("空列表不会被当成「全部站点」", () => {
    expect(scopeBySite([], "a", ALL)).toEqual([]);
    expect(scopeBySite([], ALL, ALL)).toEqual([]);
  });
});
