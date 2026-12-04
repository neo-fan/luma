/**
 * 换源弹窗「只看片名匹配」的勾选偏好。
 *
 * 这不是页面快照：弹窗每次关闭都卸载，组件内的 useState 必然回到默认 true，
 * 于是「关掉弱匹配过滤 → 再打开又被强匹配挡住」像个 bug。勾选是用户表达
 * 「我想看全部结果」的长期意愿，应当落盘——重启应用也别再把选择改回去。
 *
 * 只存一个布尔值：缺省 / 损坏 / 存储被禁用都按 true（默认只看强匹配），
 * 只有明确写过 "false" 才关闭过滤，避免半截数据把弱匹配悄悄放出来。
 */
import { SOURCE_PICKER_ONLY_MATCH_KEY } from "./storageKeys";

/** 默认收敛到片名匹配：无关推荐不进换源列表。 */
export const DEFAULT_ONLY_MATCH = true;

export function readOnlyMatch(storage?: Storage): boolean {
  try {
    const target = storage ?? window.localStorage;
    return target.getItem(SOURCE_PICKER_ONLY_MATCH_KEY) !== "false";
  } catch {
    // 隐私模式 / 存储被禁用：按默认值走，不能让换源面板打不开。
    return DEFAULT_ONLY_MATCH;
  }
}

export function writeOnlyMatch(value: boolean, storage?: Storage): void {
  try {
    const target = storage ?? window.localStorage;
    target.setItem(SOURCE_PICKER_ONLY_MATCH_KEY, String(value));
  } catch {
    // 写不进去时组件 state 仍然生效：本次会话里勾选状态是对的。
  }
}
