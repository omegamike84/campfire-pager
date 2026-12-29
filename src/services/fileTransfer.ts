import { b64Decode, b64Encode, randomUuid } from "@campfire/sdk/browser";
import { sanitizeDownloadFilename } from "../utils/filename.ts";
import {
  streamDownloadAndDecryptAttachment,
  streamDownloadAndDecryptAttachmentToPath,
  streamEncryptAndUploadAttachment,
} from "../sdk/tauriAdapters.ts";
import type { AccountRuntimeState } from "./accountManager";
import type { AttachmentMeta } from "../types";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function authHeaderFor(acc: AccountRuntimeState): string | undefined {
  const token = acc.client.getAccessToken?.();
  return token ? `Bearer ${token}` : undefined;
}

const MAX_PREVIEW_DIM = 320;
const MAX_DECODE_DIM = 4096;
const MAX_IMAGE_PIXELS = 16_777_216;
const MAX_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_BYTES = 32 * 1024 * 1024;

/** Parse PNG/JPEG/GIF/WebP header dimensions without decoding pixels (bomb guard). */
function readImageHeaderDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const len = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  // PNG IHDR
  if (len >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  // GIF LSD
  if (len >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  // JPEG SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (len >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let off = 2;
    while (off + 9 < len) {
      if (bytes[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = bytes[off + 1];
      if (marker === 0xff) {
        off += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const segLen = view.getUint16(off + 2, false);
      if (segLen < 2 || off + 2 + segLen > len) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { height: view.getUint16(off + 5, false), width: view.getUint16(off + 7, false) };
      }
      off += 2 + segLen;
    }
    return null;
  }
  // WebP VP8X / VP8 / VP8L
  if (
    len >= 30 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === "VP8X" && len >= 30) {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8L" && len >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      };
    }
    if (chunk === "VP8 " && len >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
  }
  return null;
}

function isSafeImageHeader(bytes: Uint8Array): boolean {
  const dims = readImageHeaderDimensions(bytes);
  if (!dims || dims.width < 1 || dims.height < 1) return false;
  if (dims.width > MAX_DECODE_DIM || dims.height > MAX_DECODE_DIM) return false;
  return dims.width * dims.height <= MAX_IMAGE_PIXELS;
}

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
 * Re-encodes PNG/JPEG/WebP via an offscreen canvas to strip EXIF/GPS metadata.
 * Always validates container header pixel dimensions BEFORE decoding.
 */
async function stripMainImageExif(_file: File, raw: Uint8Array): Promise<Uint8Array> {
  const detectedMime = isAllowedImageMagic(raw);
  if (!detectedMime) return raw;
  if (!isSafeImageHeader(raw)) {
    throw new Error("Image dimensions exceed safety limits or header is invalid.");
  }
  const bmp = await createImageBitmap(new Blob([raw.slice()], { type: detectedMime }));
  try {
    if (bmp.width > MAX_DECODE_DIM || bmp.height > MAX_DECODE_DIM || bmp.width * bmp.height > MAX_IMAGE_PIXELS) {
      throw new Error("Image dimensions exceed safety limits.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Failed to strip image metadata: canvas 2D context unavailable.");
    }
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, detectedMime, detectedMime === "image/png" ? undefined : 0.92),
    );
    if (!blob) {
      throw new Error("Failed to strip image metadata: canvas re-encoding failed.");
    }
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bmp.close();
  }
}

async function createStrippedPreview(file: File, safeRaw: Uint8Array): Promise<Uint8Array | null> {
  if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) return null;
  if (!isSafeImageHeader(safeRaw)) return null;
  try {
    const bmp = await createImageBitmap(new Blob([safeRaw.slice()], { type: file.type }));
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
    const rawOrig = new Uint8Array(await file.arrayBuffer());
    const raw = await stripMainImageExif(file, rawOrig);
    const attachmentId = randomUuid();
    const useStreaming = isTauriRuntime() && Boolean(acc.client.baseUrl);
    const authHeader = authHeaderFor(acc);

    let resolvedAttachmentId = attachmentId;
    let fileKey: Uint8Array;
    let nonce: Uint8Array;
    let sha384Hex: string;
    let padV = 1;

    if (useStreaming) {
      const baseUrl = acc.client.baseUrl.replace(/\/+$/, "");
      const up = await streamEncryptAndUploadAttachment({
        url: `${baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/attachments`,
        authHeader,
        channelId,
        attachmentId,
        isPreview: false,
        pad: true,
        plaintext: raw,
      });
      if (up.status < 200 || up.status >= 300) {
        up.fileKey.fill(0);
        throw new Error(`Attachment upload failed (HTTP ${up.status})`);
      }
      try {
        const parsed = JSON.parse(up.serverBody) as {
          attachment_id?: string | number;
          id?: string | number;
        };
        const candidate = parsed.attachment_id ?? parsed.id;
        if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
          resolvedAttachmentId = String(candidate);
        }
      } catch {
        resolvedAttachmentId = up.attachmentId || attachmentId;
      }
      fileKey = up.fileKey;
      nonce = up.nonce;
      sha384Hex = up.sha384Hex;
      padV = up.padV || 1;
    } else {
      const enc = await acc.client.crypto.encryptAttachmentBlob({
        plaintext: raw,
        channelId,
        attachmentId,
        isPreview: false,
        pad: true,
      });
      let uploaded: Record<string, unknown>;
      try {
        uploaded = await acc.client.uploadAttachment(
          channelId,
          enc.ciphertext,
          attachmentId,
        );
      } catch (err) {
        enc.fileKey.fill(0);
        throw err;
      }
      const candidate = uploaded.attachment_id ?? uploaded.id;
      resolvedAttachmentId =
        candidate !== undefined && candidate !== null && String(candidate).trim() !== ""
          ? String(candidate)
          : attachmentId;
      fileKey = enc.fileKey;
      nonce = enc.nonce;
      sha384Hex = enc.sha384Hex;
      padV = enc.padV ?? 1;
    }

    try {
      let previewId: string | null = null;
      let previewNonceB64: string | null = null;
      let previewSha: string | null = null;
      let previewPadV: number | undefined;
      const previewBytes = await createStrippedPreview(file, raw);
      if (previewBytes) {
        if (useStreaming) {
          const baseUrl = acc.client.baseUrl.replace(/\/+$/, "");
          const pUp = await streamEncryptAndUploadAttachment({
            url: `${baseUrl}/api/v1/attachments/${encodeURIComponent(resolvedAttachmentId)}/preview`,
            authHeader,
            channelId,
            attachmentId: resolvedAttachmentId,
            isPreview: true,
            fileKey,
            pad: true,
            plaintext: previewBytes,
          });
          try {
            if (pUp.status < 200 || pUp.status >= 300) {
              throw new Error(`Attachment preview upload failed (HTTP ${pUp.status})`);
            }
            previewId = resolvedAttachmentId;
            previewNonceB64 = b64Encode(pUp.nonce);
            previewSha = pUp.sha384Hex;
            previewPadV = pUp.padV || 1;
          } finally {
            if (pUp.fileKey !== fileKey) pUp.fileKey.fill(0);
          }
        } else {
          const pEnc = await acc.client.crypto.encryptAttachmentBlob({
            plaintext: previewBytes,
            channelId,
            attachmentId: resolvedAttachmentId,
            fileKey,
            isPreview: true,
            pad: true,
          });
          try {
            await acc.client.uploadAttachmentPreview(resolvedAttachmentId, pEnc.ciphertext);
            previewId = resolvedAttachmentId;
            previewNonceB64 = b64Encode(pEnc.nonce);
            previewSha = pEnc.sha384Hex;
            previewPadV = pEnc.padV ?? 1;
          } finally {
            if (pEnc.fileKey !== fileKey) pEnc.fileKey.fill(0);
          }
        }
      }

      const meta: AttachmentMeta = {
        attachment_id: resolvedAttachmentId,
        filename: file.name.slice(0, 128),
        mime_type: file.type || "application/octet-stream",
        size_bytes: file.size,
        file_key_b64: b64Encode(fileKey),
        nonce_b64: b64Encode(nonce),
        sha384_hex: sha384Hex,
        preview_attachment_id: previewId,
        preview_nonce_b64: previewNonceB64,
        preview_sha384_hex: previewSha,
        pad_v: padV,
        ...(previewPadV !== undefined ? { preview_pad_v: previewPadV } : {}),
      };
      return { suggestP2p: false, meta };
    } finally {
      fileKey.fill(0);
    }
  }

  async downloadAndSave(
    acc: AccountRuntimeState,
    channelId: string,
    meta: AttachmentMeta,
  ): Promise<void> {
    let plain = this.blobs.get(meta.attachment_id);
    if (!plain) {
      if (isTauriRuntime() && acc.client.baseUrl) {
        const baseUrl = acc.client.baseUrl.replace(/\/+$/, "");
        await streamDownloadAndDecryptAttachmentToPath({
          url: `${baseUrl}/api/v1/attachments/${encodeURIComponent(meta.attachment_id)}`,
          authHeader: authHeaderFor(acc),
          channelId,
          attachmentId: meta.attachment_id,
          fileKeyB64: meta.file_key_b64,
          nonceB64: meta.nonce_b64,
          isPreview: false,
          expectedSha384Hex: meta.sha384_hex,
          padV: meta.pad_v ?? 0,
          suggestedFilename: sanitizeDownloadFilename(meta.filename),
        });
        return;
      }
        const ct = await acc.client.downloadAttachment(meta.attachment_id);
        const fileKey = b64Decode(meta.file_key_b64);
        try {
          plain = await acc.client.crypto.decryptAttachmentBlob({
            ciphertext: ct,
            channelId,
            attachmentId: meta.attachment_id,
            fileKey,
            nonce: b64Decode(meta.nonce_b64),
            isPreview: false,
            expectedSha384Hex: meta.sha384_hex,
            padV: meta.pad_v ?? 0,
          });
        } finally {
          fileKey.fill(0);
        }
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
      let plain: Uint8Array;
      if (isTauriRuntime() && acc.client.baseUrl) {
        const baseUrl = acc.client.baseUrl.replace(/\/+$/, "");
        plain = await streamDownloadAndDecryptAttachment({
          url: `${baseUrl}/api/v1/attachments/${encodeURIComponent(meta.preview_attachment_id)}/preview`,
          authHeader: authHeaderFor(acc),
          channelId,
          attachmentId: meta.preview_attachment_id,
          fileKeyB64: meta.file_key_b64,
          nonceB64: meta.preview_nonce_b64,
          isPreview: true,
          expectedSha384Hex: meta.preview_sha384_hex ?? undefined,
          padV: meta.preview_pad_v ?? 0,
        });
      } else {
        const ct = await acc.client.downloadAttachmentPreview(meta.preview_attachment_id);
        const fileKey = b64Decode(meta.file_key_b64);
        try {
          plain = await acc.client.crypto.decryptAttachmentBlob({
            ciphertext: ct,
            channelId,
            attachmentId: meta.preview_attachment_id,
            fileKey,
            nonce: b64Decode(meta.preview_nonce_b64),
            isPreview: true,
            expectedSha384Hex: meta.preview_sha384_hex ?? undefined,
            padV: meta.preview_pad_v ?? 0,
          });
        } finally {
          fileKey.fill(0);
        }
      }
      const mime = isAllowedImageMagic(plain);
      if (!mime || !isSafeImageHeader(plain)) return null;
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
