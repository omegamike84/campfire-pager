import { invoke } from "@tauri-apps/api/core";
import type { FederatedCallJoinInfo } from "@campfire/sdk/browser";
import type { LocalParticipant, RemoteParticipant, Room } from "livekit-client";
import type { AccountRuntimeState } from "./accountManager";

export function filterTurnOnlyIceServers(
  servers: ReadonlyArray<{ urls?: string | string[]; username?: string | null; credential?: string | null }> | null | undefined,
): RTCIceServer[] {
  if (!Array.isArray(servers)) return [];
  const out: RTCIceServer[] = [];
  for (const entry of servers) {
    if (!entry || !entry.urls) continue;
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const turnUrls = rawUrls
      .map((u: unknown) => String(u ?? "").trim())
      .filter((u: string) => /^turns?:/i.test(u));
    if (turnUrls.length === 0) continue;
    const item: RTCIceServer = { urls: turnUrls };
    if (entry.username) item.username = String(entry.username);
    if (entry.credential) item.credential = String(entry.credential);
    out.push(item);
  }
  return out;
}

export interface CallParticipantTile {
  identity: string;
  name: string;
  isLocal: boolean;
  videoTrack?: MediaStreamTrack | null;
  audioTrack?: MediaStreamTrack | null;
  muted: boolean;
}

export interface ActiveCallState {
  accountKey: string;
  dmId: string;
  callId: string;
  title: string;
  isVideo: boolean;
  e2eeActive: boolean;
  micMuted: boolean;
  camEnabled: boolean;
  participants: CallParticipantTile[];
}

export interface PreferredMediaDevices {
  input?: string;
  output?: string;
  video?: string;
}

export class CallManager {
  private room: Room | null = null;
  private worker: Worker | null = null;
  private proxyId: string | null = null;
  private active: ActiveCallState | null = null;
  private preferredOutput = "Default";
  private outputRouteTimer: number | null = null;
  private listeners = new Set<(state: ActiveCallState | null) => void>();

  private async applyOutputDevice(labelOrId?: string): Promise<void> {
    if (!labelOrId) return;
    this.preferredOutput = labelOrId;
    if (this.room && labelOrId !== "Default" && navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const match = devices.find((d) => d.kind === "audiooutput" && (d.label === labelOrId || d.deviceId === labelOrId));
      if (match?.deviceId) {
        await this.room.switchActiveDevice("audiooutput", match.deviceId).catch(() => {});
      }
    }
    await invoke("media_apply_output_device", { labelOrId }).catch(() => {});
  }

  private scheduleOutputRoute(labelOrId?: string): void {
    const target = labelOrId ?? this.preferredOutput;
    void this.applyOutputDevice(target);
    if (this.outputRouteTimer !== null) window.clearTimeout(this.outputRouteTimer);
    this.outputRouteTimer = window.setTimeout(() => {
      this.outputRouteTimer = null;
      void this.applyOutputDevice(this.preferredOutput);
    }, 450);
  }

  onChange(fn: (state: ActiveCallState | null) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.active ? { ...this.active } : null);
  }

  getActive(): ActiveCallState | null {
    return this.active;
  }

  private syncParticipants(): void {
    if (!this.room || !this.active) return;
    const tiles: CallParticipantTile[] = [];
    const collect = (p: LocalParticipant | RemoteParticipant, isLocal: boolean) => {
      let videoTrack: MediaStreamTrack | null = null;
      let audioTrack: MediaStreamTrack | null = null;
      for (const pub of p.trackPublications.values()) {
        const mst = pub.track?.mediaStreamTrack ?? null;
        if (pub.kind === "video" && mst) videoTrack = mst;
        if (pub.kind === "audio" && mst && !isLocal) audioTrack = mst;
      }
      tiles.push({
        identity: p.identity,
        name: p.name || p.identity,
        isLocal,
        videoTrack,
        audioTrack,
        muted: !p.isMicrophoneEnabled,
      });
    };
    collect(this.room.localParticipant, true);
    for (const rp of this.room.remoteParticipants.values()) {
      collect(rp, false);
    }
    this.active.participants = tiles;
    this.emit();
  }

  async joinCall(
    acc: AccountRuntimeState,
    dmId: string,
    callId: string,
    title: string,
    isVideo: boolean,
    preferredDevices?: PreferredMediaDevices,
    federatedJoin?: FederatedCallJoinInfo | null,
  ): Promise<void> {
    await this.leaveCall(acc);

    // Lazy-load livekit-client only when placing/accepting a call to minimize startup bundle & RSS.
    const lk = await import("livekit-client");

    // Fail-closed: refuse unencrypted calls when SFrame E2EE is unavailable.
    if (!lk.isE2EESupported()) {
      throw new Error(
        "WebView does not support SFrame E2EE (RTCRtpScriptTransform / Encoded Insertable Streams). Refusing unencrypted media call.",
      );
    }

    const joined = await acc.client.joinDmCall(dmId, {
      federatedJoin: federatedJoin ?? undefined,
    });
    const mek = joined.mek;
    if (!mek || mek.byteLength !== 32) {
      throw new Error("Missing 32-byte SFrame MEK; refusing unencrypted media call.");
    }
    let relayRtcConfig: RTCConfiguration | undefined;
    if (joined.relay_only) {
      const turnOnly = filterTurnOnlyIceServers(joined.relay_ice_servers);
      if (turnOnly.length === 0) {
        throw new Error(
          "Relayed federated call requires a TURN/TURNS relay server to protect your IP. Refusing direct connection.",
        );
      }
      relayRtcConfig = {
        iceTransportPolicy: "relay",
        iceServers: turnOnly,
      };
    }

    try {
      let connectUrl = joined.livekit_url;
      if (acc.payload.ca_pem && (!joined.is_federated || joined.relay_only)) {
        const proxied = await invoke<{ proxy_id: string; local_ws_url: string }>("proxy_start_wss", {
          targetWssUrl: joined.livekit_url,
          serverUrl: acc.payload.server_url,
        });
        this.proxyId = proxied.proxy_id;
        connectUrl = proxied.local_ws_url;
      }

      const keyProvider = new lk.ExternalE2EEKeyProvider();
      const mekCopy = new Uint8Array(mek.byteLength);
      mekCopy.set(mek);
      await keyProvider.setKey(mekCopy.buffer);
      mekCopy.fill(0);

      const worker = new Worker(
        new URL("livekit-client/e2ee-worker", import.meta.url),
        { type: "module" },
      );
      this.worker = worker;

      const room = new lk.Room({
        e2ee: { keyProvider, worker },
        adaptiveStream: isVideo,
        ...(relayRtcConfig ? { rtcConfig: relayRtcConfig } : {}),
      });
      this.room = room;

      room.on(lk.RoomEvent.ParticipantConnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.ParticipantDisconnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.TrackSubscribed, (track) => {
        this.syncParticipants();
        if (track.kind === "audio" && this.preferredOutput && this.preferredOutput !== "Default") {
          this.scheduleOutputRoute(this.preferredOutput);
        }
      });
      room.on(lk.RoomEvent.TrackUnsubscribed, () => this.syncParticipants());
      room.on(lk.RoomEvent.LocalTrackPublished, () => this.syncParticipants());
      room.on(lk.RoomEvent.Disconnected, () => {
        void this.cleanupResources();
        this.active = null;
        this.emit();
      });

      if (relayRtcConfig) {
        await room.connect(connectUrl, joined.token, { rtcConfig: relayRtcConfig });
      } else {
        await room.connect(connectUrl, joined.token);
      }
      await room.setE2EEEnabled(true);
      this.preferredOutput = preferredDevices?.output || "Default";
      if (preferredDevices && navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        const applyByLabel = async (kind: MediaDeviceKind, label?: string) => {
          if (!label || label === "Default") return;
          const match = devices.find((d) => d.kind === kind && d.label === label);
          if (match?.deviceId) {
            await room.switchActiveDevice(kind, match.deviceId).catch(() => {});
          }
        };
        await applyByLabel("audioinput", preferredDevices.input);
        await applyByLabel("videoinput", preferredDevices.video);
      }
      if (this.preferredOutput && this.preferredOutput !== "Default") {
        this.scheduleOutputRoute(this.preferredOutput);
      }
      await room.localParticipant.setMicrophoneEnabled(true);
      if (isVideo) {
        await room.localParticipant.setCameraEnabled(true);
      }

      this.active = {
        accountKey: acc.accountKey,
        dmId,
        callId,
        title,
        isVideo,
        e2eeActive: true,
        micMuted: false,
        camEnabled: isVideo,
        participants: [],
      };
      this.syncParticipants();
    } catch (err) {
      await this.cleanupResources();
      this.active = null;
      this.emit();
      throw err;
    }
  }

  async switchDevice(kind: "audioinput" | "audiooutput" | "videoinput", deviceId: string, label?: string): Promise<void> {
    if (!deviceId) return;
    if (kind === "audiooutput") {
      this.preferredOutput = label || deviceId;
      if (this.room) {
        await this.room.switchActiveDevice("audiooutput", deviceId).catch(() => {});
      }
      await invoke("media_apply_output_device", { labelOrId: label || deviceId }).catch(() => {});
      return;
    }
    if (!this.room) return;
    await this.room.switchActiveDevice(kind, deviceId);
  }

  async toggleMic(): Promise<void> {
    if (!this.room || !this.active) return;
    const nextMuted = !this.active.micMuted;
    await this.room.localParticipant.setMicrophoneEnabled(!nextMuted);
    this.active.micMuted = nextMuted;
    this.syncParticipants();
  }

  async toggleCamera(): Promise<void> {
    if (!this.room || !this.active) return;
    const nextCam = !this.active.camEnabled;
    await this.room.localParticipant.setCameraEnabled(nextCam);
    this.active.camEnabled = nextCam;
    this.syncParticipants();
  }

  async leaveCall(acc?: AccountRuntimeState): Promise<void> {
    const prev = this.active;
    await this.cleanupResources();
    this.active = null;
    this.emit();
    if (prev && acc) {
      await acc.client.endDmCall(prev.dmId, prev.callId).catch(() => {});
    }
  }

  private async cleanupResources(): Promise<void> {
    if (this.outputRouteTimer !== null) {
      window.clearTimeout(this.outputRouteTimer);
      this.outputRouteTimer = null;
    }
    if (this.room) {
      try {
        await this.room.disconnect();
      } catch {
        // ignore
      }
      this.room = null;
    }
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    if (this.proxyId) {
      const pid = this.proxyId;
      this.proxyId = null;
      await invoke("proxy_stop_wss", { proxyId: pid }).catch(() => {});
    }
  }
}
