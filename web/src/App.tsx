import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Docs from './pages/Docs';
import AdminLayout from './pages/admin/AdminLayout';
import AdminOverview from './pages/admin/Overview';
import AdminBots from './pages/admin/Bots';
import AdminBotDetail from './pages/admin/BotDetail';
import AdminServers from './pages/admin/Servers';
import AdminBmGateway from './pages/admin/BmGateway';
import AdminUsers from './pages/admin/Users';
import AdminConsole from './pages/admin/Console';
import ServerDashboard from './pages/ServerDashboard';
import ProtectedRoute from './components/ProtectedRoute';
import ErrorBoundary from './components/ErrorBoundary';
import { AuthProvider } from './context/AuthContext';
import { BotsProvider } from './context/BotsContext';
import './App.css'

// The boundary sits INSIDE the providers so its fallback can still be rendered
// with the app's context available, and outside the router so a crash in any
// route lands on it rather than unmounting the whole tree to a blank page.
const App: React.FC = () => {
  return (
    <AuthProvider>
      <BotsProvider>
      <ErrorBoundary>
      <Router>
        <Routes>
          {/* "/" bounces to /login, and /login sends an already-signed-in
              visitor on to /dashboard.

              The landing page is DELIBERATELY NOT ROUTED. pages/Landing.tsx and
              everything under pages/landing/ are finished enough to look done
              and not finished enough to ship, so the code stays in the tree
              (still typechecked by `tsc -b`, so it cannot rot) while nothing
              reaches it. Nothing imports it, so the bundler drops it and
              landing.css along with it — there is no hidden URL that serves it.
              Restoring it is this one route. */}
          <Route path="/" element={<Navigate to="/login" replace />} />
          <Route path="/login" element={<Login />} />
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
          {/* Bot feature documentation, linked from the header. */}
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
          </Route>
        </Routes>
      </Router>
      </ErrorBoundary>
      </BotsProvider>
    </AuthProvider>
  );
};

export default App
