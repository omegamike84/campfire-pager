import assert from "node:assert/strict";
import test from "node:test";
import {
  CallManager,
  selectAudioTransportBackend,
  type NativeAudioEngineStatusDto,
  type NativeAudioEventDto,
} from "../src/services/callManager.ts";
import { DEFAULT_PREFERENCES } from "../src/types.ts";

test("Pager defaults prefer_native_audio to false and falls back safely to livekit-js", () => {
  assert.equal(DEFAULT_PREFERENCES.prefer_native_audio, false);

  const foundationStatus: NativeAudioEngineStatusDto = {
    ready_for_calls: false,
    sframe_supported: true,
    direct_ptt_gate: true,
    dsp_supported: true,
    transport_backend: "sframe-foundation-js-fallback",
    audio_backend: "pipewire",
    detected_libraries: [],
    notes: [],
  };
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: false }, foundationStatus),
    "livekit-js",
  );

  const readyStatus: NativeAudioEngineStatusDto = {
    ...foundationStatus,
    ready_for_calls: true,
  };
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: false }, readyStatus),
    "native-audio",
  );
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: true, hasVideo: true }, readyStatus),
    "livekit-js",
  );
  assert.equal(
    selectAudioTransportBackend({ preferNativeAudio: false, hasVideo: false }, readyStatus),
    "livekit-js",
  );
});

test("Pager CallManager routes audio-only calls natively and bypasses WebView livekit-client", async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  let channelRef: { onmessage: (msg: NativeAudioEventDto) => void } | null = null;
  let endedCall = false;

  const cm = new CallManager({
    lkLoader: async () => {
      throw new Error("WebView livekit-client must not load for native audio");
    },
    invokeFn: (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "media_native_audio_status") {
        return {
          ready_for_calls: true,
          sframe_supported: true,
          direct_ptt_gate: true,
          dsp_supported: true,
          transport_backend: "livekit-rust-sframe-v1",
          audio_backend: "pipewire",
          detected_libraries: [],
          notes: [],
        };
      }
      if (cmd === "media_native_audio_connect") {
        return {
          connected: true,
          e2ee_enabled: true,
          mic_enabled: true,
          local_identity: "alice",
          local_name: "Alice",
          backend: "livekit-rust-sframe-v1",
          session_id: "sess-p1",
          warnings: [],
        };
      }
      return undefined;
    }) as typeof import("@tauri-apps/api/core").invoke,
    createChannel: <T>() => {
      const ch = { onmessage: (_msg: T) => {} };
      channelRef = ch as unknown as { onmessage: (msg: NativeAudioEventDto) => void };
      return ch;
    },
  });

  const mek = new Uint8Array(32).fill(0x55);
  const fakeAcc = {
    accountKey: "acc1",
    payload: { server_url: "https://example.org", ca_pem: null },
    client: {
      joinDmCall: async () => ({
        livekit_url: "wss://lk.example.org/rtc",
        token: "header.payload.signature",
        mek,
        is_federated: false,
        relay_only: false,
      }),
      endDmCall: async () => {
        endedCall = true;
      },
    },
  } as unknown as Parameters<CallManager["joinCall"]>[0];

  await cm.joinCall(fakeAcc, "dm1", "call1", "Bob", false, { input: "Default", output: "Default" }, null, {
    preferNativeAudio: true,
  });

  assert.equal(cm.getActive()?.e2eeActive, true);
  assert.equal(cm.getActive()?.micMuted, false);
  assert.equal(mek.every((b) => b === 0), true);

  channelRef!.onmessage({
    type: "participant_snapshot",
    participants: [
      { identity: "alice", name: "Alice", is_local: true, muted: false, speaking: false, has_video: false, has_screen_share: false },
      { identity: "bob", name: "Bob", is_local: false, muted: true, speaking: false, has_video: false, has_screen_share: false },
    ],
  });
  assert.equal(cm.getActive()?.participants.length, 2);

  await cm.toggleMic();
  assert.equal(cm.getActive()?.micMuted, true);
  await cm.switchDevice("audioinput", "mic-2", "Headset Mic");
  await cm.switchDevice("audiooutput", "spk-2", "Headset Out");
  await cm.leaveCall(fakeAcc);

  assert.equal(cm.getActive(), null);
  assert.equal(endedCall, true);
  for (const expectedCmd of [
    "media_native_audio_status",
    "media_native_audio_connect",
    "media_native_audio_set_mic",
    "media_native_audio_set_input_device",
    "media_native_audio_set_output_device",
    "media_native_audio_disconnect",
  ]) {
    assert.ok(calls.some((c) => c.cmd === expectedCmd), `missing IPC call ${expectedCmd}`);
  }
});

test("Pager CallManager fails closed when relay_only lacks TURN server in native-audio mode", async () => {
  let connectInvoked = false;
  const cm = new CallManager({
    lkLoader: async () => {
      throw new Error("lkLoader must not be called");
    },
    invokeFn: (async (cmd: string) => {
      if (cmd === "media_native_audio_status") {
        return {
          ready_for_calls: true,
          sframe_supported: true,
          direct_ptt_gate: true,
          dsp_supported: true,
          transport_backend: "livekit-rust-sframe-v1",
          audio_backend: "pipewire",
          detected_libraries: [],
          notes: [],
        };
      }
      if (cmd === "media_native_audio_connect") connectInvoked = true;
      return undefined;
    }) as typeof import("@tauri-apps/api/core").invoke,
  });

  const fakeAcc = {
    accountKey: "acc1",
    payload: { server_url: "https://example.org", ca_pem: null },
    client: {
      joinDmCall: async () => ({
        livekit_url: "wss://lk.example.org/rtc",
        token: "header.payload.signature",
        mek: new Uint8Array(32).fill(9),
        is_federated: true,
        relay_only: true,
        relay_ice_servers: [{ urls: ["stun:stun.example.org:3478"] }],
      }),
    },
  } as unknown as Parameters<CallManager["joinCall"]>[0];

  await assert.rejects(
    () =>
      cm.joinCall(fakeAcc, "dm1", "call1", "Bob", false, undefined, null, {
        preferNativeAudio: true,
      }),
    /TURN\/TURNS/,
  );
  assert.equal(connectInvoked, false);
});
