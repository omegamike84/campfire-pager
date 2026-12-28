import assert from "node:assert/strict";
import test from "node:test";
import { b64Decode, b64Encode } from "@campfire/sdk/browser";
import type { AttachmentMeta, CachedMessage } from "../src/types.ts";

// Minimal valid 1x1 PNG (IHDR width=1, height=1).
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // signature
  0x00, 0x00, 0x00, 0x0d, // IHDR length
  0x49, 0x48, 0x44, 0x52, // "IHDR"
  0x00, 0x00, 0x00, 0x01, // width = 1
  0x00, 0x00, 0x00, 0x01, // height = 1
  0x08, 0x02, 0x00, 0x00, 0x00, // bit depth, color type, etc.
  0x90, 0x77, 0x53, 0xde, // CRC
]);

type InvokeFn = (cmd: string, args?: any, options?: any) => Promise<any>;

let currentInvoke: InvokeFn = async () => undefined;

function installMockWindow(tauri: boolean) {
  const listeners = new Map<string, Array<() => void>>();
  const win: Record<string, any> = {
    addEventListener(type: string, cb: () => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  if (tauri) {
    win.__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args?: any, options?: any) => currentInvoke(cmd, args, options),
    };
  }
  (globalThis as any).window = win;
}

installMockWindow(true);

const storeClient = await import("../src/sdk/storeClient.ts");
const { AttachmentCache } = await import("../src/services/fileTransfer.ts");

function makeMsg(accountKey: string, channelId: string, messageId: string, body = "hi"): CachedMessage {
  return {
    account_key: accountKey,
    channel_id: channelId,
    message_id: messageId,
    sender_id: "u1",
    sender_name: "Alice",
    body_text: body,
    attachments_json: "[]",
    reply_to_id: null,
    epoch: 1,
    created_at: "2026-12-28T00:00:00Z",
    edited_at: null,
    sig_verified: true,
    is_dm: false,
  };
}

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installMockImageGlobals() {
  const origCreateImageBitmap = (globalThis as any).createImageBitmap;
  const origDocument = (globalThis as any).document;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  (globalThis as any).createImageBitmap = async () => ({
    width: 1,
    height: 1,
    close() {},
  });

  const clicked: Array<{ download: string; href: string }> = [];
  (globalThis as any).document = {
    createElement(tag: string) {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext() {
            return { drawImage() {} };
          },
          toBlob(cb: (b: Blob | null) => void, type?: string) {
            cb(new Blob([TINY_PNG], { type: type ?? "image/png" }));
          },
        };
      }
      if (tag === "a") {
        const el = {
          href: "",
          download: "",
          click() {
            clicked.push({ download: el.download, href: el.href });
          },
        };
        return el;
      }
      throw new Error(`Unexpected tag: ${tag}`);
    },
  };

  URL.createObjectURL = () => "blob:mock-url";
  URL.revokeObjectURL = () => {};

  return {
    clicked,
    restore() {
      (globalThis as any).createImageBitmap = origCreateImageBitmap;
      (globalThis as any).document = origDocument;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    },
  };
}

test("storeClient coalesces debounced upserts and caps continuous bursts at MAX_DEBOUNCE_WAIT_MS", async (t) => {
  installMockWindow(true);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });

  const calls: Array<{ messages: CachedMessage[]; maxPerConv: number }> = [];
  currentInvoke = async (cmd, args) => {
    if (cmd === "store_upsert_messages") {
      calls.push({ messages: args.messages, maxPerConv: args.maxPerConv });
    }
  };

  // Coalesce multiple edits to the same key within UPSERT_DEBOUNCE_MS.
  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "m1", "v1")], 500);
  t.mock.timers.tick(50);
  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "m1", "v2")], 500);
  assert.equal(calls.length, 0);

  t.mock.timers.tick(storeClient.UPSERT_DEBOUNCE_MS);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages.length, 1);
  assert.equal(calls[0].messages[0].body_text, "v2");

  // Continuous burst arriving every 100ms (< 150ms debounce) must still flush at MAX_DEBOUNCE_WAIT_MS (1000ms).
  calls.length = 0;
  for (let elapsed = 0; elapsed < storeClient.MAX_DEBOUNCE_WAIT_MS; elapsed += 100) {
    await storeClient.storeUpsertMessages([makeMsg("a", "c1", `burst-${elapsed}`, `b-${elapsed}`)], 500);
    if (elapsed < storeClient.MAX_DEBOUNCE_WAIT_MS - 100) {
      t.mock.timers.tick(100);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(calls.length, 0, `should not flush early at elapsed=${elapsed + 100}`);
    }
  }
  t.mock.timers.tick(100);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(calls.length, 1, "must flush when MAX_DEBOUNCE_WAIT_MS is reached");
  assert.equal(calls[0].messages.length, 10);
});

test("storeClient re-queues failed flush entries without overwriting newer entries", async () => {
  installMockWindow(true);
  const firstGate = deferred<void>();
  const attempts: Array<{ messages: CachedMessage[]; maxPerConv: number }> = [];
  let failFirst = true;

  currentInvoke = async (cmd, args) => {
    if (cmd === "store_upsert_messages") {
      attempts.push({ messages: args.messages, maxPerConv: args.maxPerConv });
      if (failFirst) {
        failFirst = false;
        return firstGate.promise;
      }
    }
  };

  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "m1", "old"), makeMsg("a", "c1", "m2", "keep")], 200);
  const flush1 = storeClient.flushPendingUpserts();

  // While flush1 is in flight, queue a newer version of m1.
  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "m1", "new")], 200);

  // Fail flush1.
  firstGate.reject(new Error("sqlite busy"));
  await assert.rejects(() => flush1, /sqlite busy/);

  // Next flush must contain m1="new" (not overwritten by "old") and m2="keep" (recovered).
  await storeClient.flushPendingUpserts();
  assert.equal(attempts.length, 2);
  const recovered = new Map(attempts[1].messages.map((m) => [m.message_id, m.body_text]));
  assert.equal(recovered.get("m1"), "new");
  assert.equal(recovered.get("m2"), "keep");
});

test("storeClient prevents concurrent delete from being resurrected by in-flight flush", async () => {
  installMockWindow(true);

  // Case A: in-flight flush succeeds -> delete must wait until upsert completes.
  const order: string[] = [];
  const gateA = deferred<void>();
  currentInvoke = async (cmd, args) => {
    if (cmd === "store_upsert_messages") {
      order.push("upsert:start");
      await gateA.promise;
      order.push("upsert:end");
    } else if (cmd === "store_delete_cached_message") {
      order.push(`delete:${args.messageId}`);
    }
  };

  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "m1", "hello")], 500);
  const flushA = storeClient.flushPendingUpserts();
  const deleteA = storeClient.storeDeleteCachedMessage("a", "c1", "m1");

  await Promise.resolve();
  assert.deepEqual(order, ["upsert:start"]);
  gateA.resolve();
  await Promise.all([flushA, deleteA]);
  assert.deepEqual(order, ["upsert:start", "upsert:end", "delete:m1"]);

  // Case B: in-flight flush fails -> deleted key must NOT be re-queued.
  const gateB = deferred<void>();
  const flushedIds: string[][] = [];
  let shouldFail = true;
  currentInvoke = async (cmd, args) => {
    if (cmd === "store_upsert_messages") {
      flushedIds.push(args.messages.map((m: CachedMessage) => m.message_id).sort());
      if (shouldFail) {
        shouldFail = false;
        return gateB.promise;
      }
    }
  };

  await storeClient.storeUpsertMessages([makeMsg("a", "c1", "del-me", "gone"), makeMsg("a", "c1", "stay", "here")], 500);
  const flushB = storeClient.flushPendingUpserts();
  const deleteB = storeClient.storeDeleteCachedMessage("a", "c1", "del-me");

  gateB.reject(new Error("transient io error"));
  await assert.rejects(() => flushB, /transient io error/);
  await deleteB;

  await storeClient.flushPendingUpserts();
  assert.deepEqual(flushedIds, [["del-me", "stay"], ["stay"]]);
});

test("storeClient preserves per-conversation maxPerConv caps when flushing mixed conversations", async () => {
  installMockWindow(true);
  const calls: Array<{ channelIds: string[]; maxPerConv: number }> = [];
  currentInvoke = async (cmd, args) => {
    if (cmd === "store_upsert_messages") {
      calls.push({
        channelIds: args.messages.map((m: CachedMessage) => m.channel_id).sort(),
        maxPerConv: args.maxPerConv,
      });
    }
  };

  await storeClient.storeUpsertMessages([makeMsg("a", "conv-small", "m1")], 50);
  await storeClient.storeUpsertMessages([makeMsg("a", "conv-large", "m2")], 250);
  await storeClient.storeUpsertMessages([makeMsg("a", "conv-small-2", "m3")], 50);
  await storeClient.flushPendingUpserts();

  assert.equal(calls.length, 2);
  const byCap = new Map(calls.map((c) => [c.maxPerConv, c.channelIds]));
  assert.deepEqual(byCap.get(50), ["conv-small", "conv-small-2"]);
  assert.deepEqual(byCap.get(250), ["conv-large"]);
});

test("fileTransfer streaming mode uploads preview against resolved attachment_id and rejects non-2xx", async () => {
  installMockWindow(true);
  const dom = installMockImageGlobals();
  try {
    const uploadCalls: Array<{ url: string; attachmentId: string; isPreview: string; keyOut: Uint8Array }> = [];
    let previewStatus = 201;

    currentInvoke = async (cmd, _payload, options) => {
      assert.equal(cmd, "net_encrypt_and_upload_attachment");
      const headers = options.headers as Record<string, string>;
      const isPreview = headers["x-cf-is-preview"];
      const key = isPreview === "1" ? b64Decode(headers["x-cf-file-key-b64"]) : new Uint8Array(32).fill(0xab);
      uploadCalls.push({
        url: headers["x-cf-url"],
        attachmentId: headers["x-cf-attachment-id"],
        isPreview,
        keyOut: key,
      });
      if (isPreview === "1") {
        return {
          attachment_id: headers["x-cf-attachment-id"],
          file_key_b64: b64Encode(key),
          nonce_b64: b64Encode(new Uint8Array(12).fill(0x22)),
          sha384_hex: "bb".repeat(48),
          pad_v: 1,
          status: previewStatus,
          server_body: JSON.stringify({ attachment_id: headers["x-cf-attachment-id"], has_preview: true }),
        };
      }
      // Return attachment_id (matching server AttachmentPublic), with no `id` field.
      return {
        attachment_id: headers["x-cf-attachment-id"],
        file_key_b64: b64Encode(key),
        nonce_b64: b64Encode(new Uint8Array(12).fill(0x11)),
        sha384_hex: "aa".repeat(48),
        pad_v: 1,
        status: 201,
        server_body: JSON.stringify({ attachment_id: "server-att-123" }),
      };
    };

    const acc: any = {
      payload: { max_upload_bytes: 1024 * 1024 },
      client: {
        baseUrl: "https://chat.campfire.test/",
        getAccessToken: () => "tok-1",
      },
    };

    const cache = new AttachmentCache();
    const file = new File([TINY_PNG], "pic.png", { type: "image/png" });
    const res = await cache.uploadEncryptedAttachment(acc, "chan-1", file);

    assert.equal(res.suggestP2p, false);
    assert.equal(res.meta?.attachment_id, "server-att-123");
    assert.equal(res.meta?.preview_attachment_id, "server-att-123");
    assert.equal(uploadCalls.length, 2);
    assert.equal(uploadCalls[0].url, "https://chat.campfire.test/api/v1/channels/chan-1/attachments");
    assert.equal(uploadCalls[1].url, "https://chat.campfire.test/api/v1/attachments/server-att-123/preview");
    assert.equal(uploadCalls[1].attachmentId, "server-att-123");
    assert.equal(uploadCalls[1].isPreview, "1");

    // Non-2xx preview upload must fail loudly rather than emitting a broken preview_attachment_id.
    uploadCalls.length = 0;
    previewStatus = 404;
    await assert.rejects(
      () => cache.uploadEncryptedAttachment(acc, "chan-1", file),
      /preview upload failed.*404/i,
    );
  } finally {
    dom.restore();
  }
});

test("fileTransfer non-streaming fallback uses uploadAttachmentPreview and zeroes decoded fileKey bytes", async () => {
  installMockWindow(false);
  const dom = installMockImageGlobals();
  try {
    const encryptedKeys: Uint8Array[] = [];
    const decryptedKeys: Uint8Array[] = [];
    const previewEncryptArgs: Array<{ attachmentId: string; isPreview: boolean }> = [];
    const uploadAttachmentCalls: Array<{ channelId: string; attachmentId: string }> = [];
    const uploadPreviewCalls: Array<{ attachmentId: string; bytesLen: number }> = [];
    let shouldFailDecrypt = false;

    const acc: any = {
      payload: { max_upload_bytes: 1024 * 1024 },
      client: {
        baseUrl: "",
        crypto: {
          async encryptAttachmentBlob(params: any) {
            if (params.isPreview) {
              previewEncryptArgs.push({ attachmentId: params.attachmentId, isPreview: params.isPreview });
            }
            const fileKey = params.fileKey ? new Uint8Array(params.fileKey) : new Uint8Array(32).fill(0xcd);
            encryptedKeys.push(fileKey);
            return {
              fileKey,
              nonce: new Uint8Array(12).fill(0x33),
              ciphertext: new Uint8Array([1, 2, 3, 4]),
              sha384Hex: "cc".repeat(48),
              padV: 1,
            };
          },
          async decryptAttachmentBlob(params: any) {
            decryptedKeys.push(params.fileKey);
            if (shouldFailDecrypt) throw new Error("bad tag");
            return TINY_PNG;
          },
        },
        async uploadAttachment(channelId: string, _ct: Uint8Array, attachmentId: string) {
          uploadAttachmentCalls.push({ channelId, attachmentId });
          return { attachment_id: "fallback-att-456" };
        },
        async uploadAttachmentPreview(attachmentId: string, ct: Uint8Array) {
          uploadPreviewCalls.push({ attachmentId, bytesLen: ct.byteLength });
          return { attachment_id: attachmentId, has_preview: true };
        },
        async downloadAttachment() {
          return new Uint8Array([9, 9, 9]);
        },
        async downloadAttachmentPreview() {
          return new Uint8Array([8, 8, 8]);
        },
      },
    };

    const cache = new AttachmentCache();
    const file = new File([TINY_PNG], "fallback.png", { type: "image/png" });
    const uploaded = await cache.uploadEncryptedAttachment(acc, "chan-2", file);

    assert.equal(uploadAttachmentCalls.length, 1);
    assert.equal(uploadPreviewCalls.length, 1);
    assert.equal(uploadPreviewCalls[0].attachmentId, "fallback-att-456");
    assert.deepEqual(previewEncryptArgs, [{ attachmentId: "fallback-att-456", isPreview: true }]);
    assert.equal(uploaded.meta?.attachment_id, "fallback-att-456");
    assert.equal(uploaded.meta?.preview_attachment_id, "fallback-att-456");

    // Both main and preview fileKey buffers must be zeroed.
    assert.equal(encryptedKeys.length, 2);
    for (const k of encryptedKeys) {
      assert.ok(k.every((b) => b === 0), "uploaded fileKey must be zeroed");
    }

    const meta: AttachmentMeta = uploaded.meta!;
    await cache.downloadAndSave(acc, "chan-2", meta);
    const previewUrl = await cache.fetchPreview(acc, "chan-2", meta);
    assert.ok(previewUrl && previewUrl.startsWith("data:image/png;base64,"));

    // Also verify zeroing when decrypt throws.
    shouldFailDecrypt = true;
    const cache2 = new AttachmentCache();
    await assert.rejects(() => cache2.downloadAndSave(acc, "chan-2", meta), /bad tag/);
    assert.equal(await cache2.fetchPreview(acc, "chan-2", meta), null);

    assert.equal(decryptedKeys.length, 4);
    for (const k of decryptedKeys) {
      assert.ok(k.every((b) => b === 0), "decoded fileKey must be zeroed in finally");
    }
  } finally {
    dom.restore();
  }
});
