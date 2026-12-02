import type { Navigate } from "../lib/nav";

/**
 * 空态里的「去逛逛」：收藏 / 历史 / 播放三页的出口完全一致，
 * 收成一处避免文案或跳转目标在各页漂移。
 */
export default function GoHomeButton({ navigate }: { navigate: Navigate }) {
  return (
    <button
      type="button"
      className="btn btn--primary"
      onClick={() => navigate({ name: "home" })}
    >
      去逛逛
    </button>
  );
}
