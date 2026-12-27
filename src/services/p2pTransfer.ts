import { b64Decode, b64Encode, hexEncode, randomUuid, utf8Decode } from "@campfire/sdk/browser";
import type { AccountRuntimeState } from "./accountManager";

const P2P_CHUNK_SIZE = 64 * 1024; // 64 KiB CFP2 chunks

export interface TransferProgress {
  transferId: string;
  filename: string;
  direction: "send" | "receive";
  bytesDone: number;
  bytesTotal: number;
  status: "negotiating" | "transferring" | "done" | "error" | "cancelled";
  error?: string;
}

interface ActiveTransfer {
  pc: RTCPeerConnection;
  fileKey: Uint8Array;
  cancelled: boolean;
  chunks: Uint8Array[];
  expectedIndex: number;
  expectedSha384: string;
  filename: string;
  sizeBytes: number;
  receivedBytes: number;
}

export class P2pTransferManager {
  private transfers = new Map<string, ActiveTransfer>();
  private progressList = new Map<string, TransferProgress>();
  private listeners = new Set<(list: TransferProgress[]) => void>();

  onChange(fn: (list: TransferProgress[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(p: TransferProgress): void {
    this.progressList.set(p.transferId, p);
    for (const fn of this.listeners) fn([...this.progressList.values()]);
  }

  cancel(transferId: string): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    t.cancelled = true;
    t.pc.close();
    t.fileKey.fill(0);
    this.transfers.delete(transferId);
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
    const transferId = randomUuid();
    const fileKey = await acc.client.crypto.randomBytes(32);
    const raw = new Uint8Array(await file.arrayBuffer());
    const sha384 = hexEncode(await acc.client.crypto.sha384(raw));

    const iceServers = await acc.client.getIceServers().catch(() => []);
    const pc = new RTCPeerConnection({ iceServers: iceServers as RTCIceServer[] });
    const dc = pc.createDataChannel("campfire-p2p-file-v1", { ordered: true });
    dc.binaryType = "arraybuffer";

    const tx: ActiveTransfer = {
      pc,
      fileKey,
      cancelled: false,
      chunks: [],
      expectedIndex: 0,
      expectedSha384: sha384,
      filename: file.name,
      sizeBytes: file.size,
      receivedBytes: 0,
    };
    this.transfers.set(transferId, tx);
    this.emit({
      transferId,
      filename: file.name,
      direction: "send",
      bytesDone: 0,
      bytesTotal: file.size,
      status: "negotiating",
    });

    pc.onicecandidate = (ev) => {
      if (!ev.candidate || tx.cancelled) return;
      void acc.client
        .sendP2pSignalEncrypted({
          dmId,
          targetUserId,
          transferId,
          signalType: "ice",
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
              filename: file.name,
              direction: "send",
              bytesDone: offset,
              bytesTotal: raw.byteLength,
              status: isFinal ? "done" : "transferring",
            });
            if (isFinal) break;
          }
        } catch (err) {
          this.emit({
            transferId,
            filename: file.name,
            direction: "send",
            bytesDone: 0,
            bytesTotal: raw.byteLength,
            status: "error",
            error: String(err),
          });
        } finally {
          fileKey.fill(0);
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
        filename: file.name,
        size_bytes: file.size,
        sha384,
        file_key_b64: b64Encode(fileKey),
        mime: file.type || "application/octet-stream",
        chunk_size: P2P_CHUNK_SIZE,
        sdp: offer.sdp,
      },
    });
  }

  async handleIncomingSignal(acc: AccountRuntimeState, eventPayload: Record<string, any>): Promise<void> {
    const plainBytes = await acc.client.decryptP2pSignalEvent(eventPayload);
    const data = JSON.parse(utf8Decode(plainBytes)) as Record<string, any>;
    const transferId = String(eventPayload.transfer_id);
    const dmId = String(eventPayload.dm_id);
    const senderUserId = String(eventPayload.sender_user_id);
    const epoch = Number(eventPayload.epoch);
    const sigType = String(eventPayload.signal_type);

    if (sigType === "offer") {
      const fileKey = b64Decode(String(data.file_key_b64));
      const iceServers = await acc.client.getIceServers().catch(() => []);
      const pc = new RTCPeerConnection({ iceServers: iceServers as RTCIceServer[] });
      const tx: ActiveTransfer = {
        pc,
        fileKey,
        cancelled: false,
        chunks: [],
        expectedIndex: 0,
        expectedSha384: String(data.sha384),
        filename: String(data.filename || "download.bin"),
        sizeBytes: Number(data.size_bytes || 0),
        receivedBytes: 0,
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
        void acc.client
          .sendP2pSignalEncrypted({
            dmId,
            targetUserId: senderUserId,
            transferId,
            signalType: "ice",
            epoch,
            payload: { candidate: ev.candidate },
          })
          .catch(() => {});
      };

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        dc.binaryType = "arraybuffer";
        dc.onmessage = (msgEv) => {
          if (tx.cancelled) return;
          void (async () => {
            try {
              const frame = new Uint8Array(msgEv.data as ArrayBuffer);
              const { plaintext, isFinal } = await acc.client.crypto.decodeP2pChunk({
                transferId,
                fileKey: tx.fileKey,
                expectedChunkIndex: tx.expectedIndex,
                frame,
              });
              tx.expectedIndex += 1;
              tx.chunks.push(plaintext);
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
                const combined = new Uint8Array(tx.receivedBytes);
                let off = 0;
                for (const c of tx.chunks) {
                  combined.set(c, off);
                  off += c.byteLength;
                }
                const digest = hexEncode(await acc.client.crypto.sha384(combined));
                if (digest !== tx.expectedSha384.toLowerCase()) {
                  throw new Error("P2P file SHA-384 integrity mismatch");
                }
                const url = URL.createObjectURL(new Blob([combined], { type: "application/octet-stream" }));
                const a = document.createElement("a");
                a.href = url;
                a.download = tx.filename.replace(/[\\/:*?"<>|]/g, "_");
                a.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 5000);
                this.emit({
                  transferId,
                  filename: tx.filename,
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
          })();
        };
      };

      await pc.setRemoteDescription({ type: "offer", sdp: String(data.sdp) });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await acc.client.sendP2pSignalEncrypted({
        dmId,
        targetUserId: senderUserId,
        transferId,
        signalType: "answer",
        epoch,
        payload: { sdp: answer.sdp },
      });
    } else if (sigType === "answer") {
      const tx = this.transfers.get(transferId);
      if (tx) await tx.pc.setRemoteDescription({ type: "answer", sdp: String(data.sdp) });
    } else if (sigType === "ice") {
      const tx = this.transfers.get(transferId);
      if (tx && data.candidate) await tx.pc.addIceCandidate(data.candidate as RTCIceCandidateInit);
    }
  }
}
