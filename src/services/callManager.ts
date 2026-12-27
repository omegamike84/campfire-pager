import { invoke } from "@tauri-apps/api/core";
import type { LocalParticipant, RemoteParticipant, Room } from "livekit-client";
import type { AccountRuntimeState } from "./accountManager";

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
  private listeners = new Set<(state: ActiveCallState | null) => void>();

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
  ): Promise<void> {
    await this.leaveCall(acc);

    // Lazy-load livekit-client only when placing/accepting a call to minimize startup bundle & RSS.
    const lk = await import("livekit-client");

    // Fail-closed: refuse unencrypted calls when SFrame E2EE is unavailable.
    if (!lk.isE2EESupported()) {
      throw new Error(
        "WebView does not support SFrame E2EE (RTCRtpScriptTransform). Refusing unencrypted media call.",
      );
    }

    const joined = await acc.client.joinDmCall(dmId);
    const mek = joined.mek;
    if (!mek || mek.byteLength !== 32) {
      throw new Error("Missing 32-byte SFrame MEK; refusing unencrypted media call.");
    }

    try {
      let connectUrl = joined.livekit_url;
      if (acc.payload.ca_pem) {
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
      });
      this.room = room;

      room.on(lk.RoomEvent.ParticipantConnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.ParticipantDisconnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.TrackSubscribed, () => this.syncParticipants());
      room.on(lk.RoomEvent.TrackUnsubscribed, () => this.syncParticipants());
      room.on(lk.RoomEvent.LocalTrackPublished, () => this.syncParticipants());
      room.on(lk.RoomEvent.Disconnected, () => {
        void this.cleanupResources();
        this.active = null;
        this.emit();
      });

      await room.connect(connectUrl, joined.token);
      await room.setE2EEEnabled(true);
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
        await applyByLabel("audiooutput", preferredDevices.output);
        await applyByLabel("videoinput", preferredDevices.video);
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

  async switchDevice(kind: "audioinput" | "audiooutput" | "videoinput", deviceId: string): Promise<void> {
    if (!this.room || !deviceId) return;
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
