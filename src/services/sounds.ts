import { invoke } from "@tauri-apps/api/core";
import type { PagerPreferences } from "../types";

export type SoundCue = "buddy_online" | "buddy_offline" | "message" | "ring";

const SOUND_PATHS: Record<SoundCue, string> = {
  buddy_online: "/sounds/buddy_online.ogg",
  buddy_offline: "/sounds/buddy_offline.ogg",
  message: "/sounds/message.ogg",
  ring: "/sounds/ring.ogg",
};

const audioCache = new Map<SoundCue, HTMLAudioElement>();

export function playCue(prefs: PagerPreferences, cue: SoundCue): void {
  if (!prefs.sounds_enabled) return;
  if (prefs.mute_sounds_when_dnd && prefs.global_presence === "dnd") return;
  if (cue === "buddy_online" && !prefs.sound_buddy_online) return;
  if (cue === "buddy_offline" && !prefs.sound_buddy_offline) return;
  if (cue === "message" && !prefs.sound_message) return;
  if (cue === "ring" && !prefs.sound_ring) return;

  try {
    let el = audioCache.get(cue);
    if (!el) {
      el = new Audio(SOUND_PATHS[cue]);
      el.preload = "auto";
      audioCache.set(cue, el);
    }
    el.volume = Math.max(0, Math.min(1, prefs.sound_volume));
    el.currentTime = 0;
    void el
      .play()
      .then(() => {
        if (prefs.output_device && prefs.output_device !== "Default") {
          void invoke("media_apply_output_device", { labelOrId: prefs.output_device }).catch(() => {});
        }
      })
      .catch(() => {
        // ignore autoplay restriction
      });
  } catch {
    // ignore missing audio backend
  }
}
