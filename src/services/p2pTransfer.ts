import {
  b64Decode,
  b64Encode,
  hexEncode,
  randomUuid,
  selectSafeIceConfig,
  utf8Decode,
} from "@campfire/sdk/browser";
import {
  p2pRecvAbort,
  p2pRecvFinalizeToSave,
  p2pRecvOpen,
  p2pRecvWriteChunk,
} from "../sdk/tauriAdapters.ts";
import { sanitizeDownloadFilename } from "../utils/filename.ts";
import type { AccountRuntimeState } from "./accountManager";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const P2P_CHUNK_SIZE = 64 * 1024; // 64 KiB CFP2 chunks
export const MAX_P2P_FILE_BYTES = 256 * 1024 * 1024; // 256 MiB receiver safety cap
const DC_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB backpressure high-water mark
const DC_LOW_WATER_MARK = 256 * 1024; // 256 KiB resume threshold
const SHA384_HEX_RE = /^[0-9a-f]{96}$/i;

export interface TransferProgress {
  transferId: string;
  filename: string;
  direction: "send" | "receive";
  bytesDone: number;
  bytesTotal: number;
  status: "negotiating" | "transferring" | "done" | "error" | "cancelled";
  error?: string;
}

export interface IncomingP2pOffer {
  transferId: string;
  accountKey: string;
  dmId: string;
  senderUserId: string;
  senderName: string;
  epoch: number;
  filename: string;
  sizeBytes: number;
  sha384: string;
  fileKeyB64: string;
  sdp: string;
}

/**
 * Serializes async work items strictly in FIFO order so bursty DataChannel
 * deliveries never race chunk index checks or buffer writes.
 */
export function createSequentialQueue(): {
  enqueue(task: () => Promise<void>): Promise<void>;
} {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(task: () => Promise<void>): Promise<void> {
      const next = tail.then(task, task);
      tail = next.catch(() => {});
      return next;
    },
  };
}

export function validateIncomingChunkSize(
  receivedBytes: number,
  chunkByteLength: number,
  declaredSizeBytes: number,
  maxBytes = MAX_P2P_FILE_BYTES,
): void {
  const nextTotal = receivedBytes + chunkByteLength;
  if (nextTotal > maxBytes) {
    throw new Error(`P2P transfer exceeded maximum allowed size (${maxBytes} bytes)`);
  }
  if (declaredSizeBytes > 0 && nextTotal > declaredSizeBytes) {
    throw new Error(
      `P2P transfer exceeded declared size (${nextTotal} > ${declaredSizeBytes} bytes)`,
    );
  }
}

interface PendingOfferEntry {
  acc: AccountRuntimeState;
  offer: IncomingP2pOffer;
  bufferedIce: RTCIceCandidateInit[];
}

interface ActiveTransfer {
  pc: RTCPeerConnection;
  acc: AccountRuntimeState;
  dmId: string;
  peerUserId: string;
  epoch: number;
  fileKey: Uint8Array;
  cancelled: boolean;
  chunks: Uint8Array[];
  expectedIndex: number;
  expectedSha384: string;
  filename: string;
  sizeBytes: number;
  receivedBytes: number;
  useDiskStream: boolean;
  queue: ReturnType<typeof createSequentialQueue>;
}

function waitForBufferDrain(
  dc: RTCDataChannel,
  thresholdBytes: number,
  isCancelled: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  if (dc.bufferedAmount <= thresholdBytes || dc.readyState !== "open" || isCancelled()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", finish);
      resolve();
    };
    const onLow = () => {
      if (dc.bufferedAmount <= thresholdBytes || isCancelled()) {
        finish();
      }
    };
    const timer = window.setTimeout(finish, timeoutMs);
    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", finish);
  });
}

export class P2pTransferManager {
  private transfers = new Map<string, ActiveTransfer>();
  private pendingOffers = new Map<string, PendingOfferEntry>();
  private progressList = new Map<string, TransferProgress>();
  private listeners = new Set<(list: TransferProgress[]) => void>();
  private offerListeners = new Set<(offer: IncomingP2pOffer) => void>();

  onChange(fn: (list: TransferProgress[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onIncomingOffer(fn: (offer: IncomingP2pOffer) => void): () => void {
    this.offerListeners.add(fn);
    return () => this.offerListeners.delete(fn);
  }

  private emit(p: TransferProgress): void {
    this.progressList.set(p.transferId, p);
    for (const fn of this.listeners) fn([...this.progressList.values()]);
  }

  cancel(transferId: string): void {
    const pending = this.pendingOffers.get(transferId);
    if (pending) {
      this.pendingOffers.delete(transferId);
      void pending.acc.client
        .sendP2pSignalEncrypted({
          dmId: pending.offer.dmId,
          targetUserId: pending.offer.senderUserId,
          transferId,
          signalType: "cancel",
          epoch: pending.offer.epoch,
          payload: {},
        })
        .catch(() => {});
    }
    const t = this.transfers.get(transferId);
    if (!t) return;
    t.cancelled = true;
    t.chunks = [];
    t.pc.close();
    t.fileKey.fill(0);
    this.transfers.delete(transferId);
    void t.acc.client
      .sendP2pSignalEncrypted({
        dmId: t.dmId,
        targetUserId: t.peerUserId,
        transferId,
        signalType: "cancel",
        epoch: t.epoch,
        payload: {},
      })
      .catch(() => {});
    const prev = this.progressList.get(transferId);
    if (prev) this.emit({ ...prev, status: "cancelled" });
  }

  async sendFileDirect(
    acc: AccountRuntimeState,
    dmId: string,
    targetUserId: string,
    epoch: number,
    file: File,
  ): Promise<void> {
    if (file.size > MAX_P2P_FILE_BYTES) {
      throw new Error(`File exceeds ${MAX_P2P_FILE_BYTES / (1024 * 1024)} MiB P2P limit.`);
    }
    const safeName = sanitizeDownloadFilename(file.name);
    const transferId = randomUuid();
    const fileKey = await acc.client.crypto.randomBytes(32);
    const raw = new Uint8Array(await file.arrayBuffer());
    const sha384 = hexEncode(await acc.client.crypto.sha384(raw));

    const iceServers = await acc.client.getIceServers().catch(() => []);
    const dmMeta = acc.dms.find((d) => d.dm_id === dmId || d.channel_id === dmId);
    const iceSel = selectSafeIceConfig(iceServers as any[], dmMeta);
    if (iceSel.mode === "blocked_no_turn" || !iceSel.rtcConfig) {
      fileKey.fill(0);
      throw new Error(
        "Direct P2P file transfer is blocked on non-peered DMs without a TURN relay to protect your IP. Choose a file under the server upload limit to send encrypted, or ask your server admin to enable a TURN relay.",
      );
    }
    const pc = new RTCPeerConnection(iceSel.rtcConfig as RTCConfiguration);
    const dc = pc.createDataChannel("campfire-p2p-file-v1", { ordered: true });
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = DC_LOW_WATER_MARK;

    const tx: ActiveTransfer = {
      pc,
      acc,
      dmId,
      peerUserId: targetUserId,
      epoch,
      fileKey,
      cancelled: false,
      chunks: [],
      expectedIndex: 0,
      expectedSha384: sha384,
      filename: safeName,
      sizeBytes: file.size,
      receivedBytes: 0,
      useDiskStream: false,
      queue: createSequentialQueue(),
    };
    this.transfers.set(transferId, tx);
    this.emit({
      transferId,
      filename: safeName,
      direction: "send",
      bytesDone: 0,
      bytesTotal: file.size,
      status: "negotiating",
    });

    pc.onicecandidate = (ev) => {
      if (!ev.candidate || tx.cancelled) return;
      if (iceSel.mode === "relay_only") {
        const c = String(ev.candidate.candidate || "").toLowerCase();
        if (!c.includes(" typ relay")) return;
      }
      void acc.client
        .sendP2pSignalEncrypted({
          dmId,
          targetUserId,
          transferId,
          signalType: "ice_candidate",
          epoch,
          payload: { candidate: ev.candidate },
        })
        .catch(() => {});
    };

    dc.onopen = () => {
      void (async () => {
        try {
          let offset = 0;
          let idx = 0;
          while (offset < raw.byteLength || (raw.byteLength === 0 && idx === 0)) {
            if (tx.cancelled) return;
            if (dc.bufferedAmount > DC_HIGH_WATER_MARK) {
              await waitForBufferDrain(dc, DC_LOW_WATER_MARK, () => tx.cancelled);
              if (tx.cancelled) return;
            }
            const end = Math.min(raw.byteLength, offset + P2P_CHUNK_SIZE);
            const slice = raw.subarray(offset, end);
            const isFinal = end >= raw.byteLength;
            const frame = await acc.client.crypto.encodeP2pChunk({
              transferId,
              fileKey,
              chunkIndex: idx,
              plaintext: slice,
              isFinal,
            });
            const frameBuf = new ArrayBuffer(frame.byteLength);
            new Uint8Array(frameBuf).set(frame);
            dc.send(frameBuf);
            offset = end;
            idx += 1;
            this.emit({
              transferId,
              filename: safeName,
              direction: "send",
              bytesDone: offset,
              bytesTotal: raw.byteLength,
              status: isFinal ? "done" : "transferring",
            });
            if (isFinal) break;
          }
          await waitForBufferDrain(dc, 0, () => tx.cancelled, 10_000);
        } catch (err) {
          this.emit({
            transferId,
            filename: safeName,
            direction: "send",
            bytesDone: 0,
            bytesTotal: raw.byteLength,
            status: "error",
            error: String(err),
          });
        } finally {
          fileKey.fill(0);
          pc.close();
          this.transfers.delete(transferId);
        }
      })();
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await acc.client.sendP2pSignalEncrypted({
      dmId,
      targetUserId,
      transferId,
      signalType: "offer",
      epoch,
      payload: {
        transfer_id: transferId,
        filename: safeName,
        size_bytes: file.size,
        sha384,
        file_key_b64: b64Encode(fileKey),
        mime: file.type || "application/octet-stream",
        chunk_size: P2P_CHUNK_SIZE,
        sdp: offer.sdp,
      },
    });
  }

  async acceptOffer(transferId: string): Promise<void> {
    const pending = this.pendingOffers.get(transferId);
    if (!pending) return;
    this.pendingOffers.delete(transferId);

    const { acc, offer, bufferedIce } = pending;
    if (offer.sizeBytes > MAX_P2P_FILE_BYTES) {
      throw new Error(`Offered P2P file exceeds ${MAX_P2P_FILE_BYTES / (1024 * 1024)} MiB limit`);
    }

    const fileKey = b64Decode(offer.fileKeyB64);
    const iceServers = await acc.client.getIceServers().catch(() => []);
    const dmMeta = acc.dms.find((d) => d.dm_id === offer.dmId || d.channel_id === offer.dmId);
    const iceSel = selectSafeIceConfig(iceServers as any[], dmMeta);
    if (iceSel.mode === "blocked_no_turn" || !iceSel.rtcConfig) {
      fileKey.fill(0);
      throw new Error(
        "Direct P2P file receive is blocked on non-peered DMs without a TURN relay to protect your IP. Ask the sender for a smaller encrypted attachment or link, or ask your admin to enable a TURN relay.",
      );
    }
    const pc = new RTCPeerConnection(iceSel.rtcConfig as RTCConfiguration);
    const useDiskStream = isTauriRuntime();
    if (useDiskStream) {
      await p2pRecvOpen({
        transferId,
        suggestedFilename: sanitizeDownloadFilename(offer.filename),
        expectedSize: offer.sizeBytes,
        expectedSha384: offer.sha384.toLowerCase(),
      });
    }
    const tx: ActiveTransfer = {
      pc,
      acc,
      dmId: offer.dmId,
      peerUserId: offer.senderUserId,
      epoch: offer.epoch,
      fileKey,
      cancelled: false,
      chunks: [],
      expectedIndex: 0,
      expectedSha384: offer.sha384.toLowerCase(),
      filename: offer.filename,
      sizeBytes: offer.sizeBytes,
      receivedBytes: 0,
      useDiskStream,
      queue: createSequentialQueue(),
    };
    this.transfers.set(transferId, tx);
    this.emit({
      transferId,
      filename: tx.filename,
      direction: "receive",
      bytesDone: 0,
      bytesTotal: tx.sizeBytes,
      status: "negotiating",
    });

    pc.onicecandidate = (ev) => {
      if (!ev.candidate || tx.cancelled) return;
      if (iceSel.mode === "relay_only") {
        const c = String(ev.candidate.candidate || "").toLowerCase();
        if (!c.includes(" typ relay")) return;
      }
      void acc.client
        .sendP2pSignalEncrypted({
          dmId: offer.dmId,
          targetUserId: offer.senderUserId,
          transferId,
          signalType: "ice_candidate",
          epoch: offer.epoch,
          payload: { candidate: ev.candidate },
        })
        .catch(() => {});
    };

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      dc.binaryType = "arraybuffer";
      dc.onmessage = (msgEv) => {
        if (tx.cancelled) return;
        const frame = new Uint8Array(msgEv.data as ArrayBuffer);
        void tx.queue.enqueue(async () => {
          if (tx.cancelled) return;
          try {
            const { plaintext, isFinal } = await acc.client.crypto.decodeP2pChunk({
              transferId,
              fileKey: tx.fileKey,
              expectedChunkIndex: tx.expectedIndex,
              frame,
            });
            validateIncomingChunkSize(tx.receivedBytes, plaintext.byteLength, tx.sizeBytes);
            tx.expectedIndex += 1;
            if (tx.useDiskStream) {
              await p2pRecvWriteChunk(transferId, plaintext);
            } else {
              tx.chunks.push(plaintext);
            }
            tx.receivedBytes += plaintext.byteLength;
            this.emit({
              transferId,
              filename: tx.filename,
              direction: "receive",
              bytesDone: tx.receivedBytes,
              bytesTotal: tx.sizeBytes,
              status: "transferring",
            });
            if (isFinal) {
              if (tx.sizeBytes > 0 && tx.receivedBytes !== tx.sizeBytes) {
                throw new Error(
                  `P2P file size mismatch: expected ${tx.sizeBytes}, received ${tx.receivedBytes}`,
                );
              }
              const safeName = sanitizeDownloadFilename(tx.filename);
              if (tx.useDiskStream) {
                await p2pRecvFinalizeToSave(transferId);
              } else {
                const combined = new Uint8Array(tx.receivedBytes);
                let off = 0;
                for (let i = 0; i < tx.chunks.length; i += 1) {
                  const c = tx.chunks[i];
                  combined.set(c, off);
                  off += c.byteLength;
                  tx.chunks[i] = new Uint8Array(0);
                }
                tx.chunks = [];
                const digest = hexEncode(await acc.client.crypto.sha384(combined));
                if (digest !== tx.expectedSha384) {
                  throw new Error("P2P file SHA-384 integrity mismatch");
                }
                const url = URL.createObjectURL(
                  new Blob([combined], { type: "application/octet-stream" }),
                );
                const a = document.createElement("a");
                a.href = url;
                a.download = safeName;
                a.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 5000);
              }
              this.emit({
                transferId,
                filename: safeName,
                direction: "receive",
                bytesDone: tx.receivedBytes,
                bytesTotal: tx.sizeBytes,
                status: "done",
              });
              tx.fileKey.fill(0);
              pc.close();
              this.transfers.delete(transferId);
            }
          } catch (err) {
            tx.cancelled = true;
            tx.chunks = [];
            if (tx.useDiskStream) {
              await p2pRecvAbort(transferId);
            }
            tx.fileKey.fill(0);
            pc.close();
            this.transfers.delete(transferId);
            this.emit({
              transferId,
              filename: tx.filename,
              direction: "receive",
              bytesDone: tx.receivedBytes,
              bytesTotal: tx.sizeBytes,
              status: "error",
              error: String(err),
            });
          }
        });
      };
    };

    try {
      await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
      for (const cand of bufferedIce) {
        await pc.addIceCandidate(cand).catch(() => {});
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await acc.client.sendP2pSignalEncrypted({
        dmId: offer.dmId,
        targetUserId: offer.senderUserId,
        transferId,
        signalType: "sdp_answer",
        epoch: offer.epoch,
        payload: { sdp: answer.sdp },
      });
    } catch (err) {
      tx.cancelled = true;
      tx.chunks = [];
      if (tx.useDiskStream) {
        void p2pRecvAbort(transferId);
      }
      tx.fileKey.fill(0);
      pc.close();
      this.transfers.delete(transferId);
      throw err;
    }
  }

  async declineOffer(transferId: string): Promise<void> {
    const pending = this.pendingOffers.get(transferId);
    if (!pending) return;
    this.pendingOffers.delete(transferId);
    await pending.acc.client
      .sendP2pSignalEncrypted({
        dmId: pending.offer.dmId,
        targetUserId: pending.offer.senderUserId,
        transferId,
        signalType: "decline",
        epoch: pending.offer.epoch,
        payload: {},
      })
      .catch(() => {});
  }

  async handleIncomingSignal(
    acc: AccountRuntimeState,
    eventPayload: Record<string, any>,
  ): Promise<void> {
    const plainBytes = await acc.client.decryptP2pSignalEvent(eventPayload);
    const data = JSON.parse(utf8Decode(plainBytes)) as Record<string, any>;
    const transferId = String(eventPayload.transfer_id);
    const dmId = String(eventPayload.dm_id);
    const senderUserId = String(eventPayload.sender_user_id);
    const epoch = Number(eventPayload.epoch);
    const sigType = String(eventPayload.signal_type);

    if (sigType === "offer") {
      const sizeBytes = Number(data.size_bytes ?? -1);
      const sha384 = String(data.sha384 ?? "").trim().toLowerCase();
      const fileKeyB64 = String(data.file_key_b64 ?? "");
      const sdp = String(data.sdp ?? "");
      if (!Number.isInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_P2P_FILE_BYTES) {
        throw new Error(`Rejected incoming P2P offer with invalid size (${sizeBytes} bytes)`);
      }
      if (!SHA384_HEX_RE.test(sha384) || !fileKeyB64 || !sdp) {
        throw new Error("Rejected malformed incoming P2P offer");
      }
      const senderName =
        acc.friends.find((f) => f.peer_user_id === senderUserId)?.display_name ||
        acc.friends.find((f) => f.peer_user_id === senderUserId)?.peer_handle ||
        senderUserId.slice(0, 8);
      const offer: IncomingP2pOffer = {
        transferId,
        accountKey: acc.accountKey,
        dmId,
        senderUserId,
        senderName,
        epoch,
        filename: sanitizeDownloadFilename(String(data.filename || "download.bin")),
        sizeBytes,
        sha384,
        fileKeyB64,
        sdp,
      };
      this.pendingOffers.set(transferId, { acc, offer, bufferedIce: [] });
      for (const fn of this.offerListeners) fn(offer);
      return;
    }

    if (sigType === "sdp_answer" || sigType === "answer") {
      const tx = this.transfers.get(transferId);
      if (tx) await tx.pc.setRemoteDescription({ type: "answer", sdp: String(data.sdp) });
      return;
    }

    if (sigType === "ice_candidate" || sigType === "ice") {
      if (!data.candidate) return;
      const tx = this.transfers.get(transferId);
      if (tx) {
        await tx.pc.addIceCandidate(data.candidate as RTCIceCandidateInit);
        return;
      }
      const pending = this.pendingOffers.get(transferId);
      if (pending && pending.bufferedIce.length < 64) {
        pending.bufferedIce.push(data.candidate as RTCIceCandidateInit);
      }
      return;
    }

    if (sigType === "decline" || sigType === "cancel") {
      this.pendingOffers.delete(transferId);
      const tx = this.transfers.get(transferId);
      if (tx) {
        tx.cancelled = true;
        tx.chunks = [];
        tx.pc.close();
        tx.fileKey.fill(0);
        this.transfers.delete(transferId);
        const prev = this.progressList.get(transferId);
        if (prev) {
          this.emit({
            ...prev,
            status: sigType === "decline" ? "error" : "cancelled",
            error: sigType === "decline" ? "Declined by peer" : undefined,
          });
        }
      }
    }
  }
}
