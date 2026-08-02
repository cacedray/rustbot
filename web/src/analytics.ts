/**
 * The visitor beacon: page views and clicks, fire-and-forget to the backend.
 *
 * Why this exists rather than reading nginx's access log: an SPA route change is
 * not an HTTP request. A visitor who lands on "/", reads the features page and
 * leaves is ONE line in the access log, so the log cannot tell curiosity from a
 * bounce — and "how many people look at this and never try to sign in" is
 * exactly that distinction.
 *
 * Three rules hold this together:
 *
 * 1. It never breaks the page. Every call is wrapped, failures are swallowed,
 *    and nothing here is awaited. Analytics that can throw is analytics that
 *    takes the site down.
 * 2. It sends nothing identifying. No name, no id, no token payload — the
 *    server stamps the IP and resolves the username from the bearer token
 *    itself, so what lands in the log is trustworthy rather than self-reported.
 * 3. `fetch(..., {keepalive: true})`, not `navigator.sendBeacon`. sendBeacon
 *    cannot set headers, so every event from a signed-in user would have
 *    arrived anonymous and the logged-in/anonymous split would have been a lie.
 *    keepalive survives page unload the same way.
 */

const ENDPOINT = '/api/analytics/collect';
const SESSION_KEY = 'rb.sid';
const MAX_LABEL = 80;

type BeaconType = 'pageview' | 'click';

/** Per browser tab. sessionStorage, so a reload keeps it and a new tab does not. */
function sessionId(): string {
  try {
    let sid = sessionStorage.getItem(SESSION_KEY);
    if (!sid) {
      sid =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(SESSION_KEY, sid);
    }
    return sid;
  } catch {
    // Private mode with storage disabled: the server treats a missing id as its
    // own arrival, which is the honest reading of "we cannot correlate this".
    return '';
  }
}

function post(body: string, token: string | null): Promise<Response> {
  return fetch(ENDPOINT, {
    method: 'POST',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

function send(type: BeaconType, path: string, label?: string): void {
  try {
    // Same key AuthContext uses. Sent so the SERVER can resolve the username
    // from a token it verifies; the beacon never claims an identity itself.
    const token = localStorage.getItem('authToken');
    const body = JSON.stringify({
      type,
      path,
      label,
      sid: sessionId(),
      // Only the referrer that brought them to the SITE is interesting, and
      // only on the first view; an in-app navigation referrer is just our own
      // previous page.
      ref: type === 'pageview' && !document.referrer.includes(location.host) ? document.referrer : undefined,
    });

    void post(body, token)
      .then((res) => {
        // A stale token in localStorage is answered 401 by the auth filter
        // BEFORE the request reaches the collector, so the visit would vanish
        // entirely rather than counting as anonymous — which is the one way
        // this could quietly undercount the exact thing it was built to
        // measure. An expired session IS anonymous, so send it as one.
        if (res.status === 401 && token) return post(body, null);
        return res;
      })
      .catch(() => {});
  } catch {
    /* analytics must never break a page */
  }
}

export function trackPageview(path: string): void {
  send('pageview', path);
}

/**
 * What to call the thing that was clicked, in falling order of intent:
 * an explicit data-analytics label, then the accessible name, then the visible
 * text. Text last because it is the one that changes when someone rewords a
 * button, which silently splits a week of counts in two.
 */
export function clickLabel(el: Element): string {
  const tagged = el.closest('[data-analytics]')?.getAttribute('data-analytics');
  if (tagged) return tagged.slice(0, MAX_LABEL);

  const target = el.closest('button, a, [role="button"]');
  if (!target) return '';

  const aria = target.getAttribute('aria-label') || target.getAttribute('title');
  if (aria) return aria.trim().slice(0, MAX_LABEL);

  const text = (target.textContent || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, MAX_LABEL);

  // A bare icon button with no accessible name at all. Worth recording that
  // SOMETHING was clicked, and worth being obvious in the data that it needs a
  // label adding.
  const href = target.getAttribute('href');
  return href ? `link:${href}`.slice(0, MAX_LABEL) : `<${target.tagName.toLowerCase()}>`;
}

/**
 * One delegated listener for the whole document, rather than a handler per
 * button. Capture phase, so a click still counts when the handler underneath it
 * calls stopPropagation — which the modal and dropdown code does.
 */
export function startAnalytics(): () => void {
  if (typeof document === 'undefined') return () => {}; // SSR / prerender

  const onClick = (e: Event) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const label = clickLabel(target);
    if (label) send('click', location.pathname, label);
  };

  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}
