import { describe, expect, it } from "vitest";
import { samePlaybackEpisode } from "./historyResume";

describe("samePlaybackEpisode", () => {
  it("matches by recorded play url or episode name", () => {
    expect(
      samePlaybackEpisode(
        { playUrl: "u1", episodeName: "第1集" },
        { playUrl: "u1", episodeName: "第2集", singleEpisode: false },
      ),
    ).toBe(true);
    expect(
      samePlaybackEpisode(
        { playUrl: "old", episodeName: "第1集" },
        { playUrl: "new", episodeName: "第1集", singleEpisode: false },
      ),
    ).toBe(true);
  });

  it("resumes a single-episode movie across sources with different labels", () => {
    expect(
      samePlaybackEpisode(
        { playUrl: "old", episodeName: "HD国语", episodeNumber: null },
        {
          playUrl: "new",
          episodeName: "正片",
          episodeNumber: undefined,
          singleEpisode: true,
        },
      ),
    ).toBe(true);
  });

  it("does not merge different episodes of a series", () => {
    expect(
      samePlaybackEpisode(
        { playUrl: "old", episodeName: "第1集", episodeNumber: 1 },
        {
          playUrl: "new",
          episodeName: "第2集",
          episodeNumber: 2,
          singleEpisode: false,
        },
      ),
    ).toBe(false);
    // 没有集号但线路不止一集时也不能按剧名合并，避免「上集 / 下集」互吞。
    expect(
      samePlaybackEpisode(
        { playUrl: "old", episodeName: "上集" },
        { playUrl: "new", episodeName: "下集", singleEpisode: false },
      ),
    ).toBe(false);
  });

  it("never matches a missing history record", () => {
    expect(
      samePlaybackEpisode(null, {
        playUrl: "new",
        episodeName: "正片",
        singleEpisode: true,
      }),
    ).toBe(false);
  });
});
