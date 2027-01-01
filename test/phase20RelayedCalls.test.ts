import test from "node:test";
import assert from "node:assert/strict";
import { CallManager, filterTurnOnlyIceServers } from "../src/services/callManager.ts";

test("R3 pager filterTurnOnlyIceServers strips STUN and preserves TURN/TURNS credentials", () => {
  assert.deepEqual(filterTurnOnlyIceServers([{ urls: ["stun:s.example.test:3478"] }]), []);
  assert.deepEqual(
    filterTurnOnlyIceServers([
      {
        urls: ["stun:s.example.test:3478", "turn:t.example.test:3478", "turns:t.example.test:5349"],
        username: "exp:uid",
        credential: "hmac",
      },
    ]),
    [
      {
        urls: ["turn:t.example.test:3478", "turns:t.example.test:5349"],
        username: "exp:uid",
        credential: "hmac",
      },
    ],
  );
});

test("Pager CallManager enables E2EE before connect, zeroes MEK, and degrades gracefully on mic/cam error", async () => {
  const calls: string[] = [];
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const fakeRoom = {
    localParticipant: {
      identity: "me",
      name: "Me",
      isMicrophoneEnabled: true,
      trackPublications: new Map(),
      async setMicrophoneEnabled(enabled: boolean) {
        calls.push(`mic:${enabled}`);
        if (enabled) throw new Error("No mic");
      },
      async setCameraEnabled(enabled: boolean) {
        calls.push(`cam:${enabled}`);
        if (enabled) throw new Error("No camera");
      },
    },
    remoteParticipants: new Map(),
    on(event: string, listener: (...args: any[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
      return fakeRoom;
    },
    async setE2EEEnabled(enabled: boolean) {
      calls.push(`e2ee:${enabled}`);
    },
    async connect() {
      calls.push("connect");
    },
    async disconnect() {
      calls.push("disconnect");
    },
    async switchActiveDevice() {},
  };

  let capturedRoomOpts: Record<string, unknown> | undefined;
  const mgr = new CallManager({
    lkLoader: async () => ({
      isE2EESupported: () => true,
      ExternalE2EEKeyProvider: class {
        async setKey() {
          calls.push("setKey");
        }
      },
      Room: class {
        constructor(opts: Record<string, unknown>) {
          capturedRoomOpts = opts;
          return fakeRoom as any;
        }
      },
      RoomEvent: {
        ParticipantConnected: "pc",
        ParticipantDisconnected: "pd",
        TrackSubscribed: "ts",
        TrackUnsubscribed: "tu",
        TrackPublished: "tp",
        TrackUnpublished: "tup",
        TrackMuted: "tm",
        TrackUnmuted: "tum",
        LocalTrackPublished: "ltp",
        LocalTrackUnpublished: "ltup",
        Disconnected: "dc",
      },
    }),
    createWorker: () => ({ terminate() {} }) as unknown as Worker,
    invokeFn: (async () => 0) as any,
  });

  const mek = new Uint8Array(32).fill(0x7e);
  const fakeAcc = {
    accountKey: "acc1",
    payload: { server_url: "https://example.org", ca_pem: null },
    client: {
      joinDmCall: async () => ({
        livekit_url: "wss://example.org/lk",
        token: "jwt-1",
        mek,
        is_federated: false,
        relay_only: false,
      }),
      endDmCall: async () => {},
    },
  } as any;

  await mgr.joinCall(fakeAcc, "dm-1", "call-1", "Alice", true);

  const e2eeIdx = calls.indexOf("e2ee:true");
  const connectIdx = calls.indexOf("connect");
  assert.ok(e2eeIdx >= 0 && connectIdx >= 0);
  assert.ok(e2eeIdx < connectIdx, `Expected setE2EEEnabled(true) before connect, got ${calls.join(", ")}`);
  assert.ok(mek.every((b) => b === 0), "MEK must be zeroed in finally");

  assert.equal(capturedRoomOpts?.singlePeerConnection, false);
  const active = mgr.getActive();
  assert.ok(active);
  assert.equal(active.e2eeActive, true);
  assert.equal(active.micMuted, true);
  assert.equal(active.camEnabled, false);

  await mgr.leaveCall(fakeAcc);
  assert.equal(mgr.getActive(), null);
});

test("Pager CallManager ignores Disconnected emitted synchronously during failing room.connect", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  let disconnectCalls = 0;
  let terminateCalls = 0;
  const fakeRoom = {
    localParticipant: {
      identity: "me",
      name: "Me",
      isMicrophoneEnabled: true,
      trackPublications: new Map(),
      async setMicrophoneEnabled() {},
      async setCameraEnabled() {},
    },
    remoteParticipants: new Map(),
    on(event: string, listener: (...args: any[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
      return fakeRoom;
    },
    async setE2EEEnabled() {},
    async connect() {
      for (const fn of handlers.get("dc") ?? []) {
        fn();
      }
      throw new Error("could not establish signal connection: Websocket closed");
    },
    async disconnect() {
      disconnectCalls += 1;
    },
    async switchActiveDevice() {},
  };

  const mgr = new CallManager({
    lkLoader: async () => ({
      isE2EESupported: () => true,
      ExternalE2EEKeyProvider: class {
        async setKey() {}
      },
      Room: class {
        constructor() {
          return fakeRoom as any;
        }
      },
      RoomEvent: {
        ParticipantConnected: "pc",
        ParticipantDisconnected: "pd",
        TrackSubscribed: "ts",
        TrackUnsubscribed: "tu",
        TrackPublished: "tp",
        TrackUnpublished: "tup",
        TrackMuted: "tm",
        TrackUnmuted: "tum",
        LocalTrackPublished: "ltp",
        LocalTrackUnpublished: "ltup",
        Disconnected: "dc",
      },
    }),
    createWorker: () =>
      ({
        terminate() {
          terminateCalls += 1;
        },
      }) as unknown as Worker,
    invokeFn: (async () => 0) as any,
  });

  const fakeAcc = {
    accountKey: "acc1",
    payload: { server_url: "https://example.org", ca_pem: null },
    client: {
      joinDmCall: async () => ({
        livekit_url: "wss://example.org/lk",
        token: "jwt-1",
        mek: new Uint8Array(32).fill(0x42),
        is_federated: false,
        relay_only: false,
      }),
      endDmCall: async () => {},
    },
  } as any;

  await assert.rejects(
    () => mgr.joinCall(fakeAcc, "dm-1", "call-1", "Alice", false),
    /could not establish signal connection/i,
  );
  assert.equal(mgr.getActive(), null);
  assert.equal(disconnectCalls, 1);
  assert.equal(terminateCalls, 1);
});
