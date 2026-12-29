/**
 * XSS-safe message sanitizer and AST parser for Campfire Pager.
 *
 * Strips ASCII control chars (except \n and \t), Unicode bidi overrides, and
 * zero-width characters BEFORE parsing into typed AST nodes rendered strictly
 * via Preact text nodes (never innerHTML / dangerouslySetInnerHTML).
 */

export type FormatNode =
  | { type: "text"; text: string }
  | { type: "bold"; children: FormatNode[] }
  | { type: "italic"; children: FormatNode[] }
  | { type: "underline"; children: FormatNode[] }
  | { type: "code"; text: string }
  | { type: "code_block"; lang: string; text: string }
  | { type: "link"; href: string; label: string }
  | { type: "emoji"; shortcode: string };

const UNSAFE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function sanitizeUntrustedText(raw: string): string {
  return raw.replace(UNSAFE_CHARS_RE, "");
}

export function isSafeHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function parseInline(input: string, depth = 0): FormatNode[] {
  if (depth > 4) return [{ type: "text", text: input }];
  const out: FormatNode[] = [];
  let i = 0;
  let plain = "";

  const flush = () => {
    if (plain) {
      out.push({ type: "text", text: plain });
      plain = "";
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Inline code: `...`
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "code", text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Bold: **...**
    if (ch === "*" && input[i + 1] === "*") {
      const end = input.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: "bold", children: parseInline(input.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    // Underline: __...__
    if (ch === "_" && input[i + 1] === "_") {
      const end = input.indexOf("__", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: "underline", children: parseInline(input.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    // Italic: *...*
    if (ch === "*" && input[i + 1] !== "*") {
      const end = input.indexOf("*", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "italic", children: parseInline(input.slice(i + 1, end), depth + 1) });
        i = end + 1;
        continue;
      }
    }

    // Custom emoji shortcode: :shortcode:
    if (ch === ":") {
      const match = /^:([a-z0-9_]{2,32}):/.exec(input.slice(i));
      if (match) {
        flush();
        out.push({ type: "emoji", shortcode: match[1] });
        i += match[0].length;
        continue;
      }
    }

    // Auto-link http:// or https:// URLs only (rejects javascript:, data:, vbscript:, file:)
    if (ch === "h" && (input.startsWith("https://", i) || input.startsWith("http://", i))) {
      const match = /^https?:\/\/[^\s<>"'`)\]]+/.exec(input.slice(i));
      if (match) {
        let rawUrl = match[0];
        // Trim trailing punctuation commonly adjacent to prose URLs
        while (/[.,!?;:]$/.test(rawUrl)) {
          rawUrl = rawUrl.slice(0, -1);
        }
        const safe = isSafeHttpUrl(rawUrl);
        if (safe) {
          flush();
          out.push({ type: "link", href: safe, label: rawUrl });
          i += rawUrl.length;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flush();
  return out;
}

export function parseChatMessage(raw: string): FormatNode[] {
  const clean = sanitizeUntrustedText(raw);
  const out: FormatNode[] = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(clean)) !== null) {
    if (match.index > lastIdx) {
      out.push(...parseInline(clean.slice(lastIdx, match.index)));
    }
    out.push({
      type: "code_block",
      lang: match[1] || "",
      text: match[2].replace(/\n$/, ""),
    });
    lastIdx = fenceRe.lastIndex;
  }

  if (lastIdx < clean.length) {
    out.push(...parseInline(clean.slice(lastIdx)));
  }

  return out;
}

export function wrapSelection(
  text: string,
  start: number,
  end: number,
  marker: string,
): { value: string; nextStart: number; nextEnd: number } {
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);
  const value = `${before}${marker}${selected}${marker}${after}`;
  return {
    value,
    nextStart: start + marker.length,
    nextEnd: end + marker.length,
  };
}

export interface VirtualWindowRange {
  start: number;
  end: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

/**
 * Pure scroll-anchored virtualization window math for 10k+ row chat feeds.
 * Always keeps `end - start <= maxVisibleRows` (capped at 60 mounted DOM rows).
 */
export function computeVirtualWindow(params: {
  totalCount: number;
  scrollTop: number;
  viewportHeight: number;
  estimatedRowHeight?: number;
  maxVisibleRows?: number;
  overscan?: number;
}): VirtualWindowRange {
  const total = Math.max(0, Math.floor(params.totalCount));
  const rowH = Math.max(24, params.estimatedRowHeight ?? 64);
  const maxRows = Math.max(1, Math.min(60, Math.floor(params.maxVisibleRows ?? 60)));
  const overscan = Math.max(0, Math.floor(params.overscan ?? 8));
  if (total === 0) {
    return { start: 0, end: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  if (total <= maxRows) {
    return { start: 0, end: total, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  const firstVisible = Math.max(0, Math.floor(Math.max(0, params.scrollTop) / rowH));
  const visibleCount = Math.max(1, Math.ceil(Math.max(rowH, params.viewportHeight) / rowH));
  let start = Math.max(0, firstVisible - overscan);
  let end = Math.min(total, firstVisible + visibleCount + overscan);
  if (end - start > maxRows) {
    end = start + maxRows;
  }
  if (end === total) {
    start = Math.max(0, total - maxRows);
  }
  return {
    start,
    end,
    topSpacerPx: start * rowH,
    bottomSpacerPx: Math.max(0, (total - end) * rowH),
  };
}

export function formatKeybindFromEvent(e: {
  key: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): string | null {
  const k = e.key;
  if (!k || k === "Control" || k === "Shift" || k === "Alt" || k === "Meta") return null;
  if (k === "Escape") return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  const normalizedKey = k === " " ? "Space" : k.length === 1 ? k.toUpperCase() : k;
  parts.push(normalizedKey);
  return parts.join("+");
}

const KEY_HANDLE_MAGIC = [0x43, 0x46, 0x4b, 0x48, 0x76, 0x31, 0x00, 0x01];

export function isOpaqueKeyHandle(bytes: Uint8Array | null | undefined): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 24) return false;
  for (let i = 0; i < KEY_HANDLE_MAGIC.length; i += 1) {
    if (bytes[i] !== KEY_HANDLE_MAGIC[i]) return false;
  }
  return true;
}
