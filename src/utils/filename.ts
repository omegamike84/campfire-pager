import { sanitizeUntrustedText } from "./chatFormat.ts";

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_FILENAME_LEN = 128;

/**
 * Sanitizes an untrusted filename for local download prompts.
 * Strips control/bidi/zero-width chars, path separators, leading dots,
 * trailing dots/spaces, Windows reserved names, and caps length to 128 chars.
 */
export function sanitizeDownloadFilename(raw: string, fallback = "download.bin"): string {
  const cleaned = sanitizeUntrustedText(raw)
    .replace(/[\\/:*?"<>|'`$\u2018-\u201F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");

  if (!cleaned) return fallback;

  let bounded = cleaned;
  if (bounded.length > MAX_FILENAME_LEN) {
    const dot = bounded.lastIndexOf(".");
    if (dot > 0 && bounded.length - dot <= 16) {
      const ext = bounded.slice(dot);
      bounded = `${bounded.slice(0, MAX_FILENAME_LEN - ext.length)}${ext}`;
    } else {
      bounded = bounded.slice(0, MAX_FILENAME_LEN);
    }
  }

  bounded = bounded.replace(/[. ]+$/, "");
  if (!bounded) return fallback;
  if (WINDOWS_RESERVED_RE.test(bounded)) {
    bounded = `_${bounded}`;
  }
  return bounded;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}
