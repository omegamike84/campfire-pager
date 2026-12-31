import { Channel, invoke } from "@tauri-apps/api/core";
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
  preferredOutputDeviceId?: string;
  participants: CallParticipantTile[];
}

export interface PreferredMediaDevices {
  input?: string;
  output?: string;
  video?: string;
}

export interface NativeAudioParticipantDto {
  identity: string;
  name: string;
  is_local: boolean;
  muted: boolean;
  speaking: boolean;
  has_video: boolean;
  has_screen_share: boolean;
}

export type NativeAudioEventDto =
  | { type: "participant_snapshot"; participants: NativeAudioParticipantDto[] }
  | { type: "active_speakers"; identities: string[] }
  | { type: "e2ee_state"; participant_identity: string; state: string }
  | { type: "mic_state"; enabled: boolean; speaking: boolean }
  | { type: "disconnected"; reason: string }
  | { type: "warning"; message: string }
  | { type: "error"; message: string };

export interface CallManagerDeps {
  lkLoader?: () => Promise<any>;
  createWorker?: () => Worker | null | Promise<Worker | null>;
  invokeFn?: typeof invoke;
  getPlatform?: () => Promise<string>;
  createChannel?: <T>() => { onmessage: (msg: T) => void };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export interface NativeAudioEngineStatusDto {
  ready_for_calls: boolean;
  sframe_supported: boolean;
  direct_ptt_gate: boolean;
  dsp_supported: boolean;
  transport_backend: string;
  audio_backend: string;
  detected_libraries: string[];
  notes: string[];
}

export function selectAudioTransportBackend(
  opts: { preferNativeAudio?: boolean; hasVideo?: boolean },
  status: NativeAudioEngineStatusDto | null | undefined,
): "native-audio" | "livekit-js" {
  if (
    opts.preferNativeAudio &&
    !opts.hasVideo &&
    status?.ready_for_calls === true &&
    status?.sframe_supported === true
  ) {
    return "native-audio";
  }
  return "livekit-js";
}

export function selectPreferredVideoCodec(
  platform: string,
  availableCodecs?: readonly string[],
): "h264" | "vp8" {
  const normPlatform = (platform || "").trim().toLowerCase();
  const normalized = (availableCodecs ?? [])
    .map((c) => c.trim().toLowerCase())
    .filter((c): c is "h264" | "vp8" => c === "h264" || c === "vp8");
  const hasList = normalized.length > 0;
  const preferH264 = normPlatform === "windows" || normPlatform === "macos";
  if (preferH264) {
    if (hasList && !normalized.includes("h264") && normalized.includes("vp8")) {
      return "vp8";
    }
    return "h264";
  }
  if (hasList && !normalized.includes("vp8") && normalized.includes("h264")) {
    return "h264";
  }
  return "vp8";
}

export class CallManager {
  private readonly lkLoader: () => Promise<any>;
  private readonly createWorkerFn: () => Worker | null | Promise<Worker | null>;
  private readonly invokeFn: typeof invoke;
  private readonly getPlatformFn: () => Promise<string>;
  private readonly createChannelFn: <T>() => { onmessage: (msg: T) => void };
  private room: Room | null = null;
  private worker: Worker | null = null;
  private proxyId: string | null = null;
  private active: ActiveCallState | null = null;
  private preferredOutput = "Default";
  private cleaningUp = false;
  private nativeAudioActive = false;
  private nativeHandoff: {
    acc: AccountRuntimeState;
    dmId: string;
    callId: string;
    title: string;
    preferredDevices?: PreferredMediaDevices;
    federatedJoin?: FederatedCallJoinInfo | null;
  } | null = null;
  private listeners = new Set<(state: ActiveCallState | null) => void>();

  constructor(deps: CallManagerDeps = {}) {
    this.lkLoader = deps.lkLoader ?? (() => import("livekit-client"));
    this.createChannelFn =
      deps.createChannel ?? (<T>() => new Channel<T>() as unknown as { onmessage: (msg: T) => void });
    this.createWorkerFn =
      deps.createWorker ??
      (async () => {
        if (typeof Worker === "undefined") return null;
        const mod = await import("livekit-client/e2ee-worker?worker");
        const WorkerCtor = mod.default;
        return new WorkerCtor();
      });
    this.invokeFn = deps.invokeFn ?? invoke;
    this.getPlatformFn =
      deps.getPlatform ??
      (async () => {
        if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
          try {
            const caps = (await this.invokeFn("media_native_capabilities")) as {
              platform?: string;
            } | null;
            return String(caps?.platform || "linux").toLowerCase();
          } catch {
            return "linux";
          }
        }
        return "linux";
      });
  }

  private async applyOutputDevice(labelOrId?: string): Promise<void> {
    if (!labelOrId) return;
    this.preferredOutput = labelOrId;
    let resolvedId = labelOrId;
    if (labelOrId !== "Default" && typeof navigator !== "undefined" && navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const match = devices.find((d) => d.kind === "audiooutput" && (d.label === labelOrId || d.deviceId === labelOrId));
      if (match?.deviceId) {
        resolvedId = match.deviceId;
        if (this.room) {
          await this.room.switchActiveDevice("audiooutput", match.deviceId).catch(() => {});
        }
      }
    }
    if (this.active) {
      this.active.preferredOutputDeviceId = resolvedId;
      this.emit();
    }
    await this.invokeFn("media_apply_output_device", { labelOrId }).catch(() => {});
  }

  private applyBrowserOutputDevice(labelOrId?: string): void {
    const target = labelOrId ?? this.preferredOutput;
    if (!target || target === "Default" || !this.room) return;
    if (typeof navigator !== "undefined" && navigator.mediaDevices?.enumerateDevices) {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((devices) => {
          const match = devices.find(
            (d) => d.kind === "audiooutput" && (d.label === target || d.deviceId === target),
          );
          if (match?.deviceId && this.room) {
            return this.room.switchActiveDevice("audiooutput", match.deviceId);
          }
          return undefined;
        })
        .catch(() => {});
    }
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
    options?: { preferNativeAudio?: boolean },
  ): Promise<void> {
    await this.leaveCall(acc);

    // Try native Rust LiveKit + SFrame audio engine for audio-only calls when opted in.
    let nativeStatus: NativeAudioEngineStatusDto | null = null;
    if (options?.preferNativeAudio && !isVideo) {
      nativeStatus = await this.invokeFn<NativeAudioEngineStatusDto>("media_native_audio_status").catch(
        () => null,
      );
    }
    const useNative =
      selectAudioTransportBackend(
        { preferNativeAudio: options?.preferNativeAudio, hasVideo: isVideo },
        nativeStatus,
      ) === "native-audio";

    if (useNative) {
      const joined = await acc.client.joinDmCall(dmId, {
        federatedJoin: federatedJoin ?? undefined,
      });
      const mek = joined.mek;
      const mekCopy = new Uint8Array(mek instanceof Uint8Array ? mek.byteLength : 0);
      try {
        if (!mek || mek.byteLength !== 32) {
          throw new Error("Missing 32-byte SFrame MEK; refusing unencrypted media call.");
        }
        let relayServers: Array<{ urls: string[]; username?: string; credential?: string }> | undefined;
        if (joined.relay_only) {
          const turnOnly = filterTurnOnlyIceServers(joined.relay_ice_servers);
          if (turnOnly.length === 0) {
            throw new Error(
              "Relayed federated call requires a TURN/TURNS relay server to protect your IP. Refusing direct connection.",
            );
          }
          relayServers = turnOnly.map((entry) => ({
            urls: Array.isArray(entry.urls) ? entry.urls : [entry.urls],
            ...(entry.username ? { username: entry.username } : {}),
            ...(entry.credential ? { credential: entry.credential } : {}),
          }));
        }

        let connectUrl = joined.livekit_url;
        if (acc.payload.ca_pem && (!joined.is_federated || joined.relay_only)) {
          const proxied = await this.invokeFn<{ proxy_id: string; local_ws_url: string }>("proxy_start_wss", {
            targetWssUrl: joined.livekit_url,
            serverUrl: acc.payload.server_url,
          });
          this.proxyId = proxied.proxy_id;
          connectUrl = proxied.local_ws_url;
        }

        mekCopy.set(mek);
        const mekB64 = bytesToBase64(mekCopy);
        mekCopy.fill(0);
        mek.fill(0);

        const onEvent = this.createChannelFn<NativeAudioEventDto>();
        onEvent.onmessage = (ev: NativeAudioEventDto) => {
          if (!this.nativeAudioActive || !this.active) return;
          if (ev.type === "participant_snapshot") {
            this.active.participants = ev.participants.map((p) => ({
              identity: p.identity,
              name: p.name || p.identity,
              isLocal: p.is_local,
              muted: p.muted,
              videoTrack: null,
              audioTrack: null,
            }));
            this.emit();
          } else if (ev.type === "mic_state") {
            this.active.micMuted = !ev.enabled;
            this.emit();
          } else if (ev.type === "disconnected" || ev.type === "error") {
            void this.cleanupResources();
            this.active = null;
            this.emit();
          }
        };

        const res = await this.invokeFn<{
          connected: boolean;
          e2ee_enabled: boolean;
          mic_enabled: boolean;
        }>("media_native_audio_connect", {
          params: {
            livekit_url: connectUrl,
            token: joined.token,
            mek_b64: mekB64,
            server_url: acc.payload.server_url,
            start_mic_enabled: true,
            input_device: preferredDevices?.input,
            output_device: preferredDevices?.output,
            relay_only: Boolean(joined.relay_only),
            relay_ice_servers: relayServers,
          },
          onEvent,
        });

        if (!res?.connected || !res?.e2ee_enabled) {
          throw new Error("Native audio engine refused connection without confirmed SFrame E2EE.");
        }

        this.preferredOutput = preferredDevices?.output || "Default";
        this.nativeAudioActive = true;
        this.nativeHandoff = {
          acc,
          dmId,
          callId,
          title,
          preferredDevices,
          federatedJoin,
        };
        this.active = {
          accountKey: acc.accountKey,
          dmId,
          callId,
          title,
          isVideo: false,
          e2eeActive: true,
          micMuted: !res.mic_enabled,
          camEnabled: false,
          preferredOutputDeviceId: this.preferredOutput,
          participants: [],
        };
        this.emit();
        return;
      } catch (err) {
        await this.cleanupResources();
        this.active = null;
        this.emit();
        throw err;
      } finally {
        mekCopy.fill(0);
        if (mek instanceof Uint8Array) {
          mek.fill(0);
        }
      }
    }

    // Lazy-load livekit-client only when placing/accepting a call to minimize startup bundle & RSS.
    const lk = await this.lkLoader();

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
    const mekCopy = new Uint8Array(mek instanceof Uint8Array ? mek.byteLength : 0);
    try {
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

      let connectUrl = joined.livekit_url;
      if (acc.payload.ca_pem && (!joined.is_federated || joined.relay_only)) {
        const proxied = await this.invokeFn<{ proxy_id: string; local_ws_url: string }>("proxy_start_wss", {
          targetWssUrl: joined.livekit_url,
          serverUrl: acc.payload.server_url,
        });
        this.proxyId = proxied.proxy_id;
        connectUrl = proxied.local_ws_url;
      }

      let worker: Worker | null = null;
      try {
        worker = await this.createWorkerFn();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to start SFrame encryption worker (${detail}). Refusing unencrypted media call.`);
      }
      if (!worker) {
        throw new Error("SFrame encryption worker is unavailable in this runtime. Refusing unencrypted media call.");
      }
      this.worker = worker;
      if (typeof worker.addEventListener === "function") {
        worker.addEventListener("error", () => {
          if (this.cleaningUp || this.worker !== worker) return;
          void this.leaveCall(acc);
        });
      }

      const keyProvider = new lk.ExternalE2EEKeyProvider();
      mekCopy.set(mek);
      await keyProvider.setKey(mekCopy.buffer);
      mekCopy.fill(0);
      mek.fill(0);

      const platform = (await this.getPlatformFn()).toLowerCase();
      const enableModernWebRtc = platform === "windows" || platform === "macos";
      const preferredVideoCodec = selectPreferredVideoCodec(platform);
      const room = new lk.Room({
        e2ee: { keyProvider, worker },
        adaptiveStream: false,
        dynacast: enableModernWebRtc,
        singlePeerConnection: false,
        publishDefaults: {
          simulcast: enableModernWebRtc,
          backupCodec: false,
          videoCodec: preferredVideoCodec,
          dtx: enableModernWebRtc,
          red: false,
        },
        ...(relayRtcConfig ? { rtcConfig: relayRtcConfig } : {}),
      });
      this.room = room;

      room.on(lk.RoomEvent.ParticipantConnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.ParticipantDisconnected, () => this.syncParticipants());
      room.on(lk.RoomEvent.TrackSubscribed, (track: { kind?: string }) => {
        this.syncParticipants();
        if (track?.kind === "audio" && this.preferredOutput && this.preferredOutput !== "Default") {
          this.applyBrowserOutputDevice(this.preferredOutput);
        }
      });
      room.on(lk.RoomEvent.TrackUnsubscribed, () => this.syncParticipants());
      if (lk.RoomEvent.TrackPublished) {
        room.on(lk.RoomEvent.TrackPublished, () => this.syncParticipants());
      }
      if (lk.RoomEvent.TrackUnpublished) {
        room.on(lk.RoomEvent.TrackUnpublished, () => this.syncParticipants());
      }
      if (lk.RoomEvent.TrackMuted) {
        room.on(lk.RoomEvent.TrackMuted, () => this.syncParticipants());
      }
      if (lk.RoomEvent.TrackUnmuted) {
        room.on(lk.RoomEvent.TrackUnmuted, () => this.syncParticipants());
      }
      room.on(lk.RoomEvent.LocalTrackPublished, () => this.syncParticipants());
      if (lk.RoomEvent.LocalTrackUnpublished) {
        room.on(lk.RoomEvent.LocalTrackUnpublished, () => this.syncParticipants());
      }
      // Ignore Disconnected emitted synchronously by CoreRoom.connect() on failure
      // so the catch block owns resource teardown without racing cleanupResources.
      let connectCompleted = false;
      room.on(lk.RoomEvent.Disconnected, () => {
        if (!connectCompleted || this.cleaningUp || this.room !== room) return;
        void this.cleanupResources();
        this.active = null;
        this.emit();
      });

      // Enable SFrame E2EE BEFORE connecting so initial transceivers are armed with frame cryptors.
      await room.setE2EEEnabled(true);
      if (relayRtcConfig) {
        await room.connect(connectUrl, joined.token, { rtcConfig: relayRtcConfig });
      } else {
        await room.connect(connectUrl, joined.token);
      }
      connectCompleted = true;

      this.preferredOutput = preferredDevices?.output || "Default";
      if (preferredDevices && typeof navigator !== "undefined" && navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        const applyByLabel = async (kind: MediaDeviceKind, label?: string) => {
          if (!label || label === "Default") return;
          const match = devices.find(
            (d) => d.kind === kind && (d.label === label || d.deviceId === label),
          );
          if (match?.deviceId) {
            await room.switchActiveDevice(kind, match.deviceId).catch(() => {});
          }
        };
        await applyByLabel("audioinput", preferredDevices.input);
        await applyByLabel("videoinput", preferredDevices.video);
      }
      if (this.preferredOutput && this.preferredOutput !== "Default") {
        void this.applyOutputDevice(this.preferredOutput);
      }

      let micMuted = false;
      try {
        await room.localParticipant.setMicrophoneEnabled(true);
      } catch {
        micMuted = true;
      }
      let camEnabled = isVideo;
      if (isVideo) {
        try {
          await room.localParticipant.setCameraEnabled(true);
        } catch {
          camEnabled = false;
        }
      }

      this.active = {
        accountKey: acc.accountKey,
        dmId,
        callId,
        title,
        isVideo,
        e2eeActive: true,
        micMuted,
        camEnabled,
        participants: [],
      };
      this.syncParticipants();
    } catch (err) {
      await this.cleanupResources();
      this.active = null;
      this.emit();
      throw err;
    } finally {
      mekCopy.fill(0);
      if (mek instanceof Uint8Array) {
        mek.fill(0);
      }
    }
  }

  async switchDevice(kind: "audioinput" | "audiooutput" | "videoinput", deviceId: string, label?: string): Promise<void> {
    if (!deviceId) return;
    if (this.nativeAudioActive && (kind === "audioinput" || kind === "audiooutput")) {
      const target = label || deviceId;
      if (kind === "audiooutput") {
        this.preferredOutput = target;
        if (this.active) {
          this.active.preferredOutputDeviceId = deviceId;
          this.emit();
        }
        await this.invokeFn("media_native_audio_set_output_device", {
          device: target === "Default" ? null : target,
        }).catch(() => {});
        await this.invokeFn("media_apply_output_device", { labelOrId: target }).catch(() => {});
      } else {
        await this.invokeFn("media_native_audio_set_input_device", {
          device: target === "Default" ? null : target,
        }).catch(() => {});
      }
      return;
    }
    if (kind === "audiooutput") {
      this.preferredOutput = label || deviceId;
      if (this.active) {
        this.active.preferredOutputDeviceId = deviceId;
        this.emit();
      }
      if (this.room) {
        await this.room.switchActiveDevice("audiooutput", deviceId).catch(() => {});
      }
      await this.invokeFn("media_apply_output_device", { labelOrId: label || deviceId }).catch(() => {});
      return;
    }
    if (!this.room) return;
    await this.room.switchActiveDevice(kind, deviceId);
  }

  async toggleMic(): Promise<void> {
    if (!this.active) return;
    if (this.nativeAudioActive) {
      const nextMuted = !this.active.micMuted;
      await this.invokeFn("media_native_audio_set_mic", { enabled: !nextMuted });
      this.active.micMuted = nextMuted;
      this.emit();
      return;
    }
    if (!this.room) return;
    const nextMuted = !this.active.micMuted;
    await this.room.localParticipant.setMicrophoneEnabled(!nextMuted);
    this.active.micMuted = nextMuted;
    this.syncParticipants();
  }

  async toggleCamera(): Promise<void> {
    if (!this.active) return;
    if (this.nativeAudioActive && this.nativeHandoff) {
      // Hand off smoothly to WebView JS transport when enabling camera mid-call.
      const h = this.nativeHandoff;
      await this.cleanupResources();
      this.active = null;
      await this.joinCall(
        h.acc,
        h.dmId,
        h.callId,
        h.title,
        true,
        h.preferredDevices,
        h.federatedJoin,
        { preferNativeAudio: false },
      );
      return;
    }
    if (!this.room) return;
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
    if (this.cleaningUp) return;
    this.cleaningUp = true;
    try {
      if (this.nativeAudioActive) {
        this.nativeAudioActive = false;
        this.nativeHandoff = null;
        await this.invokeFn("media_native_audio_disconnect").catch(() => {});
      }
      if (this.room) {
        const r = this.room;
        this.room = null;
        try {
          await r.disconnect();
        } catch {
          // ignore
        }
      }
      if (this.worker) {
        const w = this.worker;
        this.worker = null;
        try {
          w.terminate();
        } catch {
          // ignore
        }
      }
      if (this.proxyId) {
        const pid = this.proxyId;
        this.proxyId = null;
        await this.invokeFn("proxy_stop_wss", { proxyId: pid }).catch(() => {});
      }
    } finally {
      this.cleaningUp = false;
    }
  }
}
