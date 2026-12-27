import { useEffect, useState } from "preact/hooks";
import type { PresenceStatus } from "@campfire/sdk/browser";
import { storeSwitchToOsKeyring, storeSwitchToPassphrase } from "../sdk/storeClient";
import type { AccountRuntimeState } from "../services/accountManager";
import type { KeystoreStatus, PagerPreferences } from "../types";

type PrefTab = "appearance" | "tray" | "notifications" | "sounds" | "media" | "security";

interface Props {
  prefs: PagerPreferences;
  keystoreStatus: KeystoreStatus;
  accounts: AccountRuntimeState[];
  onUpdatePrefs: (patch: Partial<PagerPreferences>) => void;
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
  const [newPass, setNewPass] = useState("");
  const [secMsg, setSecMsg] = useState<string | null>(null);
  const [secErr, setSecErr] = useState<string | null>(null);

  useEffect(() => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    void navigator.mediaDevices.enumerateDevices().then((list) => {
      const ins = new Set(["Default"]);
      const outs = new Set(["Default"]);
      const cams = new Set(["Default"]);
      for (const d of list) {
        if (!d.label) continue;
        if (d.kind === "audioinput") ins.add(d.label);
        if (d.kind === "audiooutput") outs.add(d.label);
        if (d.kind === "videoinput") cams.add(d.label);
      }
      setAudioInputs([...ins]);
      setAudioOutputs([...outs]);
      setVideoInputs([...cams]);
    }).catch(() => {});
  }, []);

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
    <div class="modal-backdrop">
      <div class="panel-card modal-card modal-lg">
        <div class="modal-header">
          <h2 class="panel-title">Preferences</h2>
          <button class="icon-btn" onClick={props.onClose}>×</button>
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
                  <span>UI Scale ({Math.round(props.prefs.ui_scale * 100)}%)</span>
                  <input
                    type="range"
                    min="0.9"
                    max="1.5"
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
                  <input type="checkbox" checked={props.prefs.minimize_to_tray} onChange={(e) => props.onUpdatePrefs({ minimize_to_tray: (e.target as HTMLInputElement).checked })} />
                  <span>Keep minimized in the system tray</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.close_to_tray} onChange={(e) => props.onUpdatePrefs({ close_to_tray: (e.target as HTMLInputElement).checked })} />
                  <span>Closing main window hides to tray (keeps pop-outs & calls alive)</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.start_minimized} onChange={(e) => props.onUpdatePrefs({ start_minimized: (e.target as HTMLInputElement).checked })} />
                  <span>Start minimized</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.collapse_offline_group} onChange={(e) => props.onUpdatePrefs({ collapse_offline_group: (e.target as HTMLInputElement).checked })} />
                  <span>Collapse Offline category by default</span>
                </label>
                <label class="field">
                  <span>Double-click opens chat as</span>
                  <select
                    value={props.prefs.double_click_action}
                    onChange={(e) => props.onUpdatePrefs({ double_click_action: (e.target as HTMLSelectElement).value as PagerPreferences["double_click_action"] })}
                  >
                    <option value="open_tab">Tab inside main window</option>
                    <option value="pop_out">Independent pop-out window</option>
                  </select>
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
                <label class="field">
                  <span>Input Device (Microphone)</span>
                  <select value={props.prefs.input_device} onChange={(e) => props.onUpdatePrefs({ input_device: (e.target as HTMLSelectElement).value })}>
                    {audioInputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <label class="field">
                  <span>Output Device (Speakers)</span>
                  <select value={props.prefs.output_device} onChange={(e) => props.onUpdatePrefs({ output_device: (e.target as HTMLSelectElement).value })}>
                    {audioOutputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <label class="field">
                  <span>Video Device (Camera)</span>
                  <select value={props.prefs.video_device} onChange={(e) => props.onUpdatePrefs({ video_device: (e.target as HTMLSelectElement).value })}>
                    {videoInputs.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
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
                  {secMsg && <div class="small" style={{ color: "var(--success)" }}>{secMsg}</div>}
                  {secErr && <div class="alert alert-danger">{secErr}</div>}
                  {props.keystoreStatus.mode === "os_keyring" ? (
                    <div class="inline-add">
                      <input type="password" value={newPass} onInput={(e) => setNewPass((e.target as HTMLInputElement).value)} placeholder="New master passphrase (8+ chars)" />
                      <button class="btn" type="button" onClick={() => void switchToPass()}>Switch to Passphrase</button>
                    </div>
                  ) : (
                    <div class="row-start">
                      <button class="btn" type="button" onClick={props.onLockNow}>Lock Keystore Now</button>
                      {props.keystoreStatus.keyring_available && (
                        <button class="btn" type="button" onClick={() => void switchToKeyring()}>Switch to OS Keyring</button>
                      )}
                    </div>
                  )}
                </div>

                <label class="checkbox-row">
                  <input type="checkbox" checked={props.prefs.sync_global_presence} onChange={(e) => props.onUpdatePrefs({ sync_global_presence: (e.target as HTMLInputElement).checked })} />
                  <span>Sync global presence across all connected accounts</span>
                </label>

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
