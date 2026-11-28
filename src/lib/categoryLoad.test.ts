import { describe, expect, it, vi } from "vitest";
import { loadCategoryPage } from "./categoryLoad";
import type { ResultPage } from "../types/luma";

const pageWith = (count: number): ResultPage => ({
  list: Array.from({ length: count }, (_, i) => ({ vod_id: String(i), vod_name: `片 ${i}` })) as ResultPage["list"],
  filters: {},
  pagecount: 3,
  page: 1,
  limit: 20,
  total: count,
});

describe("loadCategoryPage", () => {
  it("returns a non-empty page without retrying", async () => {
    const load = vi.fn(async () => pageWith(20));
    const result = await loadCategoryPage(load);
    expect(result.list).toHaveLength(20);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("retries once when the first page is empty", async () => {
    const load = vi.fn().mockResolvedValueOnce(pageWith(0)).mockResolvedValueOnce(pageWith(20));
    const onRetry = vi.fn();
    const result = await loadCategoryPage(load, false, onRetry);
    expect(result.list).toHaveLength(20);
    expect(load.mock.calls).toEqual([[false], [true]]);
    expect(onRetry).toHaveBeenCalledWith("empty", 1);
  });

  it("gives up after two empty pages and reports both attempts", async () => {
    const load = vi.fn(async () => pageWith(0));
    const onRetry = vi.fn();
    const result = await loadCategoryPage(load, false, onRetry);
    expect(result.list).toHaveLength(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(onRetry.mock.calls).toEqual([["empty", 1], ["empty", 2]]);
  });

  it("retries a thrown IPC error once before surfacing it", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(pageWith(20));
    const onRetry = vi.fn();
    const result = await loadCategoryPage(load, false, onRetry);
    expect(result.list).toHaveLength(20);
    expect(load.mock.calls).toEqual([[false], [true]]);
    expect(onRetry).toHaveBeenCalledWith("error", 1);
  });

  it("rethrows when the retry also fails", async () => {
    const load = vi.fn().mockRejectedValue(new Error("timeout"));
    const onRetry = vi.fn();
    await expect(loadCategoryPage(load, false, onRetry)).rejects.toThrow("timeout");
    expect(onRetry.mock.calls).toEqual([["error", 1], ["error", 2]]);
  });

  it("honors the caller's force flag on the first attempt", async () => {
    const load = vi.fn(async () => pageWith(20));
    await loadCategoryPage(load, true);
    expect(load.mock.calls).toEqual([[true]]);
  });
});
