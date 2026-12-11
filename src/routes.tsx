import {
  createHashRouter,
  useLocation,
  useNavigate,
  useParams,
  useRouteError,
  useSearchParams,
} from "react-router-dom";
import AppShell, { useConfigActions } from "./AppShell";
import DetailDrawer from "./components/DetailDrawer";
import DetailPage from "./pages/DetailPage";
import FavoritesPage from "./pages/FavoritesPage";
import HistoryPage from "./pages/HistoryPage";
import HomePage from "./pages/HomePage";
import PlayPage from "./pages/PlayPage";
import SearchPage from "./pages/SearchPage";
import SettingsPage from "./pages/SettingsPage";
import { useEffect, type ReactNode } from "react";
import { useRoutes, type RouteObject } from "react-router-dom";
import { BackgroundRoutesContext } from "./lib/backgroundRoutes";
import Empty from "./components/Empty";
import { log } from "./lib/logger";
import { navBack, navNavigate, type DetailNavState, type PlayerNavState } from "./lib/nav";
import { useAppStore, useSiteState } from "./stores/appStore";

/**
 * 播放页本体走按需加载（hls.js + artplayer 等播放器内核约 835 KiB / gzip 257 KiB），但**渲染位置挪到了
 * AppShell 的常驻层**：路由只同步会话，播放器不随路由卸载，切页后继续播。
 */

/**
 * 路由级错误边界。
 *
 * react-router 默认渲染的 "Unexpected Application Error" 只有一段英文堆栈：
 * 用户看不出发生了什么，日志里也没有记录（React 把这个异常交给了路由边界，
 * 不会再冒泡到 window.onerror）。所以这里自己接住：
 *   · 先把异常写进前端日志（`target: "ui"`，落到 logs/ui/ui.<date>.log）；
 *   · 再给用户可操作的出口（重试 / 回首页 / 复制错误）。
 * 边界只包一层：错误页本身不允许再依赖页面级组件，保持能在任何情况下渲染。
 */
/**
 * 未知地址兜底：不静默回首页。
 *
 * 这里原来是 `<Redirect to="/" replace />`。问题在于「匹配不上」被吞成了「回到
 * 首页」：收藏 / 历史行只要缺一段（`siteKey` 或 `vodId` 为空，拼出
 * `#/detail//123`）就会走到这里，用户看到的是「点了播放却回到首页」，日志里
 * 一点痕迹都没有，排查时无法区分「用户点错了」和「数据残缺」。
 * 现在原地给一张能说明白的页面，并把真实地址写进日志。
 */
function UnknownRoute() {
  const location = useLocation();
  const path = `${location.pathname}${location.search}`;

  useEffect(() => {
    log.warn("unknown route", { path, hash: window.location.hash });
  }, [path]);

  return (
    <section className="page">
      <header className="page-head">
        <h1 className="page-title">这个页面不存在</h1>
      </header>
      <Empty
        title="地址不完整或已失效"
        description={`当前地址 ${path} 没有对应的页面。可能是这条记录缺少片源标识（siteKey / vodId 为空），也可能是链接已经不适用。`}
        action={
          <div className="route-error__actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => navNavigate({ name: "home" })}
            >
              回到首页
            </button>
            <button type="button" className="btn" onClick={navBack}>
              返回上一页
            </button>
          </div>
        }
      />
    </section>
  );
}

function RouteError() {
  const error = useRouteError();
  const navigate = useNavigate();

  const info = (() => {
    if (error instanceof Error) {
      return { message: error.message, stack: error.stack ?? "" };
    }
    return { message: String(error ?? "unknown error"), stack: "" };
  })();

  useEffect(() => {
    log.error("route error", {
      message: info.message,
      stack: info.stack.slice(0, 3000),
      hash: window.location.hash,
    });
  }, [info.message, info.stack]);

  return (
    <section className="page">
      <header className="page-head">
        <h1 className="page-title">页面出错了</h1>
      </header>
      <Empty
        title={info.message}
        description="这一步触发了前端异常，详情已经写进日志（设置 → 诊断里可以导出）。可以重试，或先回首页。"
        action={
          <div className="route-error__actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => navigate(0)}
            >
              重试
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                window.location.hash = "#/";
              }}
            >
              回到首页
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                void navigator.clipboard?.writeText(
                  `${info.message}\n\n${info.stack}`,
                );
              }}
            >
              复制错误
            </button>
          </div>
        }
      />
    </section>
  );
}

/** 侧栏 / 命令面板的平级跳转（resetTo 语义）由 AppShell 直接处理。 */

function HomePageRoute() {
  const { sites, siteKey, preferredSite } = useSiteState();
  const setPreferredSite = useAppStore((s) => s.setPreferredSite);
  return (
    <HomePage
      sites={sites}
      siteKey={siteKey}
      onSiteChange={setPreferredSite}
      isDefaultSite={!preferredSite}
      navigate={navNavigate}
    />
  );
}

function SearchPageRoute() {
  const { sites } = useSiteState();
  const [params] = useSearchParams();
  return (
    <SearchPage
      sites={sites}
      navigate={navNavigate}
      initialKeyword={params.get("q") ?? undefined}
    />
  );
}

/**
 * 详情页以右侧抽屉覆盖在「打开它之前的页面」上：
 * - URL 仍是 `/detail/:siteKey/:vodId`，刷新 / 前进后退 / 深链照常；
 * - `location.state.backgroundLocation` 记住来源页，由 BackgroundRoutesProvider
 *   渲染作背景；没有背景（深链 / 刷新）时回退到首页。
 * - 抽屉本体是 DetailPage，关抽屉 = `navBack()` 回到来源页。
 */
function DetailPageRoute() {
  const { siteKey = "", vodId = "" } = useParams();
  const location = useLocation();
  const { title, backgroundLocation } = (location.state ?? {}) as DetailNavState;
  const { sites } = useSiteState();
  // 有来源页就返回它；深链 / 刷新没有背景时回首页（此时 idx 可能已归零，
  // navBack 无处可退，关抽屉会卡住）。
  const close = backgroundLocation
    ? navBack
    : () => navNavigate({ name: "home" }, true);
  // 背景页由 BackgroundRoutesProvider 在 AppShell 层渲染（useRoutes 指定的背景
  // 路径必须以父路由段开头，放在这里会因为父段是 /detail/... 而报错）。
  return (
    <DetailDrawer onClose={close} label={`影片详情：${title ?? ""}`}>
      <DetailPage
        // 同一路径不同条目（换了影片）必须干净重挂载，避免旧详情状态串页。
        key={`${location.key}`}
        siteKey={siteKey}
        vodId={vodId}
        title={title}
        siteName={sites.find((item) => item.key === siteKey)?.name}
          sites={sites}
          navigate={navNavigate}
          onBack={close}
        />
      </DetailDrawer>
  );
}

/**
 * 详情抽屉的背景页，通过 Context 交给 AppShell 渲染在 Outlet 之前。
 *
 * 关键点：`useRoutes` 必须在路由层级根部（AppShell 的父段为空）调用，传入的
 * 背景路径 `/search`、`/` 才合法；若放到 `/detail/:siteKey/:vodId` 的子路由里，
 * react-router 会拒绝「背景路径不以 /detail/... 开头」。因此这里包在 AppShell
 * 外层，用 Context 把渲染结果传下去。
 */
function BackgroundRoutesProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const isDetail = location.pathname.startsWith("/detail/");
  const bg = (location.state as DetailNavState | null)?.backgroundLocation;
  // 详情抽屉：有背景就渲染来源页，深链 / 刷新没背景就渲染首页垫底，避免抽屉
  // 底下空一片。非 detail 时给根路径让 useRoutes 有合法输入，结果丢弃不用。
  const target =
    isDetail && bg
      ? { pathname: bg.pathname, search: bg.search }
      : isDetail
        ? { pathname: "/", search: "" }
        : { pathname: "/__no_background__", search: "" };
  const rendered = useRoutes(BACKGROUND_ROUTES, target);
  return (
    <BackgroundRoutesContext.Provider value={isDetail ? rendered : null}>
      {children}
    </BackgroundRoutesContext.Provider>
  );
}

/**
 * 播放页路由**不再自己渲染播放器**：播放器常驻在 AppShell（见 PlayerHost），
 * 这里只负责把导航 state 同步进全局播放会话。这样切到首页/搜索/设置时播放
 * 不会中断（后台继续播），侧栏「播放」随时能切回来。
 */
function PlayerPageRoute() {
  const { siteKey = "", vodId = "" } = useParams();
  const location = useLocation();
  const state = (location.state ?? null) as PlayerNavState | null;
  const openPlaySession = useAppStore((s) => s.openPlaySession);
  const nav = useNavigate();
  useEffect(() => {
    // 旧会话 / 旧链接里的直播地址：直播有自己的播放页，这里不该接。
    if (siteKey === "live") {
      nav("/live", { replace: true });
      return;
    }
    if (state?.playUrl) {
      openPlaySession({
        siteKey,
        vodId,
        vodName: state.vodName,
        playUrl: state.playUrl,
        episodeName: state.episodeName,
        playFrom: state.playFrom,
        failoverKey: state.failoverKey,
      });
      return;
    }
    // 直接输 URL / 刷新 / WebView 恢复会话导致 state 丢失：没有地址就没法解析。
    // 有旧会话（内存里还在播）就让它继续；否则回到这部片的详情页重新选集，
    // 不要甩回首页——「点了播放却回到首页」看起来就是坏了，而且用户刚看的是
    // 哪部片这里本来就知道（URL 里就带着 siteKey / vodId）。
    if (!useAppStore.getState().playSession) {
      nav(
        `/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`,
        { replace: true },
      );
    }
  }, [siteKey, vodId, state, openPlaySession, nav]);
  return null;
}

/**
 * 直播播放页**不挂在路由里**，而是和点播播放器一样常驻在 AppShell。
 *
 * 需求（2026-11-15 用户）：「直播页面需要支持后台播放，除非切换到点播页面，
 * 不然他应该在后台播放」＋「直播和点播只能播放一个」。要保住同一条流，就必须
 * 保住同一个 ArtPlayer / hls.js 实例：路由切走就卸载页面 = 重新拉流。
 * 所以 `/live` 只占一个路由位（让 URL / 侧栏高亮成立），真正渲染在
 * `AppShell` 的常驻层里，切页只切 `visibility`。
 */

function SettingsPageRoute() {
  const activeConfigId = useAppStore((s) => s.cache?.configId);
  const sites = useAppStore((s) => s.cache?.sites);
  const actions = useConfigActions();
  return (
    <SettingsPage
      activeConfigId={activeConfigId}
      sites={sites ?? []}
      onImported={actions?.onImported ?? (() => {})}
      onConfigRemoved={actions?.onConfigRemoved ?? (() => {})}
    />
  );
}

/**
 * 可作「详情抽屉背景」的页面路由。
 *
 * 与 router.children 的区别：不含 detail（会递归）、不含 player / live（播放与
 * 直播是常驻层，抽屉不会在它们上面打开）。用 `useRoutes(BACKGROUND_ROUTES, bg)`
 * 把来源页重新渲染在抽屉底下，保住它的 ?q= 参数与局部状态。
 */
const BACKGROUND_ROUTES: RouteObject[] = [
  { path: "/", children: [
    { index: true, element: <HomePageRoute /> },
    { path: "search", element: <SearchPageRoute /> },
    { path: "favorites", element: <FavoritesRoute /> },
    { path: "history", element: <HistoryRoute /> },
    { path: "settings", element: <SettingsPageRoute /> },
    { path: "*", element: <UnknownRoute /> },
  ] },
];

export const router = createHashRouter([
  {
    path: "/",
    element: (
      <BackgroundRoutesProvider>
        <AppShell />
      </BackgroundRoutesProvider>
    ),
    // 任何子路由的渲染异常都收在这里（AppShell 自身崩了也能接住）。
    errorElement: <RouteError />,
    children: [
      { index: true, element: <HomePageRoute /> },
      { path: "live", element: null },
      { path: "search", element: <SearchPageRoute /> },
      { path: "favorites", element: <FavoritesRoute /> },
      { path: "history", element: <HistoryRoute /> },
      { path: "settings", element: <SettingsPageRoute /> },
      { path: "detail/:siteKey/:vodId", element: <DetailPageRoute /> },
      // 「播放」入口始终存在：没有会话时落到 /player 的续播页（取最近一条历史），
      // 一条历史都没有时是空态，而不是把人送回首页。
      { path: "player", element: <PlayPageRoute /> },
      { path: "player/:siteKey/:vodId", element: <PlayerPageRoute /> },
      // 未知路径：给出可见的错误页，不静默回首页（见 UnknownRoute 注释）。
      { path: "*", element: <UnknownRoute /> },
    ],
  },
]);

function FavoritesRoute() {
  return <FavoritesPage navigate={navNavigate} />;
}

function HistoryRoute() {
  return <HistoryPage navigate={navNavigate} />;
}

function PlayPageRoute() {
  return <PlayPage navigate={navNavigate} />;
}
