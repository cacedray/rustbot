import { renderToString } from "react-dom/server";
// v7 exports StaticRouter from the package root; the v6-era
// "react-router-dom/server" subpath no longer exists (verified against
// react-router-dom 7.7.1's own exports map).
import { StaticRouter } from "react-router-dom";
import AppRoutes from "./routes";
import ErrorBoundary from "./components/ErrorBoundary";
import VisitTracker from "./components/VisitTracker";
import { AuthProvider } from "./context/AuthContext";
import { BotsProvider } from "./context/BotsContext";
import "./App.css";
import { PUBLIC_PAGES } from "./marketing/pages";

// Build-time rendering entry. `vite build --ssr` compiles this to dist-ssr/,
// scripts/prerender.mjs imports it, and the HTML it returns is baked into a
// static file per public route. Nothing here runs at request time: there is no
// Node process in production, only nginx serving files.
//
// The provider stack MUST match App.tsx exactly (same components, same order).
// The client hydrates against this output, and hydration compares trees, not
// text — a wrapper here that App.tsx does not have would make every page
// re-render from scratch on load.
//
// This works at all because the public pages are free of browser globals: no
// window, document, canvas or matchMedia at module scope or in a render path.
// Every browser API in the providers sits inside an effect, and effects do not
// run during renderToString.

export function render(url: string): string {
	return renderToString(
		<AuthProvider>
			<BotsProvider>
				<ErrorBoundary>
					<StaticRouter location={url}>
						{/* Renders null and its effects never run here, but it must be
						    present so the client hydrates against the same tree. */}
						<VisitTracker />
						<AppRoutes />
					</StaticRouter>
				</ErrorBoundary>
			</BotsProvider>
		</AuthProvider>,
	);
}

/** The routes to prerender, and the head tags each one gets. */
export const pages = PUBLIC_PAGES;
