// navigator.clipboard exists ONLY in secure contexts (https or localhost).
// The test stack is plain http on a LAN host, where it is undefined — and the
// old `navigator.clipboard?.writeText(...)` made every "click to copy" a
// silent no-op there. Fall back to the legacy hidden-textarea + execCommand
// path, and report whether ANY path actually copied so the UI can say so.
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission quirk — fall through to the legacy path.
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    // Off-screen but focusable; position:fixed avoids scroll jumps.
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    ta.setAttribute("readonly", "");
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
