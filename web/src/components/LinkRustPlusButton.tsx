import React from "react";
import { EXT_STORE_URL, LINK_OTHER_EXTENSION_HINT, useRustPlusLink } from "../hooks/useRustPlusLink";

// The link flow as one button plus the one line it may need under it, for the
// places that are not User Settings: the setup checklist and the per-server
// "link expired" banner. User Settings keeps its full card (extension status,
// manual install) and drives the same hook directly.

interface LinkRustPlusButtonProps {
  label?: string;
  /** Called after the backend accepted a new link. */
  onLinked?: () => void | Promise<void>;
  className?: string;
}

const LinkRustPlusButton: React.FC<LinkRustPlusButtonProps> = ({
  label = "Link Rust+",
  onLinked,
  className = "primary-btn accent",
}) => {
  const { linkState, linkError, extPresence, linkStuck, startLink, busy } = useRustPlusLink(onLinked);

  return (
    <div className="rp-link">
      <button type="button" className={`rp-link-btn ${className}`} onClick={startLink} disabled={busy}>
        {linkState === "waiting"
          ? "Waiting for Steam sign-in"
          : linkState === "registering"
            ? "Linking"
            : label}
      </button>
      {/* The install path is reachable from here too: a silent handshake is
          the moment someone learns they need the extension, so the link to it
          sits right there rather than in a settings modal. */}
      {linkState === "waiting" && extPresence === "absent" && (
        <span className="rp-link-note error">
          The Rust+ Link extension did not answer.{" "}
          <a href={EXT_STORE_URL} target="_blank" rel="noreferrer">
            Add it to Chrome
          </a>
          , then try again.
        </span>
      )}
      {linkStuck && <span className="rp-link-note">{LINK_OTHER_EXTENSION_HINT}</span>}
      {linkState === "error" && linkError && <span className="rp-link-note error">{linkError}</span>}
      {linkState === "success" && <span className="rp-link-note">Linked.</span>}
    </div>
  );
};

export default LinkRustPlusButton;
