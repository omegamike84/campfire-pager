import assert from "node:assert/strict";
import test from "node:test";
import { CallManager, selectPreferredVideoCodec } from "../src/services/callManager.ts";

test("pager selectPreferredVideoCodec selects h264 on win/mac, vp8 on linux, never av1", () => {
  assert.equal(selectPreferredVideoCodec("windows"), "h264");
  assert.equal(selectPreferredVideoCodec("macos"), "h264");
  assert.equal(selectPreferredVideoCodec("linux"), "vp8");
  assert.equal(selectPreferredVideoCodec("linux", ["av1"]), "vp8");
  assert.equal(selectPreferredVideoCodec("linux", ["h264", "av1"]), "h264");
  assert.equal(selectPreferredVideoCodec("windows", ["vp8", "av1"]), "vp8");
});

test("pager joinCall passes publishDefaults.videoCodec and does not poll media_apply_output_device on TrackSubscribed", async () => {
  let capturedRoomOpts: Record<string, unknown> | null = null;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

  class FakeRoom {
    localParticipant = {
      identity: "me",
      name: "Me",
      isMicrophoneEnabled: true,
      trackPublications: new Map(),
      setMicrophoneEnabled: async () => {},
      setCameraEnabled: async () => {},
    };
    remoteParticipants = new Map();
    constructor(opts: Record<string, unknown>) {
      capturedRoomOpts = opts;
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    }
    async setE2EEEnabled() {}
    async connect() {}
    async disconnect() {}
    async switchActiveDevice() {}
  }

  const fakeLk = {
    Room: FakeRoom,
    RoomEvent: {
      ParticipantConnected: "participantConnected",
      ParticipantDisconnected: "participantDisconnected",
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      LocalTrackPublished: "localTrackPublished",
      Disconnected: "disconnected",
    },
    ExternalE2EEKeyProvider: class {
      async setKey() {}
    },
    isE2EESupported: () => true,
  };

  const cm = new CallManager({
    lkLoader: async () => fakeLk as never,
    getPlatform: async () => "linux",
    createWorker: async () => ({ terminate() {}, addEventListener() {} } as unknown as Worker),
    invokeFn: async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      return 0 as never;
    },
  });

  const acc = {
    accountKey: "acc1",
    payload: { server_url: "https://cf.example.org", ca_pem: null },
    client: {
      joinDmCall: async () => ({
        livekit_url: "wss://lk.example.org",
        token: "tok",
        mek: new Uint8Array(32).fill(5),
        is_federated: false,
        relay_only: false,
      }),
      endDmCall: async () => {},
    },
  } as never;

  await cm.joinCall(acc, "dm1", "call1", "Alice", false, { output: "usb-headset" });

  const pubDefaults = (capturedRoomOpts as { publishDefaults?: Record<string, unknown> } | null)?.publishDefaults;
  assert.equal(pubDefaults?.videoCodec, "vp8");
  assert.equal(pubDefaults?.backupCodec, false);

  const initialApplies = invokeCalls.filter((c) => c.cmd === "media_apply_output_device").length;
  assert.equal(initialApplies, 1);

  for (const fn of listeners.get("trackSubscribed") ?? []) {
    fn({ kind: "audio" });
  }
  await new Promise((r) => setTimeout(r, 600));
  const afterApplies = invokeCalls.filter((c) => c.cmd === "media_apply_output_device").length;
  assert.equal(afterApplies, 1);

  await cm.leaveCall(acc);
});
