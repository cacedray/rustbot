// Session-expiry broadcast. Any authenticated API call answering 401 means the
// token is dead (expired, revoked, or the account was disabled) — before this,
// an expired session left the app stuck on a spinner with a reconnect loop,
// which reads as "the site is broken" rather than "please log in again".
// AuthContext listens for the event and clears the local session, which routes
// the user to the login page.
export const SESSION_EXPIRED_EVENT = "rustbot:session-expired";

/** Pass-through response tap for the service layers' authedFetch helpers. */
export const noteAuthResponse = (res: Response): Response => {
  if (res.status === 401) {
    window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  }
  return res;
};
