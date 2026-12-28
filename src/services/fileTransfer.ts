import { b64Decode, b64Encode, randomUuid } from "@campfire/sdk/browser";
import { sanitizeDownloadFilename } from "../utils/filename";
import type { AccountRuntimeState } from "./accountManager";
import type { AttachmentMeta } from "../types";

const MAX_PREVIEW_DIM = 320;
const MAX_DECODE_DIM = 4096;
const MAX_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_BYTES = 32 * 1024 * 1024;

function isAllowedImageMagic(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

/**
 * Re-encodes PNG/JPEG/WebP via an offscreen canvas to strip EXIF/GPS metadata
 * and produce a bounded <= 320px thumbnail preview.
 */
async function createStrippedPreview(file: File): Promise<Uint8Array | null> {
  if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) return null;
  try {
    const bmp = await createImageBitmap(file);
    if (bmp.width > MAX_DECODE_DIM || bmp.height > MAX_DECODE_DIM) {
      bmp.close();
      return null;
    }
    const scale = Math.min(1, MAX_PREVIEW_DIM / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.8));
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  }
}

export class AttachmentCache {
  private previews = new Map<string, { url: string; bytes: number }>();
  private previewBytes = 0;
  private blobs = new Map<string, Uint8Array>();
  private blobBytes = 0;

  getPreviewUrl(attachmentId: string): string | undefined {
    return this.previews.get(attachmentId)?.url;
  }

  async uploadEncryptedAttachment(
    acc: AccountRuntimeState,
    channelId: string,
    file: File,
  ): Promise<{ suggestP2p: boolean; meta?: AttachmentMeta }> {
    const cap = acc.payload.max_upload_bytes ?? 25 * 1024 * 1024;
    if (file.size > cap) {
      return { suggestP2p: true };
    }
    const raw = new Uint8Array(await file.arrayBuffer());
    const attachmentId = randomUuid();
    const enc = await acc.client.crypto.encryptAttachmentBlob({
      plaintext: raw,
      channelId,
      attachmentId,
      isPreview: false,
      pad: true,
    });
    const uploaded = await acc.client.uploadAttachment(
      channelId,
      enc.ciphertext,
      attachmentId,
    );

    let previewId: string | null = null;
    let previewNonceB64: string | null = null;
    let previewSha: string | null = null;
    let previewPadV: number | undefined;
    const previewBytes = await createStrippedPreview(file);
    if (previewBytes) {
      const pid = randomUuid();
      const pEnc = await acc.client.crypto.encryptAttachmentBlob({
        plaintext: previewBytes,
        channelId,
        attachmentId: pid,
        fileKey: enc.fileKey,
        isPreview: true,
        pad: true,
      });
      await acc.client.uploadAttachment(channelId, pEnc.ciphertext, pid);
      previewId = pid;
      previewNonceB64 = b64Encode(pEnc.nonce);
      previewSha = pEnc.sha384Hex;
      previewPadV = pEnc.padV ?? 1;
    }

    const meta: AttachmentMeta = {
      attachment_id: String((uploaded as any).id ?? attachmentId),
      filename: file.name.slice(0, 128),
      mime_type: file.type || "application/octet-stream",
      size_bytes: file.size,
      file_key_b64: b64Encode(enc.fileKey),
      nonce_b64: b64Encode(enc.nonce),
      sha384_hex: enc.sha384Hex,
      preview_attachment_id: previewId,
      preview_nonce_b64: previewNonceB64,
      preview_sha384_hex: previewSha,
      pad_v: enc.padV ?? 1,
      ...(previewPadV !== undefined ? { preview_pad_v: previewPadV } : {}),
    };
    enc.fileKey.fill(0);
    return { suggestP2p: false, meta };
  }

  async downloadAndSave(
    acc: AccountRuntimeState,
    channelId: string,
    meta: AttachmentMeta,
  ): Promise<void> {
    let plain = this.blobs.get(meta.attachment_id);
    if (!plain) {
      const ct = await acc.client.downloadAttachment(meta.attachment_id);
      plain = await acc.client.crypto.decryptAttachmentBlob({
        ciphertext: ct,
        channelId,
        attachmentId: meta.attachment_id,
        fileKey: b64Decode(meta.file_key_b64),
        nonce: b64Decode(meta.nonce_b64),
        isPreview: false,
        expectedSha384Hex: meta.sha384_hex,
        padV: meta.pad_v ?? 0,
      });
      if (plain.byteLength <= MAX_ATTACHMENT_CACHE_BYTES) {
        while (this.blobBytes + plain.byteLength > MAX_ATTACHMENT_CACHE_BYTES && this.blobs.size > 0) {
          const oldest = this.blobs.keys().next().value;
          if (!oldest) break;
          this.blobBytes -= this.blobs.get(oldest)!.byteLength;
          this.blobs.delete(oldest);
        }
        this.blobs.set(meta.attachment_id, plain);
        this.blobBytes += plain.byteLength;
      }
    }
    const copy = new Uint8Array(plain.byteLength);
    copy.set(plain);
    const url = URL.createObjectURL(new Blob([copy], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = sanitizeDownloadFilename(meta.filename);
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async fetchPreview(
    acc: AccountRuntimeState,
    channelId: string,
    meta: AttachmentMeta,
  ): Promise<string | null> {
    if (!meta.preview_attachment_id || !meta.preview_nonce_b64) return null;
    const cached = this.previews.get(meta.attachment_id);
    if (cached) return cached.url;
    try {
      const ct = await acc.client.downloadAttachmentPreview(meta.preview_attachment_id);
      const plain = await acc.client.crypto.decryptAttachmentBlob({
        ciphertext: ct,
        channelId,
        attachmentId: meta.preview_attachment_id,
        fileKey: b64Decode(meta.file_key_b64),
        nonce: b64Decode(meta.preview_nonce_b64),
        isPreview: true,
        expectedSha384Hex: meta.preview_sha384_hex ?? undefined,
        padV: meta.preview_pad_v ?? 0,
      });
      const mime = isAllowedImageMagic(plain);
      if (!mime) return null;
      // Encode small <=320px previews as data URLs so they can safely sync to pop-out windows.
      const url = `data:${mime};base64,${b64Encode(plain)}`;
      while (this.previewBytes + url.length > MAX_PREVIEW_CACHE_BYTES && this.previews.size > 0) {
        const oldest = this.previews.keys().next().value;
        if (!oldest) break;
        const entry = this.previews.get(oldest)!;
        this.previewBytes -= entry.bytes;
        this.previews.delete(oldest);
      }
      this.previews.set(meta.attachment_id, { url, bytes: url.length });
      this.previewBytes += url.length;
      return url;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.previews.clear();
    this.blobs.clear();
    this.previewBytes = 0;
    this.blobBytes = 0;
  }
}
