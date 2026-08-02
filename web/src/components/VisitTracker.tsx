import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { startAnalytics, trackPageview } from '../analytics';

/**
 * Renders nothing; turns route changes into page views and arms the delegated
 * click listener.
 *
 * <p>It has to live INSIDE the router (useLocation) and it has to be in BOTH
 * shells — App.tsx and entry-server.tsx — because hydration compares trees and
 * those two are required to match. Rendering null keeps that free: the
 * prerenderer emits no markup for it, and effects do not run during
 * renderToString, so nothing is sent at build time.
 */
const VisitTracker: React.FC = () => {
  const location = useLocation();
  const lastPath = useRef<string | null>(null);

  useEffect(() => startAnalytics(), []);

  useEffect(() => {
    // React 18 StrictMode mounts effects twice in development, and a route can
    // re-render for reasons that are not navigation. Both would double-count.
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    trackPageview(location.pathname);
  }, [location.pathname]);

  return null;
};

export default VisitTracker;
