import React, { lazy, Suspense, useEffect } from "react";
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, Link } from "react-router-dom";
import { AppProvider, useAppContext } from "./contexts/AppContext";
import { AuthProvider, useAuth } from "./contexts/AuthContext";
import { AuthPage } from "./pages/AuthPage";
import { Layout, navigation } from "./components/Layout";
import { buttonVariants } from "./components/ui/button";
import { Brand } from "./components/Brand";
const OverviewPage = lazy(() => import("./pages/OverviewPage").then(m => ({ default: m.OverviewPage })));
const LibraryPage = lazy(() => import("./pages/LibraryPage").then(m => ({ default: m.LibraryPage })));
const LibraryDesignLabPage = lazy(() => import("./pages/LibraryDesignLabPage").then(m => ({ default: m.LibraryDesignLabPage })));
const TorrentsPage = lazy(() => import("./pages/TorrentsPage").then(m => ({ default: m.TorrentsPage })));
const PlayerPage = lazy(() => import("./pages/PlayerPage").then(m => ({ default: m.PlayerPage })));
const SettingsPage = lazy(() => import("./pages/SettingsPage").then(m => ({ default: m.SettingsPage })));

function PageMetadata() {
  const { pathname, search } = useLocation();
  const { activeVideo, theme } = useAppContext();
  useEffect(() => {
    const page = navigation.find(item => item.path === pathname);
    const inRoom = pathname === "/watch-together" && new URLSearchParams(search).has("hub");
    const title = pathname === "/auth" ? "Вход"
      : pathname === "/library-lab" ? "Library Design Lab"
      : pathname === "/" ? "Ваша видеотека"
        : pathname === "/player" && activeVideo ? activeVideo.name
          : inRoom ? "Совместный просмотр" : page?.label || "Страница не найдена";
    document.title = `${title} · Edge Video Deck`;
    document.querySelector('meta[name="description"]')?.setAttribute("content", page?.description || "Личная видеотека и совместные просмотры.");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#0B1018" : "#F3F5F8");
  }, [pathname, search, activeVideo?.name, theme]);
  return null;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background text-foreground">
        <div role="status" className="flex flex-col items-center gap-6">
          <Brand size="lg" />
          <div className="flex items-center gap-2 text-sm text-content-muted"><span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary border-t-transparent" />Открываем видеотеку…</div>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/auth" state={{ from: location.pathname + location.search }} replace />;
  }

  return <>{children}</>;
}

export default function App() {
  return (
    <AuthProvider>
      <AppProvider>
        <Router>
          <PageMetadata />
          <Routes>
            <Route path="/auth" element={<AuthPage />} />
            <Route path="/library-lab" element={<ProtectedRoute><Suspense fallback={<p role="status">Загрузка…</p>}><LibraryDesignLabPage /></Suspense></ProtectedRoute>} />

            <Route path="/" element={<ProtectedRoute><Layout /></ProtectedRoute>}>
              <Route index element={<Navigate to="/overview" replace />} />
              <Route path="overview" element={<OverviewPage />} />
              <Route path="library" element={<LibraryPage />} />
              <Route path="torrents" element={<TorrentsPage />} />
              <Route path="player" element={<PlayerPage />} />
              <Route path="watch-together" element={null} />
              <Route path="settings" element={<SettingsPage />} />
              <Route path="*" element={
                <section className="mx-auto mt-10 max-w-lg text-center">
                  <p className="page-eyebrow mb-4">Ошибка 404</p>
                  <h1 className="page-title">Страница не найдена</h1>
                  <p className="page-description mt-4">Проверьте адрес или вернитесь к своим видео.</p>
                  <Link to="/overview" className={buttonVariants({ className: "mt-6" })}>На главную</Link>
                </section>
              } />
            </Route>
          </Routes>
        </Router>
      </AppProvider>
    </AuthProvider>
  );
}
