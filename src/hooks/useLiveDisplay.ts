/**
 * 直播显示态：**一次尝试一份**，旧尝试的迟到写入一律丢弃。
 *
 * 直播曾经把 error / 阶段 / 慢提示 / 切换提示 / 自动换线中 / 致命结论拆成
 * 7 份 state，每次换台要在 5 个 effect 里各清一遍；漏一处就是「上一个台的
 * 播放失败挂在新台画面上」。更糟的是这些写入来自三条异步链（解析、内核、
 * 4s 判死），谁先回来谁写，没有归属。
 *
 * 这里把「跟随一次播放尝试」的三份显示态收成一个 reducer，并给每次尝试一个
 * key（source|频道|线路）。所有晚到写入都带 key 校验；新尝试 `begin()` 时同步
 * 换 key 并清旧结论——事件处理器里就能完成，不必等下一次渲染。
 *
 * 不接管的东西：`streamSwitching` / `resolving` 属于解析链，是否「在途」由
 * 调用方合成；节目单、目录状态与本页尝试无关。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { noticeTtl } from "../lib/notice";

export interface LiveDisplay {
  /** 内核 / 解码错误（归类后上屏）。 */
  error: string;
  /** 源侧慢提示（贴画面，自动消失）。 */
  slow: string;
  /** 用户动作提示（「正在切换到…」，自动消失）。 */
  tip: string;
  /** 当前尝试身份：只读给调用方做归属校验。 */
  attemptKey: () => string;
  /** 新尝试开始：同步作废上一轮全部结论。 */
  begin: (key: string, tip?: string) => void;
  /** 报错写入；带 key 时只接受来自该尝试的报错。 */
  fail: (message: string, key?: string) => void;
  clearError: (key?: string) => void;
  note: (text: string) => void;
  /** 给 usePlayResolution 的 setSwitchTip：它用函数式更新避免覆盖动作提示。 */
  setTip: Dispatch<SetStateAction<string>>;
  slowNote: (text: string) => void;
  /** 换源 / 卸载：连尝试身份一起作废。 */
  clearAll: () => void;
}

export function useLiveDisplay(): LiveDisplay {
  const [error, setError] = useState("");
  const [slow, setSlow] = useState("");
  const [tip, setTip] = useState("");
  const keyRef = useRef("");
  // 稳定引用：调用方放进 effect 依赖时不会因显示态变化而重跑。
  const attemptKey = useCallback(() => keyRef.current, []);

  const begin = useCallback((key: string, nextTip = "") => {
    keyRef.current = key;
    // 四个 setState 同一事件里批处理成一帧：换台点击后旧结论立刻消失，
    // 不会先画一帧「上一台播放失败」再切成「正在切换到新台」。
    setError("");
    setSlow("");
    setTip(nextTip);
  }, []);

  const fail = useCallback((message: string, key?: string) => {
    if (key !== undefined && key !== keyRef.current) {
      return;
    }
    setError(message);
  }, []);

  const clearError = useCallback((key?: string) => {
    if (key !== undefined && key !== keyRef.current) {
      return;
    }
    setError("");
  }, []);

  const note = useCallback((text: string) => setTip(text), []);
  const slowNote = useCallback((text: string) => setSlow(text), []);
  const clearAll = useCallback(() => {
    keyRef.current = "";
    setError("");
    setSlow("");
    setTip("");
  }, []);

  // 动作提示按统一时长收口；begin 换 tip 会重开计时，不会让上一条的
  // timer 把新提示提前清掉。
  useEffect(() => {
    if (!tip) {
      return;
    }
    const timer = window.setTimeout(() => setTip(""), noticeTtl("info"));
    return () => window.clearTimeout(timer);
  }, [tip]);

  return useMemo(
    () => ({
      error,
      slow,
      tip,
      attemptKey,
      begin,
      fail,
      clearError,
      note,
      setTip,
      slowNote,
      clearAll,
    }),
    [error, slow, tip, attemptKey, begin, fail, clearError, note, slowNote, clearAll],
  );
}
