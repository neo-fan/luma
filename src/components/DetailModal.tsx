import * as Dialog from "@radix-ui/react-dialog";
import DetailPage from "../pages/DetailPage";
import { useAppStore, useSiteState, type DetailModalTarget } from "../stores/appStore";
import { navNavigate, type View } from "../lib/nav";
import Icon from "./Icon";

/**
 * 影片详情弹框：首页 / 搜索页点影片时覆盖在原页上弹出，内容就是整页详情的那一套
 * （海报、简介、线路、剧集），但不产生路由跳转。
 *
 * 路由纯粹性：选剧 → 详情（本弹框，URL 不变）→ 点播放才 navigate 到 `/player/...`，
 * 历史里只有「原页 → 播放」一跳，不经过 `/detail`。收藏 / 历史 / 深链仍走整页
 * `/detail/:siteKey/:vodId`，两条入口共用同一份 DetailPage 实现。
 *
 * 弹框里的任何导航（播放、全站搜索、换源跳站）都先关弹框，避免「弹框盖在播放页
 * 上」的叠层；关闭走同一条 closeDetailModal。
 */
export default function DetailModal() {
  const target = useAppStore((s) => s.detailModal);
  const close = useAppStore((s) => s.closeDetailModal);
  const { sites } = useSiteState();

  if (!target) {
    return null;
  }

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="detail-modal__scrim" onClick={close} />
        <Dialog.Content
          className="detail-modal"
          aria-label={`影片详情：${target.title ?? ""}`}
          onOpenAutoFocus={(event) => event.preventDefault()}
          // 点遮罩关闭。用 pointerdown 而不是 click：拖动滚动条到弹框外松手不会误关。
          onPointerDownOutside={close}
        >
          <Dialog.Title className="sr-only">{target.title || "影片详情"}</Dialog.Title>
          <Dialog.Description className="sr-only">
            选中剧集后点播放进入播放页，按 Esc、点右上角关闭或点遮罩返回。
          </Dialog.Description>
          {/* 弹框的关闭是「原地消失」，用右上角 ×，而不是页头那种「返回」箭头
              （那会让人以为要退回上一页）。DetailPage 传 hideBack 让出页头返回位。 */}
          <button
            type="button"
            className="detail-modal__close"
            onClick={close}
            aria-label="关闭"
            title="关闭（Esc）"
          >
            <Icon name="close" />
          </button>
          <div className="detail-modal__body">
            <DetailPageRouteContent target={target} onClose={close} sites={sites} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * DetailPage 的导航桥包装：任何离开详情的动作先关弹框再跳，保证播放页不会
 * 被弹框盖住。`onBack` 与关闭按钮同义，都只关弹框、不动路由。
 */
function DetailPageRouteContent({
  target,
  onClose,
  sites,
}: {
  target: DetailModalTarget;
  onClose: () => void;
  sites: ReturnType<typeof useSiteState>["sites"];
}) {
  const openDetailModal = useAppStore((s) => s.openDetailModal);
  const navigate = (view: View, replace?: boolean) => {
    // 弹框内换源（detail → detail）：原地换弹框内容，不关弹框、不跳整页。
    if (view.name === "detail") {
      openDetailModal({
        siteKey: view.siteKey,
        vodId: view.vodId,
        title: view.title,
      });
      return;
    }
    // 播放 / 全站搜索 / 其它跳转：先关弹框再走路由，避免弹框盖在新页面上。
    onClose();
    navNavigate(view, replace);
  };
  return (
    <DetailPage
      key={`${target.siteKey}/${target.vodId}`}
      siteKey={target.siteKey}
      vodId={target.vodId}
      title={target.title}
      siteName={sites.find((item) => item.key === target.siteKey)?.name}
      sites={sites}
      navigate={navigate}
      onBack={onClose}
      hideBack
    />
  );
}
