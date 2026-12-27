import { useEffect } from "preact/hooks";

export interface ContextMenuItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onClick?: () => void;
}

interface Props {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

export function ContextMenu({ x, y, items, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = () => onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const left = Math.min(x, window.innerWidth - 210);
  const top = Math.min(y, window.innerHeight - Math.max(120, items.length * 32));

  return (
    <div
      class="ctx-menu"
      style={{ left: `${Math.max(8, left)}px`, top: `${Math.max(8, top)}px` }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {items.map((item, idx) =>
        item.separator ? (
          <div class="ctx-sep" key={`sep-${idx}`} />
        ) : (
          <button
            key={item.label + idx}
            type="button"
            class={item.danger ? "ctx-item danger" : "ctx-item"}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onClick?.();
            }}
          >
            {item.label}
          </button>
        ),
      )}
    </div>
  );
}
