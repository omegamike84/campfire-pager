import type { CampfirePortableClient } from "@campfire/sdk/browser";

interface CachedAvatar {
  url: string | null;
  bytes: number;
  etag: string | null;
  checkedAt: number;
}

const MAX_AVATAR_ENTRIES = 256;
const MAX_AVATAR_BYTES = 8 * 1024 * 1024; // 8 MiB bounded LRU
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min negative TTL for 404/no-avatar peers

export class AvatarCache {
  private map = new Map<string, CachedAvatar>();
  private totalBytes = 0;
  private inflight = new Map<string, Promise<string | null>>();

  private key(accountKey: string, userId: string): string {
    return `${accountKey}::${userId}`;
  }

  hasFreshEntry(accountKey: string, userId: string): { hit: boolean; url: string | null } {
    const k = this.key(accountKey, userId);
    const entry = this.map.get(k);
    if (!entry) return { hit: false, url: null };
    if (entry.url !== null) {
      this.map.delete(k);
      this.map.set(k, entry);
      return { hit: true, url: entry.url };
    }
    if (Date.now() - entry.checkedAt < NEGATIVE_CACHE_TTL_MS) {
      return { hit: true, url: null };
    }
    return { hit: false, url: null };
  }

  getCached(accountKey: string, userId: string): string | null {
    const res = this.hasFreshEntry(accountKey, userId);
    return res.hit ? res.url : null;
  }

  invalidate(accountKey: string, userId: string): void {
    const k = this.key(accountKey, userId);
    const entry = this.map.get(k);
    if (entry) {
      if (entry.url) URL.revokeObjectURL(entry.url);
      this.totalBytes -= entry.bytes;
      this.map.delete(k);
    }
  }

  async fetchAvatar(
    accountKey: string,
    client: CampfirePortableClient,
    userId: string,
  ): Promise<string | null> {
    const k = this.key(accountKey, userId);
    const existing = this.inflight.get(k);
    if (existing) return existing;

    const prev = this.map.get(k);
    const promise = client
      .getUserAvatar(userId, { ifNoneMatch: prev?.etag ?? null })
      .then((res) => {
        if (res.notModified && prev && prev.url) {
          prev.checkedAt = Date.now();
          this.map.delete(k);
          this.map.set(k, prev);
          return prev.url;
        }
        if (!res.data || res.data.byteLength === 0) {
          if (prev?.url) {
            URL.revokeObjectURL(prev.url);
            this.totalBytes -= prev.bytes;
          }
          this.map.delete(k);
          this.map.set(k, { url: null, bytes: 0, etag: null, checkedAt: Date.now() });
          this.evictIfNeeded();
          return null;
        }
        if (prev?.url) {
          URL.revokeObjectURL(prev.url);
          this.totalBytes -= prev.bytes;
        }
        this.map.delete(k);
        const safeCopy = new Uint8Array(res.data.byteLength);
        safeCopy.set(res.data);
        const blob = new Blob([safeCopy], { type: res.mimeType ?? "image/png" });
        const url = URL.createObjectURL(blob);
        this.map.set(k, { url, bytes: safeCopy.byteLength, etag: res.etag, checkedAt: Date.now() });
        this.totalBytes += safeCopy.byteLength;
        this.evictIfNeeded();
        return url;
      })
      .catch(() => {
        if (prev?.url) return prev.url;
        this.map.delete(k);
        this.map.set(k, { url: null, bytes: 0, etag: null, checkedAt: Date.now() });
        this.evictIfNeeded();
        return null;
      })
      .finally(() => {
        this.inflight.delete(k);
      });

    this.inflight.set(k, promise);
    return promise;
  }

  private evictIfNeeded(): void {
    while (this.map.size > MAX_AVATAR_ENTRIES || this.totalBytes > MAX_AVATAR_BYTES) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      if (oldest.url) URL.revokeObjectURL(oldest.url);
      this.totalBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
  }

  dispose(): void {
    for (const entry of this.map.values()) {
      if (entry.url) URL.revokeObjectURL(entry.url);
    }
    this.map.clear();
    this.totalBytes = 0;
  }
}

export function userInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}
