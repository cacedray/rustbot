// Post-build gate: load real routes out of dist/ through nginx's exact fallback
// rule and assert each one renders the page it is supposed to.
//
// WHY THIS EXISTS. Prerendering made dist/index.html the landing page rather
// than an empty shell. nginx answers every path without its own file from that
// same file (try_files $uri $uri/index.html /index.html), so /login, /dashboard
// and /admin all started arriving with the LANDING page's markup in #root, and
// main.tsx hydrated onto it. Direct loads and reloads of /login showed the
// landing page; clicking through from / worked, because client-side navigation
// never re-runs the boot path. Nothing failed: no console error, no 404, exit
// code 0 on every build. Only opening the URL showed it.
//
//   node scripts/check-routes.mjs                    (expects a built dist/)
//   BASE_URL=http://home:5173 node scripts/check-routes.mjs   (a real deployment)
//
// The BASE_URL form is the one that proves a deploy: the fix is client-side, so
// the served HTML for /login is IDENTICAL before and after it — only a browser
// can tell the two apart, and curl or grep will report the bug as still present.
//
// Needs playwright. Skips with a clear message when it is not installed, so the
// Docker build does not hard-depend on a browser download.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, '../dist');
const PORT = 4599;
const BASE_URL = process.env.BASE_URL?.replace(/\/+$/, '') || null;

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('check-routes: playwright not installed, skipping');
  process.exit(0);
}

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.xml': 'application/xml',
  '.txt': 'text/plain', '.zip': 'application/zip', '.ico': 'image/x-icon',
};

const isFile = async (p) => {
  try { return (await stat(p)).isFile() ? p : null; } catch { return null; }
};

// Byte-for-byte the rule in nginx.conf.template. If that line changes, change
// this one -- the whole point is that the check sees what a visitor sees.
const server = BASE_URL
  ? null
  : http.createServer(async (req, res) => {
      const uri = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file =
        (await isFile(join(DIST, uri))) ||
        (await isFile(join(DIST, uri, 'index.html'))) ||
        join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(await readFile(file));
    });
if (server) await new Promise((r) => server.listen(PORT, r));
const origin = BASE_URL || `http://127.0.0.1:${PORT}`;
console.log(`check-routes: ${origin}${BASE_URL ? ' (live deployment)' : ' (local dist/)'}`);

// `expect` is matched against the rendered text; `absent` must NOT appear. The
// landing page's h1 is the tell for "the SPA fallback leaked through".
const LANDING_H1 = 'Your whole server';
const CASES = [
  { path: '/login', expect: /sign in|log in|steam/i, absent: LANDING_H1, note: 'the outage' },
  { path: '/dashboard', absent: LANDING_H1, note: 'redirects to login when signed out' },
  { path: '/admin', absent: LANDING_H1, note: 'redirects when signed out' },
  { path: '/', expect: LANDING_H1, note: 'landing still renders' },
  { path: '/rust-live-map', expect: /live rust map|live map/i, absent: LANDING_H1, note: 'prerendered page' },
  { path: '/rust-team-friends', expect: /trust decides who can run the bot/i, absent: LANDING_H1, note: 'prerendered page' },
  { path: '/rust-plus-bot-commands', expect: /command/i, absent: LANDING_H1, note: 'prerendered docs' },
];

const browser = await chromium.launch();
const page = await browser.newPage();
let failed = 0;

for (const testCase of CASES) {
  const errors = [];
  page.removeAllListeners('pageerror');
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));

  await page.goto(`${origin}${testCase.path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const text = await page.evaluate(() => document.body.innerText);

  const problems = [];
  if (testCase.expect && !(testCase.expect instanceof RegExp ? testCase.expect.test(text) : text.includes(testCase.expect))) {
    problems.push(`expected ${testCase.expect} in the page`);
  }
  if (testCase.absent && text.includes(testCase.absent)) {
    problems.push(`the landing page leaked through (found "${testCase.absent}")`);
  }
  if (errors.length) problems.push(`page errors: ${errors.join(' | ')}`);

  if (problems.length) {
    failed++;
    console.log(`FAIL  ${testCase.path.padEnd(26)} ${problems.join('; ')}`);
    console.log(`        first 100 chars: ${text.trim().slice(0, 100).replace(/\s+/g, ' ')}`);
  } else {
    console.log(`ok    ${testCase.path.padEnd(26)} ${testCase.note}`);
  }
}

await browser.close();
server?.close();
if (failed) {
  console.log(`\ncheck-routes: ${failed} route(s) do not render their own page.`);
  process.exit(1);
}
console.log('\ncheck-routes: every route renders its own page');
