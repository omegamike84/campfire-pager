import { Channel, invoke } from "@tauri-apps/api/core";
import {
  b64Decode,
  b64Encode,
  randomUuid,
  type CampfireCryptoProvider,
  type KdfParams,
  type PortableMlkemProvider,
  type WsFactory,
  type WsLike,
} from "@campfire/sdk/browser";

interface KeypairDto {
  public_key_b64: string;
  private_key_b64: string;
}

interface KemEncapDto {
  ciphertext_b64: string;
  shared_secret_b64: string;
}

interface DerivedKeysDto {
  master_b64: string;
  primary_secret_b64: string;
  vault_key_b64: string;
}

interface EncryptedMsgDto {
  nonce_b64: string;
  ciphertext_b64: string;
  aad_b64: string;
}

interface WrappedCekDto {
  kem_ciphertext_b64: string;
  wrapped_cek_b64: string;
  sender_sig_b64: string;
  aad_b64: string;
}

interface EncryptedAttachmentDto {
  file_key_b64: string;
  nonce_b64: string;
  ciphertext_b64: string;
  sha384_hex: string;
  pad_v?: number;
}

interface EncryptedP2pSignalDto {
  nonce_b64: string;
  ciphertext_b64: string;
  sender_sig_b64: string;
  aad_b64: string;
}

interface DecodedChunkDto {
  plaintext_b64: string;
  is_final: boolean;
}

interface HttpResponseMetaDto {
  status: number;
  headers: Record<string, string>;
}

type WsChannelEvent =
  | { event: "open" }
  | { event: "message"; data: string }
  | { event: "error"; message: string }
  | { event: "close"; code?: number | null; reason?: string | null };

const httpTextEncoder = new TextEncoder();
const httpTextDecoder = new TextDecoder();

export function encodeHttpRequestFrame(
  meta: {
    method: string;
    url: string;
    headers: Record<string, string>;
    max_response_bytes?: number | null;
    timeout_ms?: number | null;
  },
  body?: Uint8Array | null,
): Uint8Array {
  const metaBytes = httpTextEncoder.encode(JSON.stringify(meta));
  const bodyLen = body?.byteLength ?? 0;
  const out = new Uint8Array(4 + metaBytes.byteLength + bodyLen);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  if (body && bodyLen > 0) {
    out.set(body, 4 + metaBytes.byteLength);
  }
  return out;
}

export function decodeHttpResponseFrame(buf: ArrayBuffer): {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
} {
  if (buf.byteLength < 4) {
    throw new Error("Binary HTTP response frame truncated");
  }
  const metaLen = new DataView(buf).getUint32(0, false);
  if (4 + metaLen > buf.byteLength) {
    throw new Error("Binary HTTP response frame metadata truncated");
  }
  const meta = JSON.parse(
    httpTextDecoder.decode(new Uint8Array(buf, 4, metaLen)),
  ) as HttpResponseMetaDto;
  const body = new Uint8Array(buf, 4 + metaLen).slice();
  return { status: meta.status, headers: meta.headers, body };
}

export function decodeBatchDecryptFrame(
  buf: ArrayBuffer,
): Array<{ ok: true; plaintext: Uint8Array } | { ok: false; error: string }> {
  if (buf.byteLength < 4) {
    throw new Error("Batch decrypt response frame truncated");
  }
  const view = new DataView(buf);
  const count = view.getUint32(0, false);
  const out: Array<{ ok: true; plaintext: Uint8Array } | { ok: false; error: string }> = [];
  let offset = 4;
  for (let i = 0; i < count; i++) {
    if (offset + 5 > buf.byteLength) {
      throw new Error("Batch decrypt response entry header truncated");
    }
    const status = view.getUint8(offset);
    const len = view.getUint32(offset + 1, false);
    offset += 5;
    if (offset + len > buf.byteLength) {
      throw new Error("Batch decrypt response entry payload truncated");
    }
    const slice = new Uint8Array(buf, offset, len).slice();
    offset += len;
    if (status === 1) {
      out.push({ ok: true, plaintext: slice });
    } else {
      out.push({ ok: false, error: httpTextDecoder.decode(slice) });
    }
  }
  return out;
}

function mapKdf(params?: KdfParams) {
  if (!params) return null;
  return {
    memory_kib: params.memoryKib ?? null,
    time_cost: params.timeCost ?? null,
    parallelism: params.parallelism ?? null,
  };
}

export function createTauriCryptoProvider(): CampfireCryptoProvider {
  return {
    async randomBytes(length) {
      return b64Decode(await invoke<string>("pqc_random_bytes", { length }));
    },
    async sha256(data) {
      return b64Decode(await invoke<string>("pqc_sha256", { dataB64: b64Encode(data) }));
    },
    async sha384(data) {
      return b64Decode(await invoke<string>("pqc_sha384", { dataB64: b64Encode(data) }));
    },
    async hkdfSha384(ikm, salt, info, length) {
      return b64Decode(
        await invoke<string>("pqc_hkdf_sha384", {
          ikmB64: b64Encode(ikm),
          saltB64: b64Encode(salt),
          infoB64: b64Encode(info),
          length,
        }),
      );
    },
    async releaseKeyHandle(handle) {
      await invoke("pqc_key_handle_release", { handleB64: b64Encode(handle) }).catch(() => {});
    },
    async aeadEncrypt(key, nonce, plaintext, aad) {
      const ct = await invoke<string>("pqc_aead_encrypt", {
        keyB64: b64Encode(key),
        nonceB64: b64Encode(nonce),
        plaintextB64: b64Encode(plaintext),
        aadB64: b64Encode(aad ?? new Uint8Array(0)),
      });
      return b64Decode(ct);
    },
    async aeadDecrypt(key, nonce, ciphertext, aad) {
      const pt = await invoke<string>("pqc_aead_decrypt", {
        keyB64: b64Encode(key),
        nonceB64: b64Encode(nonce),
        ciphertextB64: b64Encode(ciphertext),
        aadB64: b64Encode(aad ?? new Uint8Array(0)),
      });
      return b64Decode(pt);
    },
    async randomCek() {
      return b64Decode(await invoke<string>("pqc_random_cek_handle"));
    },
    async sigKeygen() {
      const kp = await invoke<KeypairDto>("pqc_sig_keygen_handle");
      return {
        publicKey: b64Decode(kp.public_key_b64),
        privateKey: b64Decode(kp.private_key_b64),
      };
    },
    async sigPublicFromPrivate(ikSigPriv) {
      return b64Decode(
        await invoke<string>("pqc_sig_public_from_private", { privB64: b64Encode(ikSigPriv) }),
      );
    },
    async kemKeygen() {
      const kp = await invoke<KeypairDto>("pqc_kem_keygen_handle");
      return {
        publicKey: b64Decode(kp.public_key_b64),
        privateKey: b64Decode(kp.private_key_b64),
      };
    },
    async kemPublicFromPrivate(dkKemPriv) {
      return b64Decode(
        await invoke<string>("pqc_kem_public_from_private", { privB64: b64Encode(dkKemPriv) }),
      );
    },
    async kemEncapsulate(dkKemPub) {
      const res = await invoke<KemEncapDto>("pqc_kem_encapsulate", {
        pubB64: b64Encode(dkKemPub),
      });
      return {
        ciphertext: b64Decode(res.ciphertext_b64),
        sharedSecret: b64Decode(res.shared_secret_b64),
      };
    },
    async kemDecapsulate(dkKemPriv, kemCiphertext) {
      return b64Decode(
        await invoke<string>("pqc_kem_decapsulate", {
          privB64: b64Encode(dkKemPriv),
          ctB64: b64Encode(kemCiphertext),
        }),
      );
    },
    async hybridSign(ikSigPriv, domain, message) {
      return b64Decode(
        await invoke<string>("pqc_hybrid_sign", {
          privB64: b64Encode(ikSigPriv),
          domainB64: b64Encode(domain),
          messageB64: b64Encode(message),
        }),
      );
    },
    async hybridVerify(ikSigPub, domain, message, signature) {
      return invoke<boolean>("pqc_hybrid_verify", {
        pubB64: b64Encode(ikSigPub),
        domainB64: b64Encode(domain),
        messageB64: b64Encode(message),
        sigB64: b64Encode(signature),
      });
    },
    async sigFingerprintSha384(ikSigPub) {
      return b64Decode(await invoke<string>("pqc_sha384", { dataB64: b64Encode(ikSigPub) }));
    },
    async derivePasswordKeys(password, salt, params) {
      const res = await invoke<DerivedKeysDto>("pqc_derive_password_keys", {
        passwordB64: b64Encode(password),
        saltB64: b64Encode(salt),
        params: mapKdf(params),
      });
      return {
        master: b64Decode(res.master_b64),
        authSecret: b64Decode(res.primary_secret_b64),
        vaultKey: b64Decode(res.vault_key_b64),
      };
    },
    async deriveRecoveryKeys(recoveryKey, salt, params) {
      const res = await invoke<DerivedKeysDto>("pqc_derive_recovery_keys", {
        recoveryB64: b64Encode(recoveryKey),
        saltB64: b64Encode(salt),
        params: mapKdf(params),
      });
      return {
        master: b64Decode(res.master_b64),
        recoveryAuthSecret: b64Decode(res.primary_secret_b64),
        recoveryVaultKey: b64Decode(res.vault_key_b64),
      };
    },
    async signDeviceSelfSig(ikSigPriv, deviceId, ikSigPub, dkKemPub) {
      return b64Decode(
        await invoke<string>("pqc_sign_device_self_sig", {
          ikSigPrivB64: b64Encode(ikSigPriv),
          deviceId,
          ikSigPubB64: b64Encode(ikSigPub),
          dkKemPubB64: b64Encode(dkKemPub),
        }),
      );
    },
    async verifyDeviceSelfSig(ikSigPub, deviceId, dkKemPub, signature) {
      return invoke<boolean>("pqc_verify_device_self_sig", {
        ikSigPubB64: b64Encode(ikSigPub),
        deviceId,
        dkKemPubB64: b64Encode(dkKemPub),
        sigB64: b64Encode(signature),
      });
    },
    async wrapCekEnvelope(params) {
      const res = await invoke<WrappedCekDto>("pqc_wrap_cek_envelope", {
        channelId: params.channelId,
        epoch: params.epoch,
        senderDeviceId: params.senderDeviceId,
        senderIkSigPrivB64: b64Encode(params.senderIkSigPriv),
        recipientDeviceId: params.recipientDeviceId,
        recipientDkKemPubB64: b64Encode(params.recipientDkKemPub),
        cekB64: b64Encode(params.cek),
      });
      return {
        kemCiphertext: b64Decode(res.kem_ciphertext_b64),
        wrappedCek: b64Decode(res.wrapped_cek_b64),
        senderSig: b64Decode(res.sender_sig_b64),
        aad: b64Decode(res.aad_b64),
      };
    },
    async unwrapCekEnvelope(params) {
      return b64Decode(
        await invoke<string>("pqc_unwrap_cek_envelope_handle", {
          channelId: params.channelId,
          epoch: params.epoch,
          senderDeviceId: params.senderDeviceId,
          senderIkSigPubB64: b64Encode(params.senderIkSigPub),
          recipientDeviceId: params.recipientDeviceId,
          recipientDkKemPrivB64: b64Encode(params.recipientDkKemPriv),
          kemCiphertextB64: b64Encode(params.kemCiphertext),
          wrappedCekB64: b64Encode(params.wrappedCek),
          senderSigB64: b64Encode(params.senderSig),
        }),
      );
    },
    async encryptMessage(params) {
      const res = await invoke<EncryptedMsgDto>("pqc_encrypt_message", {
        cekB64: b64Encode(params.cek),
        channelId: params.channelId,
        objUuid: params.objUuid,
        authorId: params.authorId,
        epoch: params.epoch,
        plaintextB64: b64Encode(params.plaintext),
        replyToId: params.replyToId ?? null,
        nonceB64: params.nonce ? b64Encode(params.nonce) : null,
      });
      return {
        nonce: b64Decode(res.nonce_b64),
        ciphertext: b64Decode(res.ciphertext_b64),
        aad: b64Decode(res.aad_b64),
      };
    },
    async decryptMessage(params) {
      return b64Decode(
        await invoke<string>("pqc_decrypt_message", {
          cekB64: b64Encode(params.cek),
          channelId: params.channelId,
          objUuid: params.objUuid,
          authorId: params.authorId,
          epoch: params.epoch,
          nonceB64: b64Encode(params.nonce),
          ciphertextB64: b64Encode(params.ciphertext),
          replyToId: params.replyToId ?? null,
        }),
      );
    },
    async signMessage(ikSigPriv, aad, nonce, ciphertext) {
      return b64Decode(
        await invoke<string>("pqc_sign_message", {
          ikSigPrivB64: b64Encode(ikSigPriv),
          aadB64: b64Encode(aad),
          nonceB64: b64Encode(nonce),
          ciphertextB64: b64Encode(ciphertext),
        }),
      );
    },
    async verifyMessageSignature(ikSigPub, aad, nonce, ciphertext, signature) {
      return invoke<boolean>("pqc_verify_message_signature", {
        ikSigPubB64: b64Encode(ikSigPub),
        aadB64: b64Encode(aad),
        nonceB64: b64Encode(nonce),
        ciphertextB64: b64Encode(ciphertext),
        sigB64: b64Encode(signature),
      });
    },
    async batchVerifyMessageSignatures(items) {
      if (items.length === 0) return [];
      const MAX_BATCH = 256;
      const out: boolean[] = [];
      for (let i = 0; i < items.length; i += MAX_BATCH) {
        const chunk = items.slice(i, i + MAX_BATCH).map((it) => ({
          pub_b64: b64Encode(it.ikSigPub),
          aad_b64: b64Encode(it.aad),
          nonce_b64: b64Encode(it.nonce),
          ciphertext_b64: b64Encode(it.ciphertext),
          sig_b64: b64Encode(it.signature),
        }));
        const res = await invoke<boolean[]>("pqc_batch_verify_messages", { items: chunk });
        out.push(...res);
      }
      return out;
    },
    async batchDecryptMessages(items) {
      if (items.length === 0) return [];
      const MAX_BATCH = 256;
      const out: Array<{ ok: true; plaintext: Uint8Array } | { ok: false; error: string }> = [];
      for (let i = 0; i < items.length; i += MAX_BATCH) {
        const slice = items.slice(i, i + MAX_BATCH);
        const keyMap = new Map<string, { channel_id: string; epoch: number; cek_b64: string }>();
        const chunkItems = slice.map((it) => {
          const chNorm = it.channelId.trim().toLowerCase();
          const k = `${chNorm}:${it.epoch}`;
          if (!keyMap.has(k)) {
            keyMap.set(k, {
              channel_id: chNorm,
              epoch: it.epoch,
              cek_b64: b64Encode(it.cek),
            });
          }
          return {
            channel_id: it.channelId,
            obj_uuid: it.objUuid,
            author_id: it.authorId,
            epoch: it.epoch,
            nonce_b64: b64Encode(it.nonce),
            ciphertext_b64: b64Encode(it.ciphertext),
            reply_to_id: it.replyToId ?? null,
          };
        });
        const buf = await invoke<ArrayBuffer>("pqc_batch_decrypt_messages", {
          keys: Array.from(keyMap.values()),
          items: chunkItems,
        });
        out.push(...decodeBatchDecryptFrame(buf));
      }
      return out;
    },
    async deriveMek(cek, channelId, epoch) {
      return b64Decode(
        await invoke<string>("pqc_derive_mek", {
          cekB64: b64Encode(cek),
          channelId,
          epoch,
        }),
      );
    },
    async encryptAttachmentBlob(params) {
      const res = await invoke<EncryptedAttachmentDto>("pqc_encrypt_attachment_blob", {
        plaintextB64: b64Encode(params.plaintext),
        channelId: params.channelId,
        attachmentId: params.attachmentId,
        isPreview: Boolean(params.isPreview),
        fileKeyB64: params.fileKey ? b64Encode(params.fileKey) : null,
        nonceB64: params.nonce ? b64Encode(params.nonce) : null,
        pad: params.pad ?? false,
        maxPlaintextBytes: params.maxPlaintextBytes ?? null,
      });
      return {
        fileKey: b64Decode(res.file_key_b64),
        nonce: b64Decode(res.nonce_b64),
        ciphertext: b64Decode(res.ciphertext_b64),
        sha384Hex: res.sha384_hex,
        padV: res.pad_v ?? 0,
      };
    },
    async decryptAttachmentBlob(params) {
      return b64Decode(
        await invoke<string>("pqc_decrypt_attachment_blob", {
          ciphertextB64: b64Encode(params.ciphertext),
          channelId: params.channelId,
          attachmentId: params.attachmentId,
          fileKeyB64: b64Encode(params.fileKey),
          nonceB64: b64Encode(params.nonce),
          isPreview: Boolean(params.isPreview),
          expectedSha384Hex: params.expectedSha384Hex ?? null,
          padV: params.padV ?? 0,
          maxPlaintextBytes: params.maxPlaintextBytes ?? null,
        }),
      );
    },
    async encryptP2pSignal(params) {
      const res = await invoke<EncryptedP2pSignalDto>("pqc_encrypt_p2p_signal", {
        cekB64: b64Encode(params.cek),
        dmId: params.dmId,
        transferId: params.transferId,
        senderUserId: params.senderUserId,
        epoch: params.epoch,
        plaintextB64: b64Encode(params.plaintext),
        senderIkSigPrivB64: b64Encode(params.senderIkSigPriv),
        nonceB64: params.nonce ? b64Encode(params.nonce) : null,
      });
      return {
        nonce: b64Decode(res.nonce_b64),
        ciphertext: b64Decode(res.ciphertext_b64),
        senderSig: b64Decode(res.sender_sig_b64),
        aad: b64Decode(res.aad_b64),
      };
    },
    async decryptP2pSignal(params) {
      return b64Decode(
        await invoke<string>("pqc_decrypt_p2p_signal", {
          cekB64: b64Encode(params.cek),
          dmId: params.dmId,
          transferId: params.transferId,
          senderUserId: params.senderUserId,
          epoch: params.epoch,
          nonceB64: b64Encode(params.nonce),
          ciphertextB64: b64Encode(params.ciphertext),
          senderSigB64: b64Encode(params.senderSig),
          senderIkSigPubB64: b64Encode(params.senderIkSigPub),
        }),
      );
    },
    async wrapVault(key, plaintext, aad) {
      return b64Decode(
        await invoke<string>("pqc_wrap_vault", {
          keyB64: b64Encode(key),
          plaintextB64: b64Encode(plaintext),
          aadB64: b64Encode(aad),
        }),
      );
    },
    async unwrapVault(key, blob, aad) {
      return b64Decode(
        await invoke<string>("pqc_unwrap_vault_sealed", {
          keyB64: b64Encode(key),
          blobB64: b64Encode(blob),
          aadB64: b64Encode(aad),
        }),
      );
    },
    async encryptDeviceLabel(key, deviceId, label) {
      return b64Decode(
        await invoke<string>("pqc_encrypt_device_label", {
          keyB64: b64Encode(key),
          deviceId,
          label,
        }),
      );
    },
    async decryptDeviceLabel(key, deviceId, blob) {
      return invoke<string>("pqc_decrypt_device_label", {
        keyB64: b64Encode(key),
        deviceId,
        blobB64: b64Encode(blob),
      });
    },
    async encodeP2pChunk(params) {
      return b64Decode(
        await invoke<string>("pqc_encode_p2p_chunk", {
          transferId: params.transferId,
          fileKeyB64: b64Encode(params.fileKey),
          chunkIndex: params.chunkIndex,
          plaintextB64: b64Encode(params.plaintext),
          isFinal: params.isFinal,
          nonceB64: params.nonce ? b64Encode(params.nonce) : null,
        }),
      );
    },
    async decodeP2pChunk(params) {
      const res = await invoke<DecodedChunkDto>("pqc_decode_p2p_chunk", {
        transferId: params.transferId,
        fileKeyB64: b64Encode(params.fileKey),
        expectedChunkIndex: params.expectedChunkIndex,
        frameB64: b64Encode(params.frame),
      });
      return {
        plaintext: b64Decode(res.plaintext_b64),
        isFinal: res.is_final,
      };
    },
  };
}

export function createTauriMlkemProvider(): PortableMlkemProvider {
  return {
    async mlkemKeygen() {
      const kp = await invoke<KeypairDto>("pqc_mlkem_keygen_handle");
      return {
        publicKey: b64Decode(kp.public_key_b64),
        privateKey: b64Decode(kp.private_key_b64),
      };
    },
    async mlkemEncapsulate(publicKey) {
      const res = await invoke<KemEncapDto>("pqc_mlkem_encapsulate", {
        pubB64: b64Encode(publicKey),
      });
      return {
        ciphertext: b64Decode(res.ciphertext_b64),
        sharedSecret: b64Decode(res.shared_secret_b64),
      };
    },
    async mlkemDecapsulate(privateKey, ciphertext) {
      return b64Decode(
        await invoke<string>("pqc_mlkem_decapsulate", {
          privB64: b64Encode(privateKey),
          ctB64: b64Encode(ciphertext),
        }),
      );
    },
    async x25519Keygen() {
      const kp = await invoke<KeypairDto>("pqc_x25519_keygen_handle");
      return {
        publicKey: b64Decode(kp.public_key_b64),
        privateKey: b64Decode(kp.private_key_b64),
      };
    },
    async x25519Dh(privateKey, peerPub) {
      return b64Decode(
        await invoke<string>("pqc_x25519_dh", {
          privB64: b64Encode(privateKey),
          peerPubB64: b64Encode(peerPub),
        }),
      );
    },
    async spqrDhRatchet(rootKey, localDhPriv, remoteDhPub) {
      const res = await invoke<{ next_root_key_b64: string; new_chain_key_b64: string }>(
        "pqc_spqr_dh_ratchet",
        {
          rootKeyB64: b64Encode(rootKey),
          localDhPrivB64: b64Encode(localDhPriv),
          remoteDhPubB64: b64Encode(remoteDhPub),
        },
      );
      return {
        nextRootKey: b64Decode(res.next_root_key_b64),
        newChainKey: b64Decode(res.new_chain_key_b64),
      };
    },
    async spqrPqEncapStep(rootKey, remotePqPub) {
      const res = await invoke<{
        kem_ct_b64: string;
        next_root_key_b64: string;
        new_chain_key_b64: string;
      }>("pqc_spqr_pq_encap_step", {
        rootKeyB64: b64Encode(rootKey),
        remotePqPubB64: b64Encode(remotePqPub),
      });
      return {
        kemCt: b64Decode(res.kem_ct_b64),
        nextRootKey: b64Decode(res.next_root_key_b64),
        newChainKey: b64Decode(res.new_chain_key_b64),
      };
    },
    async spqrPqDecapStep(rootKey, localPqPriv, kemCt) {
      const res = await invoke<{ next_root_key_b64: string; new_chain_key_b64: string }>(
        "pqc_spqr_pq_decap_step",
        {
          rootKeyB64: b64Encode(rootKey),
          localPqPrivB64: b64Encode(localPqPriv),
          kemCtB64: b64Encode(kemCt),
        },
      );
      return {
        nextRootKey: b64Decode(res.next_root_key_b64),
        newChainKey: b64Decode(res.new_chain_key_b64),
      };
    },
    async spqrChainStep(chainKey) {
      const res = await invoke<{ next_chain_key_b64: string; message_key_b64: string }>(
        "pqc_spqr_chain_step",
        { chainKeyB64: b64Encode(chainKey) },
      );
      return {
        nextChainKey: b64Decode(res.next_chain_key_b64),
        messageKey: b64Decode(res.message_key_b64),
      };
    },
    async pqxdhDeriveSkHandle(params) {
      const h = await invoke<string>("pqc_pqxdh_derive_sk_handle", {
        dmId: params.dmId,
        initDeviceId: params.initDeviceId,
        respDeviceId: params.respDeviceId,
        spkX25519PrivB64: b64Encode(params.spkX25519Priv),
        spkMlkemPrivB64: b64Encode(params.spkMlkemPriv),
        ekX25519PubB64: b64Encode(params.ekX25519Pub),
        ikX25519PubB64: b64Encode(params.ikX25519Pub),
        spkKemCtB64: b64Encode(params.spkKemCt),
        opkX25519PrivB64: params.opkX25519Priv ? b64Encode(params.opkX25519Priv) : null,
        opkMlkemPrivB64: params.opkMlkemPriv ? b64Encode(params.opkMlkemPriv) : null,
        opkKemCtB64: params.opkKemCt ? b64Encode(params.opkKemCt) : null,
      });
      return b64Decode(h);
    },
    async aeadEncrypt(key, nonce, plaintext, aad) {
      const ct = await invoke<string>("pqc_aead_encrypt", {
        keyB64: b64Encode(key),
        nonceB64: b64Encode(nonce),
        plaintextB64: b64Encode(plaintext),
        aadB64: b64Encode(aad),
      });
      return b64Decode(ct);
    },
    async aeadDecrypt(key, nonce, ciphertext, aad) {
      const pt = await invoke<string>("pqc_aead_decrypt", {
        keyB64: b64Encode(key),
        nonceB64: b64Encode(nonce),
        ciphertextB64: b64Encode(ciphertext),
        aadB64: b64Encode(aad),
      });
      return b64Decode(pt);
    },
    async releaseKeyHandle(handle) {
      await invoke("pqc_key_handle_release", { handleB64: b64Encode(handle) }).catch(() => {});
    },
  };
}

export async function registerAllowedOrigin(serverUrl: string): Promise<void> {
  await invoke("net_register_origin", { serverUrl });
}

export async function setServerCaPem(serverUrl: string, caPem: string | null): Promise<void> {
  await invoke("net_set_server_ca_pem", { serverUrl, caPem });
}

export function createTauriFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    let bodyBytes: Uint8Array | null = null;
    if (init?.body !== undefined && init?.body !== null) {
      if (typeof init.body === "string") {
        bodyBytes = httpTextEncoder.encode(init.body);
      } else if (init.body instanceof Uint8Array) {
        bodyBytes = init.body;
      } else if (init.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (ArrayBuffer.isView(init.body)) {
        bodyBytes = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      }
    }

    const frame = encodeHttpRequestFrame(
      {
        method,
        url,
        headers,
        max_response_bytes: null,
        timeout_ms: null,
      },
      bodyBytes,
    );
    const respBuf = await invoke<ArrayBuffer>("net_http_request", frame);
    const decoded = decodeHttpResponseFrame(respBuf);
    const emptyStatus = decoded.status === 204 || decoded.status === 205 || decoded.status === 304;
    const bodyCopy =
      !emptyStatus && decoded.body.byteLength > 0 ? new Uint8Array(decoded.body) : null;
    return new Response(bodyCopy, {
      status: decoded.status,
      headers: decoded.headers,
    });
  }) as typeof fetch;
}

interface StreamedUploadResultDto {
  attachment_id: string;
  file_key_b64: string;
  nonce_b64: string;
  sha384_hex: string;
  pad_v: number;
  status: number;
  server_body: string;
}

export interface StreamedUploadParams {
  url: string;
  authHeader?: string;
  channelId: string;
  attachmentId: string;
  isPreview?: boolean;
  fileKey?: Uint8Array;
  pad?: boolean;
  maxPlaintextBytes?: number;
  plaintext: Uint8Array;
}

export interface StreamedUploadResult {
  attachmentId: string;
  fileKey: Uint8Array;
  nonce: Uint8Array;
  sha384Hex: string;
  padV: number;
  status: number;
  serverBody: string;
}

export interface StreamedDownloadParams {
  url: string;
  authHeader?: string;
  channelId: string;
  attachmentId: string;
  fileKeyB64: string;
  nonceB64: string;
  isPreview?: boolean;
  expectedSha384Hex?: string;
  padV?: number;
  maxPlaintextBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

/** Zero-Base64 binary IPC upload: encrypts raw bytes in Rust and streams over PQ-TLS 1.3. */
export async function streamEncryptAndUploadAttachment(
  params: StreamedUploadParams,
): Promise<StreamedUploadResult> {
  const headers: Record<string, string> = {
    "x-cf-url": params.url,
    "x-cf-channel-id": params.channelId,
    "x-cf-attachment-id": params.attachmentId,
    "x-cf-is-preview": params.isPreview ? "1" : "0",
    "x-cf-pad": params.pad === false ? "0" : "1",
  };
  if (params.authHeader) {
    headers["x-cf-auth"] = params.authHeader;
  }
  if (params.fileKey) {
    headers["x-cf-file-key-b64"] = b64Encode(params.fileKey);
  }
  if (params.maxPlaintextBytes !== undefined) {
    headers["x-cf-max-plaintext-bytes"] = String(params.maxPlaintextBytes);
  }
  const dto = await invoke<StreamedUploadResultDto>(
    "net_encrypt_and_upload_attachment",
    params.plaintext,
    { headers },
  );
  return {
    attachmentId: dto.attachment_id,
    fileKey: b64Decode(dto.file_key_b64),
    nonce: b64Decode(dto.nonce_b64),
    sha384Hex: dto.sha384_hex,
    padV: dto.pad_v,
    status: dto.status,
    serverBody: dto.server_body,
  };
}

/** Zero-Base64 binary IPC download: fetches over PQ-TLS 1.3, decrypts/unpads/verifies in Rust. */
export async function streamDownloadAndDecryptAttachment(
  params: StreamedDownloadParams,
): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("net_download_and_decrypt_attachment", {
    params: {
      url: params.url,
      auth_header: params.authHeader ?? null,
      channel_id: params.channelId,
      attachment_id: params.attachmentId,
      file_key_b64: params.fileKeyB64,
      nonce_b64: params.nonceB64,
      is_preview: Boolean(params.isPreview),
      expected_sha384_hex: params.expectedSha384Hex ?? null,
      pad_v: params.padV ?? 0,
      max_plaintext_bytes: params.maxPlaintextBytes ?? null,
      max_response_bytes: params.maxResponseBytes ?? null,
      timeout_ms: params.timeoutMs ?? null,
    },
  });
  return new Uint8Array(buf);
}

export async function pqcReleaseKeyHandles(handles: string[]): Promise<void> {
  for (const h of handles) {
    if (!h) continue;
    await invoke("pqc_key_handle_release", { handleB64: h }).catch(() => {});
  }
}

export async function clearAllKeyHandles(): Promise<void> {
  await invoke("pqc_key_handle_clear_all").catch(() => {});
}

export async function sigKeygenHandle(): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }> {
  const kp = await invoke<KeypairDto>("pqc_sig_keygen_handle");
  return { publicKey: b64Decode(kp.public_key_b64), privateKey: b64Decode(kp.private_key_b64) };
}

export async function kemKeygenHandle(): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }> {
  const kp = await invoke<KeypairDto>("pqc_kem_keygen_handle");
  return { publicKey: b64Decode(kp.public_key_b64), privateKey: b64Decode(kp.private_key_b64) };
}

export async function randomCekHandle(): Promise<Uint8Array> {
  return b64Decode(await invoke<string>("pqc_random_cek_handle"));
}

export interface PickedFileEntry {
  token: string;
  filename: string;
  size_bytes: number;
  mime_guess: string;
  header_b64: string;
}

export interface PickedSavePathEntry {
  token: string;
  filename: string;
}

export async function pickFileForUpload(maxBytes?: number): Promise<PickedFileEntry | null> {
  return invoke<PickedFileEntry | null>("fs_pick_file_for_upload", { maxBytes: maxBytes ?? null });
}

export async function pickSavePath(suggestedFilename: string): Promise<PickedSavePathEntry | null> {
  return invoke<PickedSavePathEntry | null>("fs_pick_save_path", { suggestedFilename });
}

export async function readApprovedImageBytes(fileToken: string, maxBytes?: number): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("fs_read_approved_image_bytes", { fileToken, maxBytes: maxBytes ?? null });
  return new Uint8Array(buf);
}

export async function hashApprovedFileSha384(fileToken: string): Promise<string> {
  return invoke<string>("fs_hash_approved_file_sha384", { fileToken });
}

export async function readApprovedFileChunk(
  fileToken: string,
  offset: number,
  maxBytes: number,
): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("fs_read_approved_chunk", {
    fileToken,
    offset,
    maxBytes,
  });
  return new Uint8Array(buf);
}

export async function releaseApprovedFileToken(fileToken: string): Promise<void> {
  await invoke("fs_release_approved_token", { fileToken }).catch(() => {});
}

export async function streamEncryptAndUploadAttachmentFromPath(params: {
  fileToken: string;
  url: string;
  authHeader?: string;
  channelId: string;
  attachmentId: string;
  isPreview?: boolean;
  fileKey?: Uint8Array;
  pad?: boolean;
  maxPlaintextBytes?: number;
}): Promise<StreamedUploadResult> {
  const dto = await invoke<StreamedUploadResultDto>("net_encrypt_and_upload_attachment_from_path", {
    params: {
      file_token: params.fileToken,
      url: params.url,
      auth_header: params.authHeader ?? null,
      channel_id: params.channelId,
      attachment_id: params.attachmentId,
      is_preview: Boolean(params.isPreview),
      file_key_b64: params.fileKey ? b64Encode(params.fileKey) : null,
      pad: params.pad !== false,
      max_plaintext_bytes: params.maxPlaintextBytes ?? null,
    },
  });
  return {
    attachmentId: dto.attachment_id,
    fileKey: b64Decode(dto.file_key_b64),
    nonce: b64Decode(dto.nonce_b64),
    sha384Hex: dto.sha384_hex,
    padV: dto.pad_v,
    status: dto.status,
    serverBody: dto.server_body,
  };
}

export async function streamDownloadAndDecryptAttachmentToPath(params: {
  url: string;
  authHeader?: string;
  channelId: string;
  attachmentId: string;
  fileKeyB64: string;
  nonceB64: string;
  isPreview?: boolean;
  expectedSha384Hex?: string;
  padV?: number;
  maxPlaintextBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  suggestedFilename?: string;
  saveToken?: string;
}): Promise<string | null> {
  return invoke<string | null>("net_download_and_decrypt_attachment_to_path", {
    params: {
      url: params.url,
      auth_header: params.authHeader ?? null,
      channel_id: params.channelId,
      attachment_id: params.attachmentId,
      file_key_b64: params.fileKeyB64,
      nonce_b64: params.nonceB64,
      is_preview: Boolean(params.isPreview),
      expected_sha384_hex: params.expectedSha384Hex ?? null,
      pad_v: params.padV ?? 0,
      max_plaintext_bytes: params.maxPlaintextBytes ?? null,
      max_response_bytes: params.maxResponseBytes ?? null,
      timeout_ms: params.timeoutMs ?? null,
      suggested_filename: params.suggestedFilename ?? null,
      save_token: params.saveToken ?? null,
    },
  });
}

export async function p2pRecvOpen(params: {
  transferId: string;
  suggestedFilename: string;
  expectedSize: number;
  expectedSha384: string;
}): Promise<void> {
  await invoke("p2p_recv_open", params);
}

export async function p2pRecvWriteChunk(transferId: string, chunk: Uint8Array): Promise<number> {
  return invoke<number>("p2p_recv_write_chunk", chunk, { headers: { "x-cf-transfer-id": transferId } });
}

export async function p2pRecvFinalizeToSave(transferId: string, saveToken?: string): Promise<string | null> {
  return invoke<string | null>("p2p_recv_finalize_to_save", { transferId, saveToken: saveToken ?? null });
}

export async function p2pRecvAbort(transferId: string): Promise<void> {
  await invoke("p2p_recv_abort", { transferId }).catch(() => {});
}

export function createTauriWsFactory(): WsFactory {
  return (url: string): WsLike => {
    const connId = randomUuid();
    let readyState = 0; // CONNECTING
    const listeners = new Map<string, Array<(ev: any) => void>>();

    const emit = (type: string, ev: any) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    };

    const onEvent = new Channel<WsChannelEvent>();
    onEvent.onmessage = (msg) => {
      if (readyState === 3) return;
      switch (msg.event) {
        case "open":
          readyState = 1;
          emit("open", {});
          break;
        case "message":
          emit("message", { data: msg.data });
          break;
        case "error":
          emit("error", { message: msg.message || "ws error" });
          break;
        case "close":
          readyState = 3;
          emit("close", {
            code: msg.code ?? 1000,
            reason: msg.reason ?? "",
          });
          break;
      }
    };

    void invoke("net_ws_connect", { connId, url, onEvent }).catch((err) => {
      if (readyState === 3) return;
      readyState = 3;
      emit("error", { message: String(err) });
      emit("close", { code: 1006, reason: String(err) });
    });

    return {
      get readyState() {
        return readyState;
      },
      send(data: string) {
        void invoke("net_ws_send", { connId, data });
      },
      close(code?: number, reason?: string) {
        readyState = 2;
        void invoke("net_ws_close", { connId, code: code ?? null, reason: reason ?? null });
      },
      addEventListener(type, listener) {
        const arr = listeners.get(type) ?? [];
        arr.push(listener);
        listeners.set(type, arr);
      },
    };
  };
}
