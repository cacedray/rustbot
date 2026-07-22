import { RustplusApiStats } from "../services/adminService";

// Rust+ tokens/min vs the game server's sustained per-player ceiling
// (refillPerSec * 60 ≈ 180). Amber from 70%, red from 90% — at 100% the
// server starts dropping requests and eventually kicks the websocket.
// Shared by the admin bot table (click-expands a breakdown row) and the
// per-bot detail page (no onClick — the breakdown is always visible there).
const RateChip = ({ s, onClick }: { s: RustplusApiStats; onClick?: () => void }) => {
  const ceiling = s.bucket.refillPerSec * 60;
  const pct = s.lastMinTokens / ceiling;
  const cls = pct >= 0.9 ? "err" : pct >= 0.7 ? "warn" : "ok";
  const title =
    `estimated server bucket ~${s.bucket.tokens}/${s.bucket.cap} tokens` +
    (onClick ? " — click for breakdown" : "");
  return (
    <button className={`admin-rate ${cls}`} onClick={onClick} title={title}>
      {s.lastMinTokens}/{ceiling}
    </button>
  );
};

export default RateChip;
