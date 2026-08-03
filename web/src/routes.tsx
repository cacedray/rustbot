import React from 'react';
import { Routes, Route } from 'react-router-dom';
import Login from './pages/Login';
import Landing from './pages/Landing';
import Dashboard from './pages/Dashboard';
import Docs from './pages/Docs';
import PublicDocs from './pages/PublicDocs';
import MarketingPage from './marketing/MarketingPage';
import { PUBLIC_PAGES } from './marketing/pages';
import AdminLayout from './pages/admin/AdminLayout';
import AdminOverview from './pages/admin/Overview';
import AdminBots from './pages/admin/Bots';
import AdminBotDetail from './pages/admin/BotDetail';
import AdminServers from './pages/admin/Servers';
import AdminBmGateway from './pages/admin/BmGateway';
import AdminUsers from './pages/admin/Users';
import AdminConsole from './pages/admin/Console';
import AdminVisitors from './pages/admin/Visitors';
import ServerDashboard from './pages/ServerDashboard';
import CamTest from './pages/CamTest';
import ProtectedRoute from './components/ProtectedRoute';

// The route table, split out of App.tsx so the SAME element tree can be
// rendered by two routers: BrowserRouter in the browser (App.tsx) and a static
// router at build time (entry-server.tsx). Hydration compares the server's HTML
// against the client's first render, so the two must not diverge here.

const AppRoutes: React.FC = () => (
  <Routes>
    {/* "/" is the public front door (the only page a stranger can
        reach); it hands off to /login, and /login sends an
        already-signed-in visitor on to /dashboard. Shipped 2026-07-31
        with the live-view showcase redesign, after a long stretch of
        deliberately not being routed. */}
    <Route path="/" element={<Landing />} />
    <Route path="/login" element={<Login />} />

    {/* Public, prerendered, and the only pages a search engine can read.
        Declared from the same list that drives the sitemap and the footer,
        so a page cannot exist in one and be missing from another. */}
    {PUBLIC_PAGES.filter((page) => page.kind === 'blocks').map((page) => (
      <Route key={page.slug} path={`/${page.slug}`} element={<MarketingPage page={page} />} />
    ))}
    <Route path="/rust-plus-bot-commands" element={<PublicDocs />} />

    <Route
      path="/dashboard"
      element={
        <ProtectedRoute>
          <Dashboard />
        </ProtectedRoute>
      }
    />
    {/* Per-server live dashboard (map + team + events), user-facing. */}
    <Route
      path="/servers/:botId"
      element={
        <ProtectedRoute>
          <ServerDashboard />
        </ProtectedRoute>
      }
    />
    {/* SHELVED 2026-08-04, kept deliberately reachable at /camtest by direct URL
        only: there is no link to it anywhere in the UI.

        The PoC works. What killed it is that every camerarenderer.* convar is
        SERVER side, so on a server we do not own we get 320x180 / 3000 samples
        forever, and admins have a reason to keep it there (maxraysperframe/
        samplesperrender is roughly the concurrent-viewer budget, ~33 at defaults).
        Add that to `player_online` refusing a subscription while the paired
        account is in game and the honest pitch was "the phone app's camera, in a
        browser, same quality". Not worth a surface.

        Left whole rather than deleted because the verdict flips on one number: if
        Facepunch ever raise the defaults, re-add a link here and it works as is.
        Full findings in the camera memory note. */}
    <Route
      path="/camtest"
      element={
        <ProtectedRoute>
          <CamTest />
        </ProtectedRoute>
      }
    />
    {/* The signed-in command reference. Its public twin is the prerendered
        /rust-plus-bot-commands above; both render the same DocsBody. */}
    <Route
      path="/docs"
      element={
        <ProtectedRoute>
          <Docs />
        </ProtectedRoute>
      }
    />
    {/* Admin panel: a sidebar-navigated shell (AdminLayout bounces
        non-admins to /dashboard and owns the shared 10s poll) with one
        nested route per screen. /admin/bots/:botId is the same URL the
        old chat-log page had — the transcript now lives inside the
        richer bot-detail screen, so old links keep working. */}
    <Route
      path="/admin"
      element={
        <ProtectedRoute>
          <AdminLayout />
        </ProtectedRoute>
      }
    >
      <Route index element={<AdminOverview />} />
      <Route path="bots" element={<AdminBots />} />
      <Route path="bots/:botId" element={<AdminBotDetail />} />
      <Route path="servers" element={<AdminServers />} />
      <Route path="bm" element={<AdminBmGateway />} />
      <Route path="users" element={<AdminUsers />} />
      <Route path="console" element={<AdminConsole />} />
      <Route path="visitors" element={<AdminVisitors />} />
    </Route>
  </Routes>
);

export default AppRoutes;
