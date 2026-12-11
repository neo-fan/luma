import type { ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import Icon from "./Icon";

interface DetailDrawerProps {
  open?: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 影片详情右侧抽屉。
 *
 * 详情页从「整页路由」改为覆盖在来源页（搜索 / 首页 / 收藏…）上的右侧滑出面板：
 * 关掉就回到底层页面，不再有「搜索 → 详情 → 首页」的跳来跳去。URL 仍带
 * `/detail/:siteKey/:vodId`，所以刷新、前进后退、换源、深链全部照常——路由
 * 仍是唯一真源，这里只负责「详情显示在哪、怎么关」。
 *
 * 用 Radix Dialog 复用现成的焦点陷阱、Esc 关闭与遮罩点击关闭（与确认弹层、
 * 换源面板一致）；modal 语义下背景仍可见，只是不可交互，符合抽屉预期。
 * 关闭统一走 onClose = navBack()，于是返回键 / 遮罩 / Esc / 关闭按钮四个出口
 * 共用同一条回退路径。
 */
export default function DetailDrawer({
  open = true,
  label,
  onClose,
  children,
}: DetailDrawerProps) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="detail-drawer__scrim" />
        <Dialog.Content
          className="detail-drawer"
          aria-label={label}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <Dialog.Title className="sr-only">{label}</Dialog.Title>
          <Dialog.Description className="sr-only">
            影片详情。按 Esc 或点击左侧空白处关闭，返回原页面。
          </Dialog.Description>
          <button
            type="button"
            className="detail-drawer__close"
            onClick={onClose}
            aria-label="关闭详情"
            title="关闭详情（Esc）"
          >
            <Icon name="close" />
          </button>
          <div className="detail-drawer__body">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
