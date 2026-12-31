import assert from "node:assert/strict";
import test from "node:test";
import { CallManager } from "../src/services/callManager.ts";

function makeFakeLiveKit(capturedOpts: Array<Record<string, unknown>>) {
  class FakeKeyProvider {
    async setKey() {}
  }
  class FakeRoom {
    localParticipant = {
      identity: "me",
      name: "Me",
      trackPublications: new Map(),
      async setMicrophoneEnabled() {},
      async setCameraEnabled() {},
    };
    remoteParticipants = new Map();
    constructor(opts: Record<string, unknown>) {
      capturedOpts.push(opts);
    }
    on() {}
    async setE2EEEnabled() {}
    async connect() {}
    async disconnect() {}
    async switchActiveDevice() {}
  }
  return {
    isE2EESupported: () => true,
    ExternalE2EEKeyProvider: FakeKeyProvider,
    Room: FakeRoom,
    RoomEvent: {
      ParticipantConnected: "participantConnected",
      ParticipantDisconnected: "participantDisconnected",
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      LocalTrackPublished: "localTrackPublished",
      Disconnected: "disconnected",
    },
  };
}

test("C-1 & NEW-3: Pager CallManager platform-gates LiveKit options and tracks preferredOutputDeviceId", async () => {
  for (const [platform, expectModern] of [
    ["windows", true],
    ["macos", true],
    ["linux", false],
  ] as const) {
    const opts: Array<Record<string, unknown>> = [];
    const manager = new CallManager({
      lkLoader: async () => makeFakeLiveKit(opts),
      createWorker: () => ({ terminate() {} }) as unknown as Worker,
      invokeFn: (async () => {}) as any,
      getPlatform: async () => platform,
    });
    const fakeAcc = {
      accountKey: "acc1",
      payload: { server_url: "https://cf.example", ca_pem: null },
      client: {
        joinDmCall: async () => ({
          livekit_url: "wss://lk.example",
          token: "tok",
          mek: new Uint8Array(32).fill(5),
        }),
        endDmCall: async () => {},
      },
    } as any;

    let latestState: any = null;
    manager.onChange((s) => {
      latestState = s;
    });

    await manager.joinCall(fakeAcc, "dm1", "call1", "Alice", false, new Uint8Array(32).fill(5));
    const pub = opts[0].publishDefaults as Record<string, unknown>;
    assert.equal(opts[0].adaptiveStream, false);
    assert.equal(opts[0].singlePeerConnection, false);
    assert.equal(opts[0].dynacast, expectModern);
    assert.equal(pub.simulcast, expectModern);
    assert.equal(pub.dtx, expectModern);
    assert.equal(pub.red, false);
    assert.equal(pub.backupCodec, false);

    await manager.switchDevice("audiooutput", "win-spk-9", "USB Headset");
    assert.equal(latestState?.preferredOutputDeviceId, "win-spk-9");
    await manager.leaveCall(fakeAcc);
  }
});
