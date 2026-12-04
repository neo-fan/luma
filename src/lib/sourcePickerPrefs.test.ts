/**
 * 换源弹窗勾选偏好：关掉「只看片名匹配」后，重开弹窗（乃至重启应用）
 * 都不该被悄悄勾回去。
 *
 * 偏好读写本身用内存 Storage 做真单测；再用源码契约钉住 SourcePicker
 * 确实从偏好初始化、并在 onChange 时写回——防止日后改回 useState(true)。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { requireAnchor } from "../../tests/frontend/readSource";
import { SOURCE_PICKER_ONLY_MATCH_KEY } from "./storageKeys";
import { DEFAULT_ONLY_MATCH, readOnlyMatch, writeOnlyMatch } from "./sourcePickerPrefs";

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => void data.delete(key),
    setItem: (key: string, value: string) => void data.set(key, value),
  } as Storage;
}

describe("source picker only-match preference", () => {
  it("默认只看片名匹配，只有明确写过 false 才关掉", () => {
    expect(DEFAULT_ONLY_MATCH).toBe(true);
    expect(readOnlyMatch(fakeStorage())).toBe(true);
    expect(readOnlyMatch(fakeStorage({ [SOURCE_PICKER_ONLY_MATCH_KEY]: "true" }))).toBe(true);
    expect(readOnlyMatch(fakeStorage({ [SOURCE_PICKER_ONLY_MATCH_KEY]: "false" }))).toBe(false);
  });

  it("写回后重新读取仍是同一个选择（跨弹窗 / 跨重启）", () => {
    const storage = fakeStorage();
    writeOnlyMatch(false, storage);
    expect(storage.getItem(SOURCE_PICKER_ONLY_MATCH_KEY)).toBe("false");
    // 模拟弹窗卸载后重新挂载：组件 state 重建，只能靠磁盘上的偏好。
    expect(readOnlyMatch(storage)).toBe(false);
    writeOnlyMatch(true, storage);
    expect(readOnlyMatch(storage)).toBe(true);
  });

  it("损坏的值和存储异常都退回默认，不影响换源", () => {
    expect(readOnlyMatch(fakeStorage({ [SOURCE_PICKER_ONLY_MATCH_KEY]: "0" }))).toBe(true);
    const disabled = () => {
      throw new Error("storage disabled");
    };
    const broken = {
      get length() {
        return disabled();
      },
      clear: disabled,
      getItem: disabled,
      key: disabled,
      removeItem: disabled,
      setItem: disabled,
    } as Storage;
    expect(readOnlyMatch(broken)).toBe(true);
    expect(() => writeOnlyMatch(false, broken)).not.toThrow();
  });
});

describe("SourcePicker 接线", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, "../components/SourcePicker.tsx"), "utf8");

  it("从偏好初始化勾选状态，而不是每次挂载都写死 true", () => {
    const at = requireAnchor(source, "useState(readOnlyMatch)", "onlyMatch initialization");
    expect(source.slice(at - 80, at)).not.toMatch(/useState\(true\)/);
  });

  it("勾选变化时把选择写回偏好", () => {
    const change = requireAnchor(source, "onChange={(event) => {", "checkbox onChange");
    const block = source.slice(change, change + 200);
    expect(block).toContain("writeOnlyMatch(event.target.checked)");
    expect(block).toContain("setOnlyMatch(event.target.checked)");
  });
});
