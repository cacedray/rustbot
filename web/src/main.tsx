import { createRoot, hydrateRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { PUBLIC_PAGES } from './marketing/pages'

const container = document.getElementById('root')!

// Prerendered pages (the landing page and the public marketing/docs pages, see
// scripts/prerender.mjs) arrive with their markup already inside #root.
// Hydrating ATTACHES to that HTML; createRoot would throw it away and rebuild
// the page, which is a visible blink on exactly the pages a first-time visitor
// sees.
//
// WHICH PAGE the markup belongs to has to be checked, and this is the whole bug
// that took /login down. nginx serves `try_files $uri $uri/index.html
// /index.html`, so any path without a prerendered file of its own is answered
// with dist/index.html — and since prerendering, that file is the LANDING PAGE,
// not an empty shell. So on /login, /dashboard and /admin the container is not
// empty either; it holds the landing page. Booting on "is #root non-empty?"
// therefore hydrated the landing markup on every one of those routes, and the
// visitor stayed on the landing page. Reaching /login by CLICKING worked, which
// is what made it look like a routing bug: client-side navigation never touches
// this code path, only a direct load or a reload does.
//
// Derived from PUBLIC_PAGES, the same list that drives the routes, the sitemap
// and the prerender output, so this set cannot drift out of step with what is
// actually on disk.
const PRERENDERED_PATHS = new Set(
  PUBLIC_PAGES.map((page) => (page.slug === '' ? '/' : `/${page.slug}`)),
)
const path = window.location.pathname.replace(/\/+$/, '') || '/'

if (container.firstChild && PRERENDERED_PATHS.has(path)) {
  hydrateRoot(container, <App />)
} else {
  // Either a genuinely empty shell, or someone else's markup handed to us by
  // the SPA fallback. Discard it rather than hydrate onto it.
  container.innerHTML = ''
  createRoot(container).render(<App />)
}
