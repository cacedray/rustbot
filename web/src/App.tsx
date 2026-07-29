import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Docs from './pages/Docs';
import Admin from './pages/Admin';
import AdminBotLog from './pages/AdminBotLog';
import AdminConsole from './pages/AdminConsole';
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
          {/* Admin panel — Admin itself bounces non-admins back to /dashboard. */}
          <Route
            path="/admin"
            element={
              <ProtectedRoute>
                <Admin />
              </ProtectedRoute>
            }
          />
          {/* Per-bot chat transcript, one level below /admin. */}
          <Route
            path="/admin/bots/:botId"
            element={
              <ProtectedRoute>
                <AdminBotLog />
              </ProtectedRoute>
            }
          />
          {/* Live service consoles (backend / node-bot / web), below /admin. */}
          <Route
            path="/admin/console"
            element={
              <ProtectedRoute>
                <AdminConsole />
              </ProtectedRoute>
            }
          />
        </Routes>
      </Router>
      </ErrorBoundary>
      </BotsProvider>
    </AuthProvider>
  );
};

export default App
