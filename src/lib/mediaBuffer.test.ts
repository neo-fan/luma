import { describe, expect, it } from "vitest";
import { bufferedAheadSeconds } from "./mediaBuffer";

function ranges(parts: Array<[number, number]>) {
  return {
    length: parts.length,
    start: (index: number) => parts[index][0],
    end: (index: number) => parts[index][1],
  };
}

describe("bufferedAheadSeconds", () => {
  it("返回当前播放头所在缓冲段的剩余秒数", () => {
    const video = { currentTime: 8, buffered: ranges([[0, 30]]) };
    expect(bufferedAheadSeconds(video)).toBe(22);
  });

  it("播放头落在空洞时返回 0，不把前方另一段算成可播", () => {
    const video = { currentTime: 8, buffered: ranges([[0, 5], [12, 40]]) };
    expect(bufferedAheadSeconds(video)).toBe(0);
  });

  it("没有缓冲时返回 0", () => {
    const video = { currentTime: 0, buffered: ranges([]) };
    expect(bufferedAheadSeconds(video)).toBe(0);
  });
});
