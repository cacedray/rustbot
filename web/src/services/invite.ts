// One-click invite links.
//
// A bare code is a thing you copy out of Discord, find the right box for, and
// paste. Every one of those steps is somewhere a tester stalls, and the box is
// only reachable after a Steam round trip, so the code has to survive being
// carried across it. The link carries it instead: the only thing the invited
// person does is sign in through Steam.
//
// The code cannot live in component state, because /login navigates the browser
// away to Steam and the callback lands on a freshly mounted page. sessionStorage
// rather than localStorage is deliberate: an invite belongs to this sign-up in
// this tab, and one left sitting in a shared browser would quietly attach itself
// to whoever registers next.

const STASH_KEY = "rustbot.invite";

export const INVITE_PARAM = "invite";

/**
 * The URL to hand someone. Codes are `nonce/expiry/sig`, so the slashes get
 * encoded rather than left to be read as path separators by anything in between.
 */
export const inviteLink = (code: string, origin: string = window.location.origin): string =>
  `${origin}/login?${INVITE_PARAM}=${encodeURIComponent(code)}`;

/**
 * Take `?invite=` off the current URL and hold on to it.
 *
 * <p>Strips it from the address bar the same way the Steam callback fragment is
 * stripped: an invite code is a single-use credential and does not belong in
 * browser history, a screenshot, or a pasted "here is the page I'm on".
 *
 * @returns the code, or null when the URL carried none
 */
export const captureInviteFromUrl = (): string | null => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get(INVITE_PARAM);
  if (!code) return null;

  params.delete(INVITE_PARAM);
  const query = params.toString();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + (query ? `?${query}` : ""),
  );

  try {
    sessionStorage.setItem(STASH_KEY, code);
  } catch {
    // Private mode or a storage quota. The code is still returned, so a sign-up
    // that never leaves the page keeps working; only the Steam round trip loses it.
  }
  return code;
};

/** The stashed code, if one is waiting. Does NOT consume it: registration can fail. */
export const peekInvite = (): string | null => {
  try {
    return sessionStorage.getItem(STASH_KEY);
  } catch {
    return null;
  }
};

/** Called once the account actually exists, or when the invite is abandoned. */
export const clearInvite = (): void => {
  try {
    sessionStorage.removeItem(STASH_KEY);
  } catch {
    /* nothing to clean up */
  }
};
