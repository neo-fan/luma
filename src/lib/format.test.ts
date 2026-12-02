import { describe, expect, it } from "vitest";
import {
  canFailover,
  formatAge,
  formatDuration,
  relativeTime,
  lineLabel,
  parseEpisodes,
  parsePlayLines,
  rankByTitle,
  plainText,
  splitFlag,
  titleMatchScore,
  toVodRef,
  usableHomeSites,
} from "./format";

describe("splitFlag", () => {
  it("splits on $$$ and drops empty segments", () => {
    expect(splitFlag("a$$$b$$$")).toEqual(["a", "b"]);
  });

  it("returns empty for nullish input", () => {
    expect(splitFlag(undefined)).toEqual([]);
    expect(splitFlag("")).toEqual([]);
  });
});

describe("parseEpisodes", () => {
  it("parses name$url pairs", () => {
    const episodes = parseEpisodes("第1集$http://a/1.m3u8#第2集$http://a/2.m3u8");
    expect(episodes).toHaveLength(2);
    expect(episodes[1]).toEqual({ name: "第2集", url: "http://a/2.m3u8" });
  });

  it("keeps bare urls and numbers them", () => {
    expect(parseEpisodes("http://a/only.m3u8")).toEqual([
      { name: "第 1 集", url: "http://a/only.m3u8" },
    ]);
  });

  it("drops entries without a url", () => {
    expect(parseEpisodes("第1集$#第2集$http://a/2.m3u8")).toHaveLength(1);
  });
});

describe("parsePlayLines", () => {
  it("aligns lines with their episode groups", () => {
    const lines = parsePlayLines("line1$$$line2", "a$http://a/1#b$http://a/2$$$c$http://a/3");
    expect(lines.map((line) => line.name)).toEqual(["line1", "line2"]);
    expect(lines[1].episodes[0].url).toBe("http://a/3");
  });

  it("skips lines without episodes and fills missing names", () => {
    const lines = parsePlayLines("only", "$$$x$http://a/1");
    expect(lines).toHaveLength(1);
    expect(lines[0].name).toBe("线路 2");
  });

  it("returns empty for missing input", () => {
    expect(parsePlayLines(null, null)).toEqual([]);
  });
});

describe("lineLabel", () => {
  it("strips the anti-scrape decoration some sources append", () => {
    // 「爱瓜TV[py]」三条线路的原始名字，原样渲染就是一串乱码。
    expect(lineLabel("书生玩剣ⁱ·*₁＇")).toBe("书生玩剣");
    expect(lineLabel("名妓读经ⁱ·*₁＇")).toBe("名妓读经");
  });

  it("leaves normal line names untouched", () => {
    for (const name of ["线路一", "m3u8", "zijianm3u8", "CO4K", "第 2 线路"]) {
      expect(lineLabel(name)).toBe(name);
    }
  });

  it("keeps the raw name when it is only decoration", () => {
    expect(lineLabel("ⁱ·*₁＇")).toBe("ⁱ·*₁＇");
  });

  it("handles empty input", () => {
    expect(lineLabel("")).toBe("");
    expect(lineLabel(undefined)).toBe("");
  });
});

describe("formatDuration", () => {
  it("formats under an hour as mm:ss", () => {
    expect(formatDuration(65_000)).toBe("01:05");
  });

  it("formats hours as h:mm:ss and guards invalid values", () => {
    expect(formatDuration(3_725_000)).toBe("1:02:05");
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(Number.NaN)).toBe("00:00");
  });
});

describe("toVodRef", () => {
  it("maps optional fields to undefined when blank", () => {
    const ref = toVodRef("stub", "Stub", {
      vod_id: "7",
      vod_name: "Movie",
      vod_pic: "",
      vod_play_from: "",
      vod_play_url: "",
    });
    expect(ref).toMatchObject({ siteKey: "stub", vodId: "7", name: "Movie" });
    expect(ref.pic).toBeUndefined();
  });
});

describe("canFailover", () => {
  it("allows sources that never declared the field", () => {
    expect(canFailover(undefined)).toBe(true);
    expect(canFailover({})).toBe(true);
  });

  it("blocks sources that opted out", () => {
    expect(canFailover({ changeable: false })).toBe(false);
  });

  it("allows sources that explicitly enabled it", () => {
    expect(canFailover({ changeable: true })).toBe(true);
  });
});

describe("usableHomeSites", () => {
  it("keeps enabled cms/python sites and preserves order", () => {
    const sites = [
      { key: "a", runtime: "cms", enabled: true },
      { key: "b", runtime: "python", enabled: true },
      { key: "c", runtime: "cms", enabled: true },
    ];
    expect(usableHomeSites(sites).map((s) => s.key)).toEqual(["a", "b", "c"]);
  });

  it("keeps quickjs sites; drops disabled / jvm / disabledReason sites", () => {
    const sites = [
      { key: "cms", runtime: "cms", enabled: true },
      { key: "off", runtime: "cms", enabled: false },
      { key: "jar", runtime: "jvm", enabled: true },
      { key: "js", runtime: "quickjs", enabled: true },
      { key: "stale", runtime: "jvm", enabled: true, disabledReason: "x" },
      { key: "rejected", runtime: "cms", enabled: true, disabledReason: "x" },
    ];
    expect(usableHomeSites(sites).map((s) => s.key)).toEqual(["cms", "js"]);
  });

  it("treats missing runtime/enabled as usable (old cache compatibility)", () => {
    expect(usableHomeSites([{ key: "legacy" }]).map((s) => s.key)).toEqual(["legacy"]);
  });
});

describe("titleMatchScore", () => {
  const word = "嫁金钗";

  it("ranks an exact title highest", () => {
    expect(titleMatchScore("嫁金钗", word)).toBe(3);
  });

  it("keeps titles containing the whole keyword (suffixes and near-matches)", () => {
    expect(titleMatchScore("嫁金钗田曦薇闫桉", word)).toBe(2);
    expect(titleMatchScore("替嫁金钗", word)).toBe(2);
  });

  it("separates partial-character hits from unrelated recommendations", () => {
    expect(titleMatchScore("金钗谍影", word)).toBe(1);
    expect(titleMatchScore("三嫁公主", word)).toBe(0);
    expect(titleMatchScore("石匠的耳朵", word)).toBe(0);
  });

  it("normalizes whitespace, punctuation and case", () => {
    expect(titleMatchScore("嫁 金钗", word)).toBe(3);
    expect(titleMatchScore("Avengers: Endgame", "avengers endgame")).toBe(3);
  });

  it("returns 0 for a missing title or an empty keyword", () => {
    expect(titleMatchScore(undefined, word)).toBe(0);
    expect(titleMatchScore("嫁金钗", "")).toBe(0);
  });
});

describe("rankByTitle", () => {
  it("moves exact matches to the front without dropping unrelated rows", () => {
    const rows = [
      { name: "三嫁公主" },
      { name: "嫁金钗", tag: "first-exact" },
      { name: "石匠的耳朵" },
      { name: "替嫁金钗" },
      { name: "嫁金钗", tag: "second-exact" },
      { name: "金钗谍影" },
    ];
    const ranked = rankByTitle(rows, "嫁金钗", (row) => row.name);
    expect(ranked.map((row) => row.name)).toEqual([
      "嫁金钗",
      "嫁金钗",
      "替嫁金钗",
      "金钗谍影",
      "三嫁公主",
      "石匠的耳朵",
    ]);
    // Same-score rows stay in the backend order, and the input is untouched.
    expect(ranked.slice(0, 2).map((row) => ("tag" in row ? row.tag : ""))).toEqual([
      "first-exact",
      "second-exact",
    ]);
    expect(rows[0].name).toBe("三嫁公主");
  });

  it("returns a copy in original order for an empty keyword", () => {
    const rows = [{ name: "b" }, { name: "a" }];
    const ranked = rankByTitle(rows, "  ", (row) => row.name);
    expect(ranked.map((row) => row.name)).toEqual(["b", "a"]);
    expect(ranked).not.toBe(rows);
  });
});

describe("plainText", () => {
  it("drops html tags and keeps paragraph breaks", () => {
    expect(plainText("<p>第一段</p><p>第二段<br/>换行</p>")).toBe("第一段\n第二段\n换行");
  });

  it("decodes the entities that show up in CMS content", () => {
    expect(plainText("A&nbsp;&amp;&nbsp;B &lt;剧&gt; &quot;x&quot;")).toBe('A & B <剧> "x"');
  });

  it("collapses the empty-paragraph noise real sources emit", () => {
    expect(plainText("<p>正文</p><p><br/></p><p></p>")).toBe("正文");
    expect(plainText("  \n\n 正文 \n\n\n\n 尾巴 ")).toBe("正文\n\n尾巴");
  });

  it("returns empty string for missing content", () => {
    expect(plainText(undefined)).toBe("");
    expect(plainText("   ")).toBe("");
  });
});

describe("sameTitle", () => {
  it("按片名判定同一部片（忽略空白与大小写）", async () => {
    const { sameTitle } = await import("./format");
    expect(sameTitle("今 天是太阳雨", "今天是太阳雨")).toBe(true);
    expect(sameTitle("Fallen Angels", "fallenangels")).toBe(true);
    expect(sameTitle("今天是太阳雨", "后会无期")).toBe(false);
    expect(sameTitle("", "")).toBe(false);
    expect(sameTitle(undefined, "今天是太阳雨")).toBe(false);
  });
});

describe("sameEpisodeName", () => {
  it("同一集的不同写法视为同一集", async () => {
    const { sameEpisodeName } = await import("./format");
    expect(sameEpisodeName("第04集", "第4集")).toBe(true);
    expect(sameEpisodeName("EP01", "ep1")).toBe(true);
    expect(sameEpisodeName("第 4 集", "第4集")).toBe(true);
    expect(sameEpisodeName("第４集", "第4集")).toBe(true);
    expect(sameEpisodeName("04", "4")).toBe(true);
  });

  it("不同集 / 空集名不认同一集", async () => {
    const { sameEpisodeName } = await import("./format");
    expect(sameEpisodeName("第4集", "第5集")).toBe(false);
    expect(sameEpisodeName("", "")).toBe(false);
    expect(sameEpisodeName(undefined, "第4集")).toBe(false);
  });
});

describe("relativeTime / formatAge", () => {
  const now = new Date("2026-12-02T22:00:00+08:00").getTime();

  it("relativeTime 收绝对时间戳，算 now - ms", () => {
    expect(relativeTime(now - 30_000, now)).toBe("刚刚");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 分钟前");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 小时前");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2 天前");
  });

  it("formatAge 收时长，直接格式化,不再减一次 now", () => {
    expect(formatAge(30_000)).toBe("刚刚");
    expect(formatAge(5 * 60_000)).toBe("5 分钟前");
    expect(formatAge(3 * 3_600_000)).toBe("3 小时前");
    expect(formatAge(2 * 86_400_000)).toBe("2 天前");
  });

  it("回归：时长误传给 relativeTime 会得到荒谬天数，formatAge 不会", () => {
    const age = 5 * 60_000;
    const expectedWrongDays = Math.floor((now - age) / 86_400_000);
    expect(relativeTime(age, now)).toBe(`${expectedWrongDays} 天前`);
    expect(formatAge(age)).toBe("5 分钟前");
  });

  it("空值都返回空串", () => {
    expect(formatAge(0)).toBe("");
    expect(formatAge(undefined)).toBe("");
    expect(relativeTime(0, now)).toBe("");
  });

  it("relativeTime 的 absoluteAfterDays 仍按绝对日期显示", () => {
    expect(relativeTime(now - 2 * 86_400_000, now, { absoluteAfterDays: 1 })).toBe(
      "2026-11-30",
    );
  });
});
