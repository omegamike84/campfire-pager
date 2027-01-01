import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ContactCard, PresenceStatus, ReachabilityTier } from "@campfire/sdk/browser";
import { storeSwitchToOsKeyring, storeSwitchToPassphrase } from "../sdk/storeClient";
import type { AccountRuntimeState } from "../services/accountManager";
import type { KeystoreStatus, PagerPreferences } from "../types";
import { formatKeybindFromEvent } from "../utils/chatFormat";
import { useEscapeKey } from "../utils/modal";

type PrefTab = "appearance" | "tray" | "notifications" | "sounds" | "media" | "security";

interface Props {
  prefs: PagerPreferences;
  keystoreStatus: KeystoreStatus;
  accounts: AccountRuntimeState[];
  onUpdatePrefs: (patch: Partial<PagerPreferences>) => void;
  onToggleAutostart: (enabled: boolean) => void;
  onKeystoreChange: (status: KeystoreStatus) => void;
  onRemoveAccount: (accountKey: string) => void;
  onToggleAccount: (accountKey: string, enabled: boolean) => void;
  onAccountPresenceOverride: (accountKey: string, status: PresenceStatus | null) => void;
  onLockNow: () => void;
  onClose: () => void;
}

export function PreferencesModal(props: Props) {
  const [tab, setTab] = useState<PrefTab>("appearance");
  const [audioInputs, setAudioInputs] = useState<string[]>(["Default"]);
  const [audioOutputs, setAudioOutputs] = useState<string[]>(["Default"]);
  const [videoInputs, setVideoInputs] = useState<string[]>(["Default"]);
  const [detectingDevices, setDetectingDevices] = useState(false);
  const [mediaMsg, setMediaMsg] = useState<string | null>(null);
  const [mediaErr, setMediaErr] = useState<string | null>(null);
  const [newPass, setNewPass] = useState("");
  const [secMsg, setSecMsg] = useState<string | null>(null);
  const [secErr, setSecErr] = useState<string | null>(null);
  const [capturingKeybind, setCapturingKeybind] = useState<"ptt" | "mute" | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [micTestActive, setMicTestActive] = useState(false);
  const [nativeAudioStatus, setNativeAudioStatus] = useState<{
    ready_for_calls: boolean;
    sframe_supported: boolean;
    direct_ptt_gate: boolean;
    audio_backend: string;
    notes: string[];
  } | null>(null);
  const micCleanupRef = useRef<(() => void) | null>(null);
  const [reachabilityMode, setReachabilityMode] = useState<ReachabilityTier>("friends_only");
  const [quarantineUnpeered, setQuarantineUnpeered] = useState(true);
  const [selectedAccKey, setSelectedAccKey] = useState<string>("");
  const [contactCards, setContactCards] = useState<ContactCard[]>([]);
  const [contactCardUri, setContactCardUri] = useState("");
  const [contactMsg, setContactMsg] = useState<string | null>(null);
  useEscapeKey(props.onClose);

  const activeSecAccount =
    props.accounts.find((a) => a.accountKey === selectedAccKey) ?? props.accounts[0] ?? null;

  useEffect(() => {
    if (tab !== "security" || !activeSecAccount) return;
    let alive = true;
    void Promise.allSettled([
      activeSecAccount.client.listContactCards(),
      activeSecAccount.client.getMe(),
    ]).then(([cardsRes, meRes]) => {
      if (!alive) return;
      if (cardsRes.status === "fulfilled") {
        setContactCards(Array.isArray(cardsRes.value) ? cardsRes.value : []);
      }
      if (meRes.status === "fulfilled" && meRes.value) {
        const tier = (meRes.value as { inbound_reachability?: string }).inbound_reachability;
        if (
          tier === "friends_only" ||
          tier === "peered_servers" ||
          tier === "constellation_servers" ||
          tier === "message_requests" ||
          tier === "contact_card_only"
        ) {
          setReachabilityMode(tier);
        }
        const qVal = (meRes.value as { quarantine_unpeered_requests?: boolean })
          .quarantine_unpeered_requests;
        if (typeof qVal === "boolean") {
          setQuarantineUnpeered(qVal);
        }
      }
    });
    return () => {
      alive = false;
    };
  }, [tab, activeSecAccount?.accountKey]);

  useEffect(() => {
    if (tab !== "media") return;
    let alive = true;
    void invoke<{
      ready_for_calls: boolean;
      sframe_supported: boolean;
      direct_ptt_gate: boolean;
      audio_backend: string;
      notes: string[];
    }>("media_native_audio_status")
      .then((st) => {
        if (alive && st) setNativeAudioStatus(st);
      })
      .catch(() => null);
    return () => {
      alive = false;
    };
  }, [tab]);

  useEffect(() => {
    if (tab !== "media" && micCleanupRef.current) {
      micCleanupRef.current();
      micCleanupRef.current = null;
      setMicTestActive(false);
      setMicLevel(0);
    }
    return () => {
      if (micCleanupRef.current) {
        micCleanupRef.current();
        micCleanupRef.current = null;
      }
    };
  }, [tab]);

  const toggleMicMeter = async () => {
    if (micTestActive && micCleanupRef.current) {
      micCleanupRef.current();
      micCleanupRef.current = null;
      setMicTestActive(false);
      setMicLevel(0);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      let alive = true;
      const tick = () => {
        if (!alive) return;
        analyser.getByteFrequencyData(data);
        const avg = data.reduce((a, b) => a + b, 0) / Math.max(1, data.length);
        setMicLevel(Math.min(100, Math.round((avg / 128) * 100)));
        window.requestAnimationFrame(tick);
      };
      micCleanupRef.current = () => {
        alive = false;
        for (const t of stream.getTracks()) t.stop();
        void ctx.close().catch(() => {});
      };
      setMicTestActive(true);
      window.requestAnimationFrame(tick);
    } catch (err) {
      setMediaErr(String(err));
    }
  };

  const refreshDevices = async () => {
    const ins = new Set(["Default"]);
    const outs = new Set(["Default"]);
    const cams = new Set(["Default"]);
    const detectedMics = new Set<string>();
    const detectedSpeakers = new Set<string>();
    const detectedCams = new Set<string>();

    if (navigator.mediaDevices?.enumerateDevices) {
      const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      for (const d of list) {
        if (!d.label) continue;
        if (d.kind === "audioinput") {
          ins.add(d.label);
          detectedMics.add(d.label);
        } else if (d.kind === "audiooutput") {
          outs.add(d.label);
          detectedSpeakers.add(d.label);
        } else if (d.kind === "videoinput") {
          cams.add(d.label);
          detectedCams.add(d.label);
        }
      }
    }

    // WebKitGTK does not enumerate `audiooutput` sinks; query native PipeWire/PulseAudio sinks.
    const nativeSinks = await invoke<Array<{ id: string; label: string; is_default: boolean }>>(
      "media_list_output_devices",
    ).catch(() => []);
    for (const sink of nativeSinks) {
      if (!sink.label) continue;
      outs.add(sink.label);
      detectedSpeakers.add(sink.label);
    }

    // Preserve currently saved selections even if temporarily disconnected.
    if (props.prefs.input_device && props.prefs.input_device !== "Default") {
      ins.add(props.prefs.input_device);
    }
    if (props.prefs.output_device && props.prefs.output_device !== "Default") {
      outs.add(props.prefs.output_device);
    }
    if (props.prefs.video_device && props.prefs.video_device !== "Default") {
      cams.add(props.prefs.video_device);
    }
    setAudioInputs([...ins]);
    setAudioOutputs([...outs]);
    setVideoInputs([...cams]);
    return {
      mics: detectedMics.size,
      speakers: detectedSpeakers.size,
      cams: detectedCams.size,
    };
  };

  useEffect(() => {
    if (tab !== "tray") return;
    let alive = true;
    void invoke<boolean>("autostart_is_enabled")
      .then((enabled) => {
        if (alive && enabled !== props.prefs.launch_at_startup) {
          props.onUpdatePrefs({ launch_at_startup: enabled });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [tab]);

  useEffect(() => {
    void refreshDevices();
    if (!navigator.mediaDevices?.addEventListener) return;
    const onChange = () => {
      void refreshDevices();
    };
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", onChange);
    };
  }, []);

  const detectDevices = async () => {
    setMediaMsg(null);
    setMediaErr(null);
    setDetectingDevices(true);
    try {
      let anyGranted = false;
      let lastErr: unknown = null;
      if (navigator.mediaDevices?.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
          for (const track of stream.getTracks()) track.stop();
          anyGranted = true;
        } catch {
          // Probe audio and video separately so a missing camera does not block mic detection.
          try {
            const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            for (const track of audioStream.getTracks()) track.stop();
            anyGranted = true;
          } catch (err) {
            lastErr = err;
          }
          try {
            const videoStream = await navigator.mediaDevices.getUserMedia({ video: true });
            for (const track of videoStream.getTracks()) track.stop();
            anyGranted = true;
          } catch (err) {
            if (!anyGranted) lastErr = err;
          }
        }
      }
      const counts = await refreshDevices();
      if (!anyGranted && counts.mics === 0 && counts.cams === 0 && counts.speakers === 0) {
        setMediaErr(`Could not access media devices: ${String(lastErr ?? "permission denied")}`);
        return;
      }
      let summary = `Found ${counts.mics} microphone(s), ${counts.speakers} speaker(s), ${counts.cams} camera(s).`;
      if (counts.speakers === 0) {
        summary += " Speaker output will follow your system default sink (PipeWire/PulseAudio).";
      }
      setMediaMsg(summary);
    } finally {
      setDetectingDevices(false);
    }
  };

  const switchToPass = async () => {
    setSecErr(null);
    setSecMsg(null);
    try {
      const st = await storeSwitchToPassphrase(newPass);
      setNewPass("");
      props.onKeystoreChange(st);
      props.onUpdatePrefs({ unlock_mode: "master_passphrase" });
      setSecMsg("Switched to local master passphrase mode.");
    } catch (err) {
      setSecErr(String(err));
    }
  };

  const switchToKeyring = async () => {
    setSecErr(null);
    setSecMsg(null);
    try {
      const st = await storeSwitchToOsKeyring();
      props.onKeystoreChange(st);
      props.onUpdatePrefs({ unlock_mode: "os_keyring" });
      setSecMsg("Switched to OS native keyring auto-unlock.");
    } catch (err) {
      setSecErr(String(err));
    }
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Preferences"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="panel-card modal-card modal-lg">
        <div class="modal-header">
          <h2 class="panel-title">Preferences</h2>
          <button class="icon-btn" onClick={props.onClose} aria-label="Close">×</button>
        </div>

        <div class="prefs-grid">
          <nav class="prefs-nav">
            {([
              ["appearance", "Appearance"],
              ["tray", "Window & Tray"],
              ["notifications", "Notifications"],
              ["sounds", "Retro Sounds"],
              ["media", "Audio & Video"],
              ["security", "Security & Accounts"],
            ] as Array<[PrefTab, string]>).map(([id, label]) => (
              <button key={id} class={tab === id ? "active" : ""} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </nav>

          <div class="stack">
            {tab === "appearance" && (
              <>
                <label class="field">
                  <span>Theme Mode</span>
                  <select
                    value={props.prefs.theme_mode}
                    onChange={(e) => props.onUpdatePrefs({ theme_mode: (e.target as HTMLSelectElement).value as PagerPreferences["theme_mode"] })}
                  >
                    <option value="system">System (Match OS)</option>
                    <option value="dark">Dark (Two-Tone Charcoal)</option>
                    <option value="light">Light (Two-Tone Clean)</option>
                  </select>
                </label>
                <label class="field">
                  <span>Window Layout</span>
                  <select
                    value={props.prefs.layout_mode}
                    onChange={(e) => props.onUpdatePrefs({ layout_mode: (e.target as HTMLSelectElement).value as PagerPreferences["layout_mode"] })}
                  >
                    <option value="full">Full Mode (Buddy list + chat)</option>
                    <option value="compact">Compact Mode (Buddy list, pop-out chats)</option>
                  </select>
                </label>
                <label class="field">
                  <div class="row-between">
                    <span>UI Scale ({Math.round(props.prefs.ui_scale * 100)}%)</span>
                    {Math.round(props.prefs.ui_scale * 100) !== 115 && (
                      <button
                        type="button"
                        class="link-btn"
                        onClick={() => props.onUpdatePrefs({ ui_scale: 1.15 })}
                      >
                        Reset (115%)
                      </button>
                    )}
                  </div>
                  <input
                    type="range"
                    min="0.9"
                    max="1.75"
                    step="0.05"
                    value={props.prefs.ui_scale}
                    onInput={(e) => props.onUpdatePrefs({ ui_scale: Number((e.target as HTMLInputElement).value) })}
                  />
                </label>
              </>
            )}

            {tab === "tray" && (
              <>
                <label class="checkbox-row">
                  <input
                    type="checkbox"
                    checked={props.prefs.launch_at_startup}
                    onChange={(e) => props.onToggleAutostart((e.target as HTMLInputElement).checked)}
                  />
                  <span>Launch Campfire Pager at system startup</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.start_minimized} onChange={(e) => props.onUpdatePrefs({ start_minimized: (e.target as HTMLInputElement).checked })} />
                  <span>Start minimized</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.minimize_to_tray} onChange={(e) => props.onUpdatePrefs({ minimize_to_tray: (e.target as HTMLInputElement).checked })} />
                  <span>Keep minimized in the system tray</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.close_to_tray} onChange={(e) => props.onUpdatePrefs({ close_to_tray: (e.target as HTMLInputElement).checked })} />
                  <span>Closing main window hides to tray (keeps pop-outs & calls alive)</span>
                </label>
                <label class="field">
                  <span>Auto-lock keystore after hidden in tray</span>
                  <select
                    aria-label="Auto-lock keystore after minutes hidden in tray"
                    value={String(props.prefs.auto_lock_tray_minutes ?? 0)}
                    onChange={(e) =>
                      props.onUpdatePrefs({
                        auto_lock_tray_minutes: Number((e.target as HTMLSelectElement).value) || 0,
                      })
                    }
                  >
                    <option value="0">Off</option>
                    <option value="5">5 minutes</option>
                    <option value="15">15 minutes</option>
                    <option value="30">30 minutes</option>
                    <option value="60">60 minutes</option>
                  </select>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.collapse_offline_group} onChange={(e) => props.onUpdatePrefs({ collapse_offline_group: (e.target as HTMLInputElement).checked })} />
                  <span>Collapse Offline category by default</span>
                </label>
                <label class="field">
                  <span>Double-click opens chat as</span>
                  <select
                    value={props.prefs.layout_mode === "compact" ? "pop_out" : props.prefs.double_click_action}
                    disabled={props.prefs.layout_mode === "compact"}
                    onChange={(e) => props.onUpdatePrefs({ double_click_action: (e.target as HTMLSelectElement).value as PagerPreferences["double_click_action"] })}
                  >
                    <option value="open_tab">Tab inside main window</option>
                    <option value="pop_out">Independent pop-out window</option>
                  </select>
                  {props.prefs.layout_mode === "compact" && (
                    <span class="small muted">Compact Pager Mode always opens chats in pop-out windows.</span>
                  )}
                </label>
                <label class="field">
                  <span>Recent messages to sync (open / reconnect)</span>
                  <select
                    value={String(props.prefs.history_sync_limit || 50)}
                    onChange={(e) =>
                      props.onUpdatePrefs({
                        history_sync_limit: Number((e.target as HTMLSelectElement).value) || 50,
                      })
                    }
                  >
                    <option value="25">Last 25 messages</option>
                    <option value="50">Last 50 messages</option>
                    <option value="100">Last 100 messages</option>
                  </select>
                  <span class="small muted">
                    Older history loads on demand with &ldquo;Load older messages&rdquo; (up to 500 cached locally per chat).
                  </span>
                </label>
              </>
            )}

            {tab === "notifications" && (
              <>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.notifications_enabled} onChange={(e) => props.onUpdatePrefs({ notifications_enabled: (e.target as HTMLInputElement).checked })} />
                  <span>Enable desktop notifications</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.hide_notification_previews} onChange={(e) => props.onUpdatePrefs({ hide_notification_previews: (e.target as HTMLInputElement).checked })} />
                  <span>Hide sender and message previews (privacy mode)</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.notify_dm} onChange={(e) => props.onUpdatePrefs({ notify_dm: (e.target as HTMLInputElement).checked })} />
                  <span>Notify on direct messages</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.notify_mention} onChange={(e) => props.onUpdatePrefs({ notify_mention: (e.target as HTMLInputElement).checked })} />
                  <span>Notify on channel mentions</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.notify_friend_request} onChange={(e) => props.onUpdatePrefs({ notify_friend_request: (e.target as HTMLInputElement).checked })} />
                  <span>Notify on friend requests</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.notify_call} onChange={(e) => props.onUpdatePrefs({ notify_call: (e.target as HTMLInputElement).checked })} />
                  <span>Notify on incoming calls</span>
                </label>
              </>
            )}

            {tab === "sounds" && (
              <>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sounds_enabled} onChange={(e) => props.onUpdatePrefs({ sounds_enabled: (e.target as HTMLInputElement).checked })} />
                  <span>Enable classic retro sound cues</span>
                </label>
                <label class="field">
                  <span>Volume ({Math.round(props.prefs.sound_volume * 100)}%)</span>
                  <input type="range" min="0" max="1" step="0.05" value={props.prefs.sound_volume} onInput={(e) => props.onUpdatePrefs({ sound_volume: Number((e.target as HTMLInputElement).value) })} />
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.mute_sounds_when_dnd} onChange={(e) => props.onUpdatePrefs({ mute_sounds_when_dnd: (e.target as HTMLInputElement).checked })} />
                  <span>Mute sounds when set to Do Not Disturb</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sound_buddy_online} onChange={(e) => props.onUpdatePrefs({ sound_buddy_online: (e.target as HTMLInputElement).checked })} />
                  <span>Buddy signed on</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sound_buddy_offline} onChange={(e) => props.onUpdatePrefs({ sound_buddy_offline: (e.target as HTMLInputElement).checked })} />
                  <span>Buddy signed off</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sound_message} onChange={(e) => props.onUpdatePrefs({ sound_message: (e.target as HTMLInputElement).checked })} />
                  <span>Incoming message</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sound_ring} onChange={(e) => props.onUpdatePrefs({ sound_ring: (e.target as HTMLInputElement).checked })} />
                  <span>Incoming call ring</span>
                </label>
              </>
            )}

            {tab === "media" && (
              <>
                <div class="row-between">
                  <span class="small muted">
                    Grant one-time access to reveal microphone and camera names.
                  </span>
                  <button
                    type="button"
                    class="btn"
                    disabled={detectingDevices}
                    onClick={() => void detectDevices()}
                  >
                    {detectingDevices ? "Detecting…" : "Detect Devices"}
                  </button>
                </div>
                {mediaMsg && <div class="small text-success">{mediaMsg}</div>}
                {mediaErr && <div class="alert alert-danger">{mediaErr}</div>}
                <label class="field">
                  <span>Input Device (Microphone)</span>
                  <select value={props.prefs.input_device} onChange={(e) => props.onUpdatePrefs({ input_device: (e.target as HTMLSelectElement).value })}>
                    {audioInputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <label class="field">
                  <span>Output Device (Speakers)</span>
                  <select
                    value={props.prefs.output_device}
                    onChange={(e) => {
                      const next = (e.target as HTMLSelectElement).value;
                      props.onUpdatePrefs({ output_device: next });
                      void invoke("media_apply_output_device", { labelOrId: next }).catch(() => {});
                    }}
                  >
                    {audioOutputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <label class="field">
                  <span>Video Device (Camera)</span>
                  <select value={props.prefs.video_device} onChange={(e) => props.onUpdatePrefs({ video_device: (e.target as HTMLSelectElement).value })}>
                    {videoInputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <div class="tofu-card">
                  <div class="row-between">
                    <span class="tofu-title">Live Mic Level Meter</span>
                    <button type="button" class="btn" onClick={() => void toggleMicMeter()}>
                      {micTestActive ? "Stop Mic Test" : "Test Microphone"}
                    </button>
                  </div>
                  <progress max="100" value={micLevel} aria-label="Microphone level" />
                </div>
                <div class="tofu-card">
                  <div class="tofu-title">Voice Hotkeys</div>
                  <div class="row-between">
                    <span class="small">Push-to-Talk: <code>{props.prefs.ptt_keybind || "Unbound"}</code></span>
                    <button
                      type="button"
                      class="btn"
                      onClick={() => setCapturingKeybind(capturingKeybind === "ptt" ? null : "ptt")}
                      onKeyDown={(e) => {
                        if (capturingKeybind !== "ptt") return;
                        e.preventDefault();
                        const combo = formatKeybindFromEvent(e);
                        if (combo) {
                          props.onUpdatePrefs({ ptt_keybind: combo });
                          setCapturingKeybind(null);
                        }
                      }}
                    >
                      {capturingKeybind === "ptt" ? "Press key…" : "Bind PTT"}
                    </button>
                  </div>
                  <div class="row-between">
                    <span class="small">Toggle Mute: <code>{props.prefs.mute_keybind || "Unbound"}</code></span>
                    <button
                      type="button"
                      class="btn"
                      onClick={() => setCapturingKeybind(capturingKeybind === "mute" ? null : "mute")}
                      onKeyDown={(e) => {
                        if (capturingKeybind !== "mute") return;
                        e.preventDefault();
                        const combo = formatKeybindFromEvent(e);
                        if (combo) {
                          props.onUpdatePrefs({ mute_keybind: combo });
                          setCapturingKeybind(null);
                        }
                      }}
                    >
                      {capturingKeybind === "mute" ? "Press key…" : "Bind Mute"}
                    </button>
                  </div>
                </div>
                <div class="tofu-card">
                  <div class="tofu-title">Native Audio Engine (Experimental)</div>
                  <label class="checkbox-row">
                    <input
                      type="checkbox"
                      checked={Boolean(props.prefs.prefer_native_audio)}
                      onChange={(e) =>
                        props.onUpdatePrefs({
                          prefer_native_audio: (e.target as HTMLInputElement).checked,
                        })
                      }
                    />
                    <span>Prefer Native Rust Audio Engine (Audio-Only Calls)</span>
                  </label>
                  {nativeAudioStatus && (
                    <div class="small muted">
                      SFrame v1: {nativeAudioStatus.sframe_supported ? "Ready" : "Unavailable"} ·
                      Direct PTT: {nativeAudioStatus.direct_ptt_gate ? "Ready" : "Off"} ·
                      Backend: <code>{nativeAudioStatus.audio_backend}</code> ·
                      Transport: {nativeAudioStatus.ready_for_calls ? "Native" : "JS Fallback"}
                    </div>
                  )}
                </div>
              </>
            )}

            {tab === "security" && (
              <>
                <div class="tofu-card">
                  <div class="tofu-title">Local Keystore Unlock Mode</div>
                  <div class="small muted">
                    Current: <code>{props.keystoreStatus.mode}</code> · OS Keyring:{" "}
                    {props.keystoreStatus.keyring_available ? "Available" : "Unavailable"}
                  </div>
                  {secMsg && <div class="small text-success">{secMsg}</div>}
                  {secErr && <div class="alert alert-danger">{secErr}</div>}
                  {props.keystoreStatus.mode === "os_keyring" ? (
                    <div class="inline-add">
                      <input type="password" value={newPass} onInput={(e) => setNewPass((e.target as HTMLInputElement).value)} placeholder="New master passphrase (8+ chars)" />
                      <button class="btn" type="button" onClick={() => void switchToPass()}>Switch to Passphrase</button>
                    </div>
                  ) : (
                    <div class="stack">
                      <div class="inline-add">
                        <input type="password" value={newPass} onInput={(e) => setNewPass((e.target as HTMLInputElement).value)} placeholder="New master passphrase (8+ chars)" />
                        <button
                          class="btn"
                          type="button"
                          onClick={async () => {
                            setSecErr(null);
                            setSecMsg(null);
                            try {
                              const st = await storeSwitchToPassphrase(newPass);
                              setNewPass("");
                              props.onKeystoreChange(st);
                              setSecMsg("Master passphrase updated.");
                            } catch (err) {
                              setSecErr(String(err));
                            }
                          }}
                        >
                          Change Passphrase
                        </button>
                      </div>
                      <div class="row-start">
                        <button class="btn" type="button" onClick={props.onLockNow}>Lock Keystore Now</button>
                        {props.keystoreStatus.keyring_available && (
                          <button class="btn" type="button" onClick={() => void switchToKeyring()}>Switch to OS Keyring</button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sync_global_presence} onChange={(e) => props.onUpdatePrefs({ sync_global_presence: (e.target as HTMLInputElement).checked })} />
                  <span>Sync global presence across all connected accounts</span>
                </label>

                {activeSecAccount && (
                  <div class="tofu-card">
                    <div class="tofu-title">Reachability & PQ Contact Cards</div>
                    {props.accounts.length > 1 && (
                      <label class="field">
                        <span>Account</span>
                        <select
                          value={activeSecAccount.accountKey}
                          onChange={(e) => setSelectedAccKey((e.target as HTMLSelectElement).value)}
                        >
                          {props.accounts.map((a) => (
                            <option key={a.accountKey} value={a.accountKey}>
                              {a.payload.username} @ {a.payload.server_name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label class="field">
                      <span>Who can reach you ({activeSecAccount.payload.username})</span>
                      <select
                        value={reachabilityMode}
                        onChange={(e) => {
                          const tier = (e.target as HTMLSelectElement).value as ReachabilityTier;
                          setReachabilityMode(tier);
                          void activeSecAccount.client
                            .setReachability(tier, { quarantineUnpeeredRequests: quarantineUnpeered })
                            .then(() => setContactMsg(`Reachability updated to ${tier}.`))
                            .catch((err: unknown) => setSecErr(String(err)));
                        }}
                      >
                        <option value="friends_only">Friends Only</option>
                        <option value="peered_servers">Peered Servers</option>
                        <option value="constellation_servers">Constellation Mesh</option>
                        <option value="message_requests">Message Requests</option>
                        <option value="contact_card_only">Contact Card Only</option>
                      </select>
                      <span class="hint">
                        Automatically syncs who can look up your keys, avatar, and WebFinger profile. Existing friends retain persistent leases.
                      </span>
                    </label>
                    <label class="checkbox-row">
                      <input
                        type="checkbox"
                        checked={quarantineUnpeered}
                        onChange={(e) => {
                          const checked = (e.target as HTMLInputElement).checked;
                          setQuarantineUnpeered(checked);
                          void activeSecAccount.client
                            .setReachability(reachabilityMode, { quarantineUnpeeredRequests: checked })
                            .then(() => setContactMsg("Request quarantine preference updated."))
                            .catch((err: unknown) => setSecErr(String(err)));
                        }}
                      />
                      <span>Quarantine cold requests from unpeered servers</span>
                    </label>
                    <div class="row-start">
                      <button
                        type="button"
                        class="btn"
                        onClick={() => {
                          setContactMsg(null);
                          void activeSecAccount.client
                            .createContactCard({
                              label: "Pager Contact Card",
                              maxUses: 1,
                              expiresInHours: 24,
                            })
                            .then((card) => {
                              const uri = String(
                                (card as { uri?: string; contact_card_uri?: string }).uri ??
                                  (card as { contact_card_uri?: string }).contact_card_uri ??
                                  "",
                              );
                              setContactCardUri(uri);
                              if (uri) void navigator.clipboard?.writeText(uri).catch(() => {});
                              setContactMsg(uri ? "Contact Card minted & copied." : "Contact Card created.");
                              return activeSecAccount.client.listContactCards();
                            })
                            .then((list) => {
                              if (Array.isArray(list)) setContactCards(list);
                            })
                            .catch((err: unknown) => setSecErr(String(err)));
                        }}
                      >
                        Mint Contact Card
                      </button>
                      {contactCardUri && (
                        <button
                          type="button"
                          class="btn"
                          onClick={() => {
                            void navigator.clipboard
                              ?.writeText(contactCardUri)
                              .then(() => setContactMsg("Contact Card copied."))
                              .catch(() => {});
                          }}
                        >
                          Copy URI
                        </button>
                      )}
                    </div>
                    {contactMsg && <div class="small text-success">{contactMsg}</div>}
                    {contactCardUri && <code class="small">{contactCardUri}</code>}
                    {contactCards.length > 0 && (
                      <div class="stack">
                        {contactCards.map((c) => {
                          const cid = String((c as { id?: string }).id ?? "");
                          const cUri = String(
                            (c as { uri?: string; contact_card_uri?: string }).uri ??
                              (c as { contact_card_uri?: string }).contact_card_uri ??
                              "",
                          );
                          return (
                            <div class="row-between" key={cid || cUri}>
                              <span class="small muted">
                                {(c as { label?: string }).label || "Contact Card"}
                              </span>
                              <div class="row-start">
                                {cUri && (
                                  <button
                                    type="button"
                                    class="btn"
                                    onClick={() => {
                                      void navigator.clipboard
                                        ?.writeText(cUri)
                                        .then(() => setContactMsg("Contact Card copied."))
                                        .catch(() => {});
                                    }}
                                  >
                                    Copy
                                  </button>
                                )}
                                {cid && (
                                  <button
                                    type="button"
                                    class="btn btn-danger"
                                    onClick={() => {
                                      void activeSecAccount.client
                                        .deleteContactCard(cid)
                                        .then(() => activeSecAccount.client.listContactCards())
                                        .then((list) => {
                                          if (Array.isArray(list)) setContactCards(list);
                                          setContactMsg("Contact Card revoked.");
                                        })
                                        .catch((err: unknown) => setSecErr(String(err)));
                                    }}
                                  >
                                    Revoke
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div class="tofu-title">Connected Accounts ({props.accounts.length})</div>
                {props.accounts.map((acc) => (
                  <div class="account-card" key={acc.accountKey}>
                    <div class="row-between">
                      <div>
                        <strong>{acc.payload.username}</strong> @ {acc.payload.server_name}
                        <div class="small muted">{acc.payload.server_url} · {acc.connection}</div>
                      </div>
                      <div class="row-start">
                        <select
                          class="presence-select"
                          aria-label={`Presence override for ${acc.payload.username}`}
                          value={acc.payload.presence_override ?? "global"}
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            props.onAccountPresenceOverride(
                              acc.accountKey,
                              val === "global" ? null : (val as PresenceStatus),
                            );
                          }}
                        >
                          <option value="global">Follow Global</option>
                          <option value="online">Online</option>
                          <option value="idle">Idle</option>
                          <option value="dnd">DND</option>
                        </select>
                        <button class="btn" onClick={() => props.onToggleAccount(acc.accountKey, !acc.enabled)}>
                          {acc.enabled ? "Disable" : "Enable"}
                        </button>
                        <button class="btn btn-danger" onClick={() => props.onRemoveAccount(acc.accountKey)}>
                          Remove
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
