import React from 'react';

/**
 * Catches a render-time exception so one bad value doesn't leave the user
 * staring at a blank page.
 *
 * React unmounts the ENTIRE tree when a render throws and nothing catches it, so
 * without this the app has exactly one failure mode: white screen, no message,
 * no way back except a manual URL edit. That is what a single unexpected value
 * from a game server used to produce (see monumentNames — a modded server's
 * monument token could resolve to a function, which React refuses to render).
 *
 * Deliberately minimal: it does not try to recover the broken subtree, only to
 * say what happened and offer the two things that actually help — reload, or go
 * back to the dashboard.
 */
interface Props {
  children: React.ReactNode;
}

interface State {
  error: Error | null;
}

class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // The console is the only reporting channel this app has today. Keep the
    // component stack — it is the part that says WHICH panel died.
    console.error('Render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div className="content error-boundary">
        <section className="panel">
          <div className="panel-head">
            <span className="panel-title">Something broke on this page</span>
          </div>
          <p className="error-boundary-text">
            The page hit an unexpected error and stopped rendering. Your bots are unaffected —
            this is the dashboard, not the runtime.
          </p>
          <p className="error-boundary-detail">{this.state.error.message}</p>
          <div className="error-boundary-actions">
            <button className="btn" type="button" onClick={() => window.location.reload()}>
              Reload
            </button>
            <button
              className="btn accent"
              type="button"
              onClick={() => { window.location.href = '/dashboard'; }}
            >
              Back to dashboard
            </button>
          </div>
        </section>
      </div>
    );
  }
}

export default ErrorBoundary;
