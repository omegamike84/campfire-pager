import assert from "node:assert/strict";
import test from "node:test";
import { createNodeCryptoProvider, crypto } from "@campfire/sdk";
import {
  CampfirePortableClient,
  MemoryPinStorage,
  PortableSpqrDoubleRatchet,
  PortableTofuMismatchError,
  PortableTofuPinStore,
  type PortableMlkemProvider,
} from "@campfire/sdk/browser";
import { computeShouldSendDeniableDm } from "../src/services/deniablePolicy.ts";

const nodeMlkemProvider: PortableMlkemProvider = {
  async mlkemKeygen() {
    return crypto.mlkem768Keygen();
  },
  async mlkemEncapsulate(pub: Uint8Array) {
    return crypto.mlkem768Encapsulate(pub);
  },
  async mlkemDecapsulate(priv: Uint8Array, ct: Uint8Array) {
    return crypto.mlkem768Decapsulate(priv, ct);
  },
};

test("shouldSendDeniableDm strictly requires capability, 1:1 DM, and active SPQR ratchet", () => {
  assert.equal(
    computeShouldSendDeniableDm({
      supportsDeniableDm: true,
      isDirect1to1Dm: true,
      hasActiveDmRatchet: true,
    }),
    true,
  );
  // Missing active ratchet must fall back to full hybrid sender_sig
  assert.equal(
    computeShouldSendDeniableDm({
      supportsDeniableDm: true,
      isDirect1to1Dm: true,
      hasActiveDmRatchet: false,
    }),
    false,
  );
  // Group DM / channel must never omit sender_sig
  assert.equal(
    computeShouldSendDeniableDm({
      supportsDeniableDm: true,
      isDirect1to1Dm: false,
      hasActiveDmRatchet: true,
    }),
    false,
  );
  // Server without deniable_dm_v1 capability must never omit sender_sig
  assert.equal(
    computeShouldSendDeniableDm({
      supportsDeniableDm: false,
      isDirect1to1Dm: true,
      hasActiveDmRatchet: true,
    }),
    false,
  );
});

test("PortableSpqrDoubleRatchet round-trips with persisted state", async () => {
  const dmId = "01950000-0000-7000-8000-00000000d100";
  const bDh = await globalThis.crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
  const bDhPub = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", bDh.publicKey));
  const bDhPkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", bDh.privateKey));
  const bDhPriv = bDhPkcs8.subarray(bDhPkcs8.byteLength - 32);
  const bPq = await nodeMlkemProvider.mlkemKeygen();
  const shared = new Uint8Array(32).fill(0x42);

  const alice = await PortableSpqrDoubleRatchet.initAlice({
    dmId,
    mlkem: nodeMlkemProvider,
    sharedSecret: shared,
    remoteDhPub: bDhPub,
    remotePqPub: bPq.publicKey,
  });
  const bob = PortableSpqrDoubleRatchet.initBob({
    dmId,
    mlkem: nodeMlkemProvider,
    sharedSecret: shared,
    localDhPriv: bDhPriv,
    localDhPub: bDhPub,
    localPqPriv: bPq.privateKey,
    localPqPub: bPq.publicKey,
  });

  const frame1 = await alice.encrypt(new TextEncoder().encode("phase 16.6 hello"));
  const bobReloaded = PortableSpqrDoubleRatchet.fromState(bob.exportState(), nodeMlkemProvider);
  const plain1 = await bobReloaded.decrypt(frame1);
  assert.equal(new TextDecoder().decode(plain1), "phase 16.6 hello");

  const frame2 = await bobReloaded.encrypt(new TextEncoder().encode("reply from reloaded bob"));
  const aliceReloaded = PortableSpqrDoubleRatchet.fromState(alice.exportState(), nodeMlkemProvider);
  const plain2 = await aliceReloaded.decrypt(frame2);
  assert.equal(new TextDecoder().decode(plain2), "reply from reloaded bob");

  alice.wipe();
  bob.wipe();
  aliceReloaded.wipe();
  bobReloaded.wipe();
});

test("verifyAndApplyDomainMigration rejects M-1 quorum and follows valid M-of-N cert", async () => {
  const stewKps = [crypto.sigKeygen(), crypto.sigKeygen(), crypto.sigKeygen()];
  const stewards = stewKps.map((kp) => ({
    steward_sig_fp: crypto.sigFingerprintSha384(kp.publicKey).toString("hex"),
    steward_sig_pub: crypto.b64Encode(kp.publicKey),
  }));
  const cid = crypto.computeCommunityId(
    2,
    stewards.map((s) => s.steward_sig_fp),
  );
  const newSrv = crypto.sigKeygen();
  const newFp = crypto.sigFingerprintSha384(newSrv.publicKey).toString("hex");
  const payload = crypto.buildMigrationCertPayload({
    community_id: cid,
    old_domain: "old.campfire.test",
    new_domain: "new.campfire.test",
    new_api_base_url: "https://new.campfire.test",
    new_server_sig_pub: newSrv.publicKey,
    new_server_sig_fp: newFp,
    monotonic_seq: 1,
    threshold: 2,
    issued_at: 1766880000,
    reason: "planned cutover",
  });
  const certMMinus1 = {
    ...payload,
    quorum_sigs: [crypto.signMigrationCert(payload, stewKps[0].privateKey)],
  };
  const certMOfN = {
    ...payload,
    quorum_sigs: [
      crypto.signMigrationCert(payload, stewKps[0].privateKey),
      crypto.signMigrationCert(payload, stewKps[1].privateKey),
    ],
  };

  const client = new CampfirePortableClient("https://old.campfire.test", {
    cryptoProvider: createNodeCryptoProvider(),
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  await client.pinCommunityRoot({
    community_id: cid,
    quorum_threshold: 2,
    stewards,
  });

  // M-1 rejected; baseUrl unchanged
  await assert.rejects(() => client.verifyAndApplyDomainMigration({ cert: certMMinus1 }));
  assert.equal(client.baseUrl, "https://old.campfire.test");

  // M-of-N accepted; baseUrl updated and new server key pinned
  const verified = await client.verifyAndApplyDomainMigration({ cert: certMOfN });
  assert.equal(verified.valid, true);
  assert.equal(verified.new_api_base_url, "https://new.campfire.test");
  assert.equal(client.baseUrl, "https://new.campfire.test");
  assert.equal(await client.tofu.get("server:https://new.campfire.test"), newFp);

  // Replay rejected
  await assert.rejects(() => client.verifyAndApplyDomainMigration({ cert: certMOfN }));
});

test("PortableTofuPinStore repinKey replaces mismatched saved key", async () => {
  const storage = new MemoryPinStorage();
  const store = new PortableTofuPinStore(createNodeCryptoProvider(), storage);
  const key = "server:https://chat.campfire.test";
  const oldFp = "11".repeat(48);
  const newFp = "22".repeat(48);

  await store.verifyAndPin(key, oldFp);
  await assert.rejects(() => store.verifyAndPin(key, newFp), PortableTofuMismatchError);
  assert.equal(await store.get(key), oldFp);

  await store.repinKey(key, newFp);
  assert.equal(await store.get(key), newFp);
  await assert.doesNotReject(() => store.verifyAndPin(key, newFp));
});
