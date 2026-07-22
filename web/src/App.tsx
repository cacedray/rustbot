import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Docs from './pages/Docs';
import Admin from './pages/Admin';
import AdminBotLog from './pages/AdminBotLog';
import ServerDashboard from './pages/ServerDashboard';
import ProtectedRoute from './components/ProtectedRoute';
import { AuthProvider } from './context/AuthContext';
import { BotsProvider } from './context/BotsContext';
import './App.css'

const App: React.FC = () => {
  return (
    <AuthProvider>
      <BotsProvider>
      <Router>
        <Routes>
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
        </Routes>
      </Router>
      </BotsProvider>
    </AuthProvider>
  );
};

export default App
