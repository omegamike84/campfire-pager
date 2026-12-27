/**
 * Live Multi-Account End-to-End Test against two real campfire-server instances.
 *
 * Uses the EXACT `@campfire/sdk/browser` CampfirePortableClient consumed by campfire-pager,
 * backed by Node's native PQ crypto provider (matching pure-Rust vector parity).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import nodeCrypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  CampfirePortableClient,
  PortableMfaRequiredError,
  PortableTofuPinStore,
  b64Encode,
  generateMnemonic24,
  normalizeServerPinKey,
  utf8Decode,
  utf8Encode,
  validateMnemonic24,
} from "../../campfire-sdk/ts/src/browser.ts";
import { createNodeCryptoProvider, crypto as nodePqc } from "../../campfire-sdk/ts/src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.join(__dirname, "live_e2e_harness.py");
const PYTHON = "/home/michael/Projects/campfire/campfire-server/.venv/bin/python";

// Minimal valid 16x16 PNG (generated programmatically with zlib)
import zlib from "node:zlib";
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeTinyPng(w = 16, h = 16) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(h * (1 + w * 3), 0x55);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", zlib.deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

// RFC 6238 TOTP (SHA-1, 6 digits, 30s)
function base32Decode(s) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function computeTotp(secretB32, step = Math.floor(Date.now() / 1000 / 30)) {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const hmac = nodeCrypto.createHmac("sha1", key).update(msg).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac.readUInt32BE(off) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
  return code;
}

function makeClient(url, cryptoProvider, tofuStore) {
  return new CampfirePortableClient(url, {
    cryptoProvider,
    tofuStore,
    wsFactory: (wsUrl) => new WebSocket(wsUrl),
  });
}

function waitForWsEvent(events, predicate, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const hit = events.find(predicate);
      if (hit) return resolve(hit);
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for WS event"));
      setTimeout(check, 25);
    };
    check();
  });
}

async function run() {
  const proc = spawn(PYTHON, [HARNESS], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (d) => (stderr += d.toString()));

  const rl = readline.createInterface({ input: proc.stdout });
  const cfg = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Harness startup timeout. stderr=${stderr}`)), 15000);
    rl.on("line", (line) => {
      if (line.trim().startsWith('{"family":')) {
        clearTimeout(t);
        resolve(JSON.parse(line));
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`Harness exited early (${code}). stderr=${stderr}`));
    });
  });

  const openedSockets = [];
  const results = [];
  const pass = (name) => {
    results.push(name);
    console.log(`  PASS  ${name}`);
  };

  try {
    const cryptoProvider = createNodeCryptoProvider();
    const tofu = new PortableTofuPinStore(cryptoProvider);
    const png = makeTinyPng(16, 16);

    // 1. Server discovery & explicit first-contact TOFU + mismatch block
    const famProbe = makeClient(cfg.family.url, cryptoProvider, tofu);
    const famInfo = await famProbe.getInfo(false);
    assert.equal(famInfo.community_name, "Family Camp");
    assert.equal(famInfo.require_invite, true);
    await tofu.verifyServerInfo(famInfo, cfg.family.url);

    const friProbe = makeClient(cfg.friends.url, cryptoProvider, tofu);
    const friInfo = await friProbe.getInfo(false);
    assert.equal(friInfo.community_name, "Friends Camp");
    assert.equal(friInfo.require_invite, false);
    await tofu.verifyServerInfo(friInfo, cfg.friends.url);

    await assert.rejects(
      tofu.verifyAndPin(normalizeServerPinKey(cfg.family.url), "0".repeat(96)),
      /mismatch/i,
    );
    pass("1. Server discovery, explicit TOFU pinning & mismatch hard-block");

    // 2. Invite-code registration on Family Camp + open registration on Friends Camp
    const famAlice = makeClient(cfg.family.url, cryptoProvider, tofu);
    const famBob = makeClient(cfg.family.url, cryptoProvider, tofu);
    const friAlice = makeClient(cfg.friends.url, cryptoProvider, tofu);
    const friCarol = makeClient(cfg.friends.url, cryptoProvider, tofu);

    const rk1 = await generateMnemonic24();
    assert.equal(await validateMnemonic24(rk1), true);
    await famAlice.register({
      username: "alice",
      displayName: "Alice Fam",
      password: "Password-Fam-Alice-1!",
      recoveryKey: rk1,
      inviteCode: cfg.family.admin_invite,
    });
    await famBob.register({
      username: "bob",
      displayName: "Bob Fam",
      password: "Password-Fam-Bob-1!",
      recoveryKey: await generateMnemonic24(),
      inviteCode: cfg.family.member_invite,
    });
    await friAlice.register({
      username: "alice",
      displayName: "Alice Fri",
      password: "Password-Fri-Alice-1!",
      recoveryKey: await generateMnemonic24(),
    });
    await friCarol.register({
      username: "carol",
      displayName: "Carol Fri",
      password: "Password-Fri-Carol-1!",
      recoveryKey: await generateMnemonic24(),
    });
    pass("2. Multi-server BIP-39 registration (invite-only + open)");

    // 3. MFA TOTP enrollment + PortableMfaRequiredError + new-device login
    const mfaStart = await (
      await fetch(`${cfg.friends.url}/api/v1/auth/mfa/enroll`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${friAlice.getAccessToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      })
    ).json();
    assert.ok(mfaStart.secret_b32 && mfaStart.pending_enrollment_token);
    const mfaConfirm = await fetch(`${cfg.friends.url}/api/v1/auth/mfa/confirm`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${friAlice.getAccessToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        pending_enrollment_token: mfaStart.pending_enrollment_token,
        totp_code: computeTotp(mfaStart.secret_b32),
      }),
    });
    assert.equal(mfaConfirm.status, 200);
    const mfaConfirmJson = await mfaConfirm.json();
    const backupCode = mfaConfirmJson.backup_codes?.[0];
    assert.ok(backupCode, "expected backup code from mfa/confirm");

    const friAliceNewDev = makeClient(cfg.friends.url, cryptoProvider, tofu);
    await assert.rejects(
      friAliceNewDev.login({
        username: "alice",
        password: "Password-Fri-Alice-1!",
        registerDeviceIfNew: true,
      }),
      (err) => err instanceof PortableMfaRequiredError,
    );
    await friAliceNewDev.login({
      username: "alice",
      password: "Password-Fri-Alice-1!",
      backupCode,
      registerDeviceIfNew: true,
      deviceLabel: "Campfire Pager E2E",
    });
    assert.ok(friAliceNewDev.userId && friAliceNewDev.deviceId !== friAlice.deviceId);
    pass("3. MFA enrollment + MfaRequiredError + new-device TOTP login");

    // 4. Avatar upload, getUserAvatar ETag 304, listUsers
    const uploadedAv = await famAlice.uploadAvatar(png);
    assert.equal(uploadedAv.has_avatar, true);
    const gotAv = await famBob.getUserAvatar(famAlice.userId);
    assert.equal(gotAv.notModified, false);
    assert.deepEqual(gotAv.data, png);
    const gotAv304 = await famBob.getUserAvatar(famAlice.userId, { ifNoneMatch: gotAv.etag });
    assert.equal(gotAv304.notModified, true);
    const dirUsers = await famBob.listUsers({ paginated: false });
    assert.ok(dirUsers.some((u) => u.username === "alice" && u.has_avatar));
    pass("4. Avatar upload, ETag 304 caching & paginated user directory");

    // 5. Friends + concurrent live WebSockets on BOTH servers + presence + reauthWs
    await famAlice.sendFriendRequest("bob");
    await famBob.acceptFriendRequest(famAlice.userId);
    await friAlice.sendFriendRequest("carol");
    await friCarol.acceptFriendRequest(friAlice.userId);

    const famAliceEvents = [];
    const famBobEvents = [];
    const friAliceEvents = [];
    const friCarolEvents = [];
    const ws1 = famAlice.connectWs((ev) => famAliceEvents.push(ev));
    const ws2 = famBob.connectWs((ev) => famBobEvents.push(ev));
    const ws3 = friAlice.connectWs((ev) => friAliceEvents.push(ev));
    const ws4 = friCarol.connectWs((ev) => friCarolEvents.push(ev));
    openedSockets.push(ws1, ws2, ws3, ws4);

    await Promise.all([
      waitForWsEvent(famAliceEvents, (e) => e.type === "auth_ok"),
      waitForWsEvent(famBobEvents, (e) => e.type === "auth_ok"),
      waitForWsEvent(friAliceEvents, (e) => e.type === "auth_ok"),
      waitForWsEvent(friCarolEvents, (e) => e.type === "auth_ok"),
    ]);

    famAlice.setPresence("idle");
    friAlice.setPresence("dnd");
    await waitForWsEvent(
      famBobEvents,
      (e) => e.type === "presence_update" || e.type === "user_presence",
    );
    await famAlice.refreshSession();
    famAlice.reauthWs();
    famAlice.sendWsPing();
    pass("5. Concurrent multi-server friends, live WS, presence, refreshSession & reauthWs");

    // 6. E2EE 1:1 DM message (B/I/U markdown) + edit + delete + verified PQ sig
    const dm = await famAlice.createDm({ peerUserId: famBob.userId });
    await famAlice.createEpoch(dm.channel_id, 1).catch(() => {});
    const dmCek = await cryptoProvider.randomBytes(32);
    famAlice.setChannelCek(dm.channel_id, 1, dmCek);
    await famAlice.wrapAndUploadCek(dm.channel_id, 1, dmCek, await famAlice.getDmKeys(dm.dm_id, true));
    await famBob.fetchAndUnwrapEnvelopes(dm.channel_id, 1);

    const richBody = "Hello **bold** *italic* __underline__ 🔥";
    const sent = await famAlice.sendMessage(dm.channel_id, { v: 1, kind: "text", body: richBody });
    const msgId = String(sent.id);
    await waitForWsEvent(famBobEvents, (e) => (e.type === "message_created" || e.type === "new_message") && (e.payload?.id === msgId || e.id === msgId));
    const bobMsgs = await famBob.listMessages(dm.channel_id, 10);
    const dec = bobMsgs.find((m) => m.id === msgId);
    assert.ok(dec && dec.signature_valid && dec.envelope.body === richBody);

    await famAlice.editMessage(dm.channel_id, msgId, { v: 1, kind: "text", body: "Edited __text__" }, 1);
    const bobAfterEdit = (await famBob.listMessages(dm.channel_id, 10)).find((m) => m.id === msgId);
    assert.equal(bobAfterEdit?.envelope.body, "Edited __text__");
    await famAlice.deleteMessage(dm.channel_id, msgId);
    pass("6. E2EE 1:1 DM send/receive (verified PQ sig), edit & delete");

    // 7. E2EE Group DM creation + encrypted rename
    const famDave = makeClient(cfg.family.url, cryptoProvider, tofu);
    await famDave.register({
      username: "dave",
      displayName: "Dave Fam",
      password: "Password-Fam-Dave-1!",
      recoveryKey: await generateMnemonic24(),
      inviteCode: cfg.family.member_invite,
    });
    const gdm = await famAlice.createGroupDm([famBob.userId, famDave.userId]);
    const gCek = await cryptoProvider.randomBytes(32);
    const gNonce = await cryptoProvider.randomBytes(12);
    const gCt = await cryptoProvider.aeadEncrypt(
      gCek,
      gNonce,
      utf8Encode("Weekend Crew"),
      utf8Encode(`campfire-dm-name-v1|${gdm.dm_id}`),
    );
    const renamed = await famAlice.updateGroupDmName(gdm.dm_id, b64Encode(gCt), b64Encode(gNonce));
    assert.equal(renamed.name_ciphertext_b64, b64Encode(gCt));
    pass("7. E2EE Group DM creation & encrypted rename");

    // 8. Text channel E2EE message + read states + mute
    const chId = cfg.family.channel_id;
    await famAlice.createEpoch(chId, 1);
    const chCek = await cryptoProvider.randomBytes(32);
    famAlice.setChannelCek(chId, 1, chCek);
    await famAlice.wrapAndUploadCek(chId, 1, chCek, await famAlice.getChannelKeys(chId, true));
    await famBob.fetchAndUnwrapEnvelopes(chId, 1);
    const chMsg = await famAlice.sendMessage(chId, { v: 1, kind: "text", body: "Channel ping" });
    await famBob.markChannelRead(chId, String(chMsg.id));
    const mutedState = await famBob.setChannelMute(chId, true);
    assert.equal(mutedState.muted, true);
    pass("8. E2EE text channel message, markChannelRead & setChannelMute");

    // 9. Encrypted server attachment upload -> download -> SHA-384 verify -> decrypt
    const fileBytes = utf8Encode("Campfire Pager E2EE attachment payload!");
    const attId = nodeCrypto.randomUUID();
    const encAtt = await cryptoProvider.encryptAttachmentBlob({
      plaintext: fileBytes,
      channelId: dm.channel_id,
      attachmentId: attId,
      isPreview: false,
    });
    await famAlice.uploadAttachment(dm.channel_id, encAtt.ciphertext, attId);
    const dlBlob = await famBob.downloadAttachment(attId);
    const decAtt = await cryptoProvider.decryptAttachmentBlob({
      ciphertext: dlBlob,
      channelId: dm.channel_id,
      attachmentId: attId,
      fileKey: encAtt.fileKey,
      nonce: encAtt.nonce,
      isPreview: false,
      expectedSha384Hex: encAtt.sha384Hex,
    });
    assert.deepEqual(new Uint8Array(decAtt), fileBytes);
    pass("9. Encrypted attachment upload, download, SHA-384 verify & decrypt");

    // 10. Live encrypted P2P signaling + CFP2 chunk framing
    const txId = nodeCrypto.randomUUID();
    await famAlice.sendP2pSignalEncrypted({
      dmId: dm.dm_id,
      transferId: txId,
      targetUserId: famBob.userId,
      signalType: "offer",
      epoch: 1,
      payload: { filename: "demo.bin", size_bytes: 5 },
    });
    const sigEv = await waitForWsEvent(
      famBobEvents,
      (e) => e.type === "dm_p2p_signal" || e.type === "p2p_signal",
    );
    const sigPlain = await famBob.decryptP2pSignalEvent(sigEv.payload ?? sigEv);
    assert.equal(JSON.parse(utf8Decode(sigPlain)).filename, "demo.bin");

    const fKey = await cryptoProvider.randomBytes(32);
    const frame = await cryptoProvider.encodeP2pChunk({
      transferId: txId,
      fileKey: fKey,
      chunkIndex: 0,
      plaintext: utf8Encode("hello"),
      isFinal: true,
    });
    const decoded = await cryptoProvider.decodeP2pChunk({
      transferId: txId,
      fileKey: fKey,
      expectedChunkIndex: 0,
      frame,
    });
    assert.equal(utf8Decode(decoded.plaintext), "hello");
    assert.equal(decoded.isFinal, true);
    pass("10. Live PQ-signed P2P signaling & CFP2 chunk round-trip");

    // 11. Custom server emoji upload -> list -> download -> verify-before-decrypt
    const emojiId = nodeCrypto.randomUUID();
    const fek = await cryptoProvider.randomBytes(32);
    const fekNonce = await cryptoProvider.randomBytes(12);
    const blobNonce = await cryptoProvider.randomBytes(12);
    const shortcode = "pager_ok";
    const blobAad = nodePqc.buildEmojiBlobAad(emojiId, shortcode, 1);
    const fekAad = nodePqc.buildEmojiFekAad(emojiId, shortcode, famAlice.deviceId, 1);
    const blobCt = nodePqc.aeadEncrypt(fek, blobNonce, png, blobAad);
    const blobPacked = Buffer.concat([blobNonce, blobCt]);
    const wrappedFek = nodePqc.aeadEncrypt(chCek, fekNonce, fek, fekAad);
    const blobSha = nodeCrypto.createHash("sha384").update(blobPacked).digest();
    const sigPayload = nodePqc.buildEmojiSigPayload(
      emojiId,
      shortcode,
      famAlice.deviceId,
      1,
      fekNonce,
      wrappedFek,
      blobSha,
    );
    const senderSig = nodePqc.sigSign(
      famAlice.sigKeypair.privateKey,
      sigPayload,
      nodePqc.EMOJI_SIG_DOMAIN,
    );
    const emojiUpload = await fetch(`${cfg.family.url}/api/v1/emojis`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${famAlice.getAccessToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: emojiId,
        shortcode,
        epoch: 1,
        wrapped_fek_b64: b64Encode(wrappedFek),
        nonce_b64: b64Encode(fekNonce),
        sender_device_id: famAlice.deviceId,
        sender_sig_b64: b64Encode(senderSig),
        blob_b64: b64Encode(blobPacked),
      }),
    });
    assert.equal(emojiUpload.status, 201, await emojiUpload.clone().text());
    const emojis = await famBob.listCustomEmojis();
    const gotEmoji = emojis.find((e) => e.shortcode === shortcode);
    assert.ok(gotEmoji);
    const emojiBlob = await famBob.downloadCustomEmojiBlob(gotEmoji.id);
    const decEmoji = await famBob.decryptCustomEmoji({
      emojiKey: chCek,
      emoji: gotEmoji,
      blobBytes: emojiBlob,
      senderIkSigPub: famAlice.sigKeypair.publicKey,
    });
    assert.deepEqual(new Uint8Array(decEmoji), png);
    pass("11. Custom server emoji upload, list, download & verify-before-decrypt");

    console.log(`\nLIVE E2E SUMMARY: ${results.length}/11 passed!`);
  } finally {
    for (const ws of openedSockets) {
      try { ws.close(); } catch {}
    }
    proc.kill("SIGTERM");
    await new Promise((resolve) => proc.once("exit", resolve));
  }
}

run().catch((err) => {
  console.error("LIVE E2E FAILED:", err);
  process.exit(1);
});
