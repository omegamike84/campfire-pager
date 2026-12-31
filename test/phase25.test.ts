import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeBatchDecryptFrame,
  decodeHttpResponseFrame,
  encodeHttpRequestFrame,
} from "../src/sdk/tauriAdapters.ts";
import {
  storeDeleteDmRatchet,
  storeDeleteTreekemState,
  storeUpsertAccount,
  storeUpsertChannelCek,
  storeUpsertDmRatchet,
  storeUpsertTreekemState,
} from "../src/sdk/storeClient.ts";
import { DEFAULT_PREFERENCES, type PersistedAccountPayload } from "../src/types.ts";

function installTauriInvokeMock(calls: Array<{ cmd: string; args: Record<string, unknown> }>) {
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        calls.push({ cmd, args });
        return null;
      },
      transformCallback: () => 0,
    },
  };
  return () => {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  };
}

function buildBatchFrame(
  entries: Array<{ ok: boolean; bytes: Uint8Array }>,
): ArrayBuffer {
  let total = 4;
  for (const e of entries) total += 5 + e.bytes.byteLength;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, entries.length, false);
  let off = 4;
  for (const e of entries) {
    view.setUint8(off, e.ok ? 1 : 0);
    view.setUint32(off + 1, e.bytes.byteLength, false);
    off += 5;
    buf.set(e.bytes, off);
    off += e.bytes.byteLength;
  }
  return buf.buffer;
}

test("encodeHttpRequestFrame / decodeHttpResponseFrame round-trip and reject truncation", () => {
  const meta = {
    method: "POST",
    url: "https://example.test/api/v1/messages",
    headers: { "content-type": "application/octet-stream" },
    max_response_bytes: 1024,
    timeout_ms: 5000,
  };
  const body = new Uint8Array([0, 1, 2, 127, 255]);
  const frame = encodeHttpRequestFrame(meta, body);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const metaLen = view.getUint32(0, false);
  const parsedMeta = JSON.parse(new TextDecoder().decode(frame.subarray(4, 4 + metaLen)));
  assert.deepEqual(parsedMeta, meta);
  assert.deepEqual(frame.subarray(4 + metaLen), body);

  const respMeta = new TextEncoder().encode(
    JSON.stringify({ status: 201, headers: { "x-ok": "1" } }),
  );
  const respBytes = new Uint8Array(4 + respMeta.byteLength + body.byteLength);
  new DataView(respBytes.buffer).setUint32(0, respMeta.byteLength, false);
  respBytes.set(respMeta, 4);
  respBytes.set(body, 4 + respMeta.byteLength);

  const decoded = decodeHttpResponseFrame(respBytes.buffer);
  assert.equal(decoded.status, 201);
  assert.deepEqual(decoded.headers, { "x-ok": "1" });
  assert.deepEqual(decoded.body, body);

  assert.throws(() => decodeHttpResponseFrame(new ArrayBuffer(2)), /truncated/i);
  assert.throws(() => decodeHttpResponseFrame(respBytes.slice(0, 8).buffer), /metadata truncated/i);
});

test("decodeBatchDecryptFrame decodes mixed ok/err entries and rejects truncation", () => {
  const pt = new TextEncoder().encode("hello pq");
  const errBytes = new TextEncoder().encode("bad tag");
  const buf = buildBatchFrame([
    { ok: true, bytes: pt },
    { ok: false, bytes: errBytes },
  ]);
  const out = decodeBatchDecryptFrame(buf);
  assert.equal(out.length, 2);
  assert.equal(out[0].ok, true);
  if (out[0].ok) assert.deepEqual(out[0].plaintext, pt);
  assert.equal(out[1].ok, false);
  if (!out[1].ok) assert.equal(out[1].error, "bad tag");

  assert.throws(() => decodeBatchDecryptFrame(new ArrayBuffer(3)), /truncated/i);
  assert.throws(() => decodeBatchDecryptFrame(buf.slice(0, 7)), /entry header truncated/i);
  assert.throws(() => decodeBatchDecryptFrame(buf.slice(0, 12)), /entry payload truncated/i);
});

test("granular storeClient helpers invoke expected IPC commands and preserveGranular flag", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const restore = installTauriInvokeMock(calls);
  try {
    const payload = {
      user_id: "u1",
      username: "alice",
      display_name: "Alice",
      server_url: "https://example.test",
      server_name: "Test",
      home_domain: "example.test",
      device_id: "d1",
      ik_sig_pub_b64: "",
      ik_sig_priv_b64: "",
      dk_kem_pub_b64: "",
      dk_kem_priv_b64: "",
      cek_keyring: {},
    } as PersistedAccountPayload;

    await storeUpsertAccount("acc1", "https://example.test", "alice", true, payload, true);
    await storeUpsertDmRatchet("acc1", "dm-1", { step: 2 });
    await storeDeleteDmRatchet("acc1", "dm-1");
    await storeUpsertChannelCek("acc1", "ch-1", 3, "Y2Vr");
    await storeUpsertTreekemState("acc1", "ch-1", { epoch: 3 });
    await storeDeleteTreekemState("acc1", "ch-1");

    assert.equal(calls.length, 6);
    assert.equal(calls[0].cmd, "store_upsert_account");
    assert.equal(calls[0].args.preserveGranular, true);
    assert.equal(calls[1].cmd, "store_upsert_dm_ratchet");
    assert.equal(calls[1].args.dmId, "dm-1");
    assert.equal(calls[1].args.stateJson, JSON.stringify({ step: 2 }));
    assert.equal(calls[2].cmd, "store_delete_dm_ratchet");
    assert.equal(calls[3].cmd, "store_upsert_channel_cek");
    assert.equal(calls[3].args.epoch, 3);
    assert.equal(calls[3].args.cekB64, "Y2Vr");
    assert.equal(calls[4].cmd, "store_upsert_treekem_state");
    assert.equal(calls[4].args.stateJson, JSON.stringify({ epoch: 3 }));
    assert.equal(calls[5].cmd, "store_delete_treekem_state");
  } finally {
    restore();
  }
});

test("DEFAULT_PREFERENCES disables auto-lock while hidden in tray by default", () => {
  assert.equal(DEFAULT_PREFERENCES.auto_lock_tray_minutes, 0);
});
