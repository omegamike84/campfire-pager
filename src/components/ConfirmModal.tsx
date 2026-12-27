import { useEscapeKey } from "../utils/modal";

interface Props {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  title,
  message,
  detail,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  onConfirm,
  onCancel,
}: Props) {
  useEscapeKey(onCancel);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div class="panel-card modal-card">
        <div class="modal-header">
          <h2 class="panel-title">{title}</h2>
          <button class="icon-btn" type="button" onClick={onCancel} aria-label="Close">
            ×
          </button>
        </div>
        <p class="small">{message}</p>
        {detail && <div class="fingerprint-box">{detail}</div>}
        <div class="row-end">
          <button class="btn" type="button" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            class={danger ? "btn btn-danger" : "btn btn-primary"}
            type="button"
            onClick={onConfirm}
            autoFocus
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
