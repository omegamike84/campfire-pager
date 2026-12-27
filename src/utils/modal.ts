import { useEffect } from "preact/hooks";
import type { PagerPreferences } from "../types";

export function applyThemeToDocument(prefs: Pick<PagerPreferences, "theme_mode" | "ui_scale">): void {
  const root = document.documentElement;
  root.style.setProperty("--ui-scale", String(prefs.ui_scale));
  if (prefs.theme_mode === "system") {
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
    root.dataset.theme = prefersDark ? "dark" : "light";
  } else {
    root.dataset.theme = prefs.theme_mode;
  }
}

export function useEscapeKey(onClose: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, enabled]);
}
