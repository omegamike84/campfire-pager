import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import type { PagerPreferences } from "../types";

export type NotifyKind = "dm" | "mention" | "friend_request" | "call";

export async function maybeNotify(
  prefs: PagerPreferences,
  kind: NotifyKind,
  title: string,
  body: string,
): Promise<void> {
  if (!prefs.notifications_enabled) return;
  if (prefs.global_presence === "dnd" && kind !== "call") return;
  if (kind === "dm" && !prefs.notify_dm) return;
  if (kind === "mention" && !prefs.notify_mention) return;
  if (kind === "friend_request" && !prefs.notify_friend_request) return;
  if (kind === "call" && !prefs.notify_call) return;

  try {
    let granted = await isPermissionGranted();
    if (!granted) {
      const perm = await requestPermission();
      granted = perm === "granted";
    }
    if (!granted) return;

    const preview = prefs.hide_notification_previews
      ? kind === "call"
        ? "Incoming call"
        : "New encrypted message"
      : body.slice(0, 120);

    sendNotification({
      title: prefs.hide_notification_previews ? "Campfire Pager" : title,
      body: preview,
    });
  } catch {
    // Graceful no-op outside desktop notification daemon
  }
}
