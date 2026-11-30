import { lazy, Suspense } from "react";
import { BrowserRouter, useLocation } from "react-router-dom";
import { ThemeProvider } from "./theme";

import RouteErrorBoundary from "./components/layout/RouteErrorBoundary";

const MainSurface = lazy(() => import("./surfaces/AppRoot"));
const DesktopWorkbench = lazy(() => import("./surfaces/desktop/DesktopWidget"));

function Surface() {
  const { pathname } = useLocation();
  return (
    <Suspense
      fallback={
        <p role="status" className="p-3 text-sm">
          正在打开…
        </p>
      }
    >
      {pathname === "/floating/desktop-widget" ? <DesktopWorkbench /> : <MainSurface />}
    </Suspense>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <BrowserRouter>
        <RouteErrorBoundary>
          <Surface />
        </RouteErrorBoundary>
      </BrowserRouter>
    </ThemeProvider>
  );
}
