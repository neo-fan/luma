import { createContext, useContext, type ReactNode } from "react";

/**
 * 详情抽屉底下的背景页，由 BackgroundRoutesProvider（routes.tsx）渲染、AppShell 消费。
 *
 * 单独成文件是为了断开循环依赖：routes.tsx 已 import AppShell（router element），
 * AppShell 若再 import routes.tsx 取 Context 就成环。这里只放 Context 与 hook，
 * 双方都依赖它，彼此不互依。
 */
export const BackgroundRoutesContext = createContext<ReactNode>(null);
export const useBackgroundRoutes = () => useContext(BackgroundRoutesContext);
