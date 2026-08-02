import React from 'react';
import { BrowserRouter as Router } from 'react-router-dom';
import AppRoutes from './routes';
import ErrorBoundary from './components/ErrorBoundary';
import VisitTracker from './components/VisitTracker';
import { AuthProvider } from './context/AuthContext';
import { BotsProvider } from './context/BotsContext';
import './App.css'

// The boundary sits INSIDE the providers so its fallback can still be rendered
// with the app's context available, and outside the router so a crash in any
// route lands on it rather than unmounting the whole tree to a blank page.
//
// The route table moved to routes.tsx so the build-time prerenderer can render
// the identical tree under a static router (entry-server.tsx). What the two
// shells wrap the routes in has to stay identical, in the same order, or
// hydration is comparing two different trees.
const App: React.FC = () => {
  return (
    <AuthProvider>
      <BotsProvider>
        <ErrorBoundary>
          <Router>
            <VisitTracker />
            <AppRoutes />
          </Router>
        </ErrorBoundary>
      </BotsProvider>
    </AuthProvider>
  );
};

export default App
