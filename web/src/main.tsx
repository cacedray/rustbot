import { createRoot, hydrateRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

const container = document.getElementById('root')!

// Prerendered pages (the landing page and the public marketing/docs pages, see
// scripts/prerender.mjs) arrive with their markup already inside #root.
// Hydrating ATTACHES to that HTML; createRoot would throw it away and rebuild
// the page, which is a visible blink on exactly the pages a first-time visitor
// sees.
//
// Every other route still ships the empty shell and takes the createRoot path,
// which is what the whole app did before prerendering existed.
if (container.firstChild) {
  hydrateRoot(container, <App />)
} else {
  createRoot(container).render(<App />)
}
