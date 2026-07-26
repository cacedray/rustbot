import React from "react";

// In-app confirm for destructive actions — same .modal parts as the
// bot-settings delete flow, so every confirm in the app looks alike (and
// nothing uses window.confirm, whose browser chrome breaks the page's look).
// Backdrop click and the × cancel; only the explicit button confirms.

interface ConfirmDialogProps {
  title: string;
  detail?: string; // the thing being deleted, rendered bold
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  title,
  detail,
  confirmLabel = "Confirm",
  busy = false,
  onConfirm,
  onCancel,
}) => (
  <div className="modal-backdrop" onClick={onCancel}>
    <div className="modal" onClick={(e) => e.stopPropagation()}>
      <button className="close-button" onClick={onCancel}>
        ×
      </button>
      <h3>{title}</h3>
      {detail && (
        <p>
          <strong>{detail}</strong>
        </p>
      )}
      <button className="confirm-button" disabled={busy} onClick={onConfirm}>
        {confirmLabel}
      </button>
    </div>
  </div>
);

export default ConfirmDialog;
