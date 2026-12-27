import type { CampfirePortableClient, CustomEmoji } from "@campfire/sdk/browser";

export interface UnicodeEmojiItem {
  char: string;
  name: string;
  category: "Smileys" | "Gestures" | "Hearts" | "Objects";
}

export const UNICODE_EMOJIS: readonly UnicodeEmojiItem[] = [
  { char: "😀", name: "grin smile happy", category: "Smileys" },
  { char: "😂", name: "joy laugh tears", category: "Smileys" },
  { char: "😊", name: "blush warm smile", category: "Smileys" },
  { char: "😉", name: "wink", category: "Smileys" },
  { char: "😍", name: "heart eyes love", category: "Smileys" },
  { char: "😎", name: "cool sunglasses", category: "Smileys" },
  { char: "🤔", name: "thinking hmm", category: "Smileys" },
  { char: "😅", name: "sweat nervous laugh", category: "Smileys" },
  { char: "😢", name: "cry sad tear", category: "Smileys" },
  { char: "😡", name: "angry mad", category: "Smileys" },
  { char: "🥳", name: "party celebrate", category: "Smileys" },
  { char: "😴", name: "sleep tired zzz", category: "Smileys" },
  { char: "👍", name: "thumbs up ok yes", category: "Gestures" },
  { char: "👎", name: "thumbs down no", category: "Gestures" },
  { char: "👋", name: "wave hello bye", category: "Gestures" },
  { char: "🙏", name: "please thanks pray", category: "Gestures" },
  { char: "👏", name: "clap applause", category: "Gestures" },
  { char: "🙌", name: "hooray celebrate hands", category: "Gestures" },
  { char: "✌️", name: "peace victory", category: "Gestures" },
  { char: "🤝", name: "handshake deal", category: "Gestures" },
  { char: "❤️", name: "red heart love", category: "Hearts" },
  { char: "💙", name: "blue heart", category: "Hearts" },
  { char: "💚", name: "green heart", category: "Hearts" },
  { char: "✨", name: "sparkles stars", category: "Hearts" },
  { char: "🔥", name: "fire campfire hot lit", category: "Objects" },
  { char: "🎉", name: "tada party confetti", category: "Objects" },
  { char: "☕", name: "coffee cup drink", category: "Objects" },
  { char: "🎧", name: "headphones audio music", category: "Objects" },
  { char: "📎", name: "paperclip file attach", category: "Objects" },
  { char: "🔒", name: "lock secure encrypted", category: "Objects" },
  { char: "📞", name: "phone call audio", category: "Objects" },
  { char: "🎥", name: "video camera call", category: "Objects" },
];

interface CachedEmoji {
  shortcode: string;
  url: string;
  bytes: number;
  emojiId: string;
}

const MAX_EMOJI_BYTES = 4 * 1024 * 1024; // 4 MiB bounded LRU

export class EmojiCache {
  private byServer = new Map<string, Map<string, CachedEmoji>>();
  private totalBytes = 0;

  getServerMap(accountKey: string): Map<string, string> {
    const out = new Map<string, string>();
    const inner = this.byServer.get(accountKey);
    if (!inner) return out;
    for (const [sc, item] of inner.entries()) {
      out.set(sc, item.url);
    }
    return out;
  }

  async refreshServerEmojis(
    accountKey: string,
    client: CampfirePortableClient,
    activeChannelId?: string,
  ): Promise<Map<string, string>> {
    try {
      const list = await client.listCustomEmojis();
      if (list.length === 0) return this.getServerMap(accountKey);

      const channelKeys = activeChannelId
        ? await client.getChannelKeys(activeChannelId, true).catch(() => [])
        : [];
      const keyByDev = new Map(channelKeys.map((k) => [k.device_id.toLowerCase(), k.ik_sig_pub]));

      let inner = this.byServer.get(accountKey);
      if (!inner) {
        inner = new Map();
        this.byServer.set(accountKey, inner);
      }

      for (const em of list) {
        const sc = em.shortcode.toLowerCase();
        const existing = inner.get(sc);
        if (existing && existing.emojiId === em.id) continue;
        const senderPub = keyByDev.get(em.sender_device_id.toLowerCase());
        if (!senderPub) continue;
        const emojiKey = this.resolveEmojiKey(client, em, activeChannelId);
        if (!emojiKey) continue;
        try {
          const blob = await client.downloadCustomEmojiBlob(em.id);
          const plain = await client.decryptCustomEmoji({
            emojiKey,
            emoji: em,
            blobBytes: blob,
            senderIkSigPub: senderPub,
          });
          if (this.totalBytes + plain.byteLength > MAX_EMOJI_BYTES) break;
          const copy = new Uint8Array(plain.byteLength);
          copy.set(plain);
          const isPng =
            copy.byteLength >= 8 &&
            copy[0] === 0x89 &&
            copy[1] === 0x50 &&
            copy[2] === 0x4e &&
            copy[3] === 0x47;
          const isWebp =
            copy.byteLength >= 12 &&
            copy[0] === 0x52 &&
            copy[1] === 0x49 &&
            copy[2] === 0x46 &&
            copy[3] === 0x46 &&
            copy[8] === 0x57 &&
            copy[9] === 0x45 &&
            copy[10] === 0x42 &&
            copy[11] === 0x50;
          if (!isPng && !isWebp) continue;
          const mime = isPng ? "image/png" : "image/webp";
          const url = URL.createObjectURL(new Blob([copy], { type: mime }));
          if (existing) {
            URL.revokeObjectURL(existing.url);
            this.totalBytes -= existing.bytes;
          }
          inner.set(sc, { shortcode: sc, url, bytes: copy.byteLength, emojiId: em.id });
          this.totalBytes += copy.byteLength;
        } catch {
          // Fail-closed: skip emojis with bad signature or missing key
        }
      }
    } catch {
      // Server may have no emojis or transient error
    }
    return this.getServerMap(accountKey);
  }

  private resolveEmojiKey(
    client: CampfirePortableClient,
    em: CustomEmoji,
    activeChannelId?: string,
  ): Uint8Array | undefined {
    const srv = client.getChannelCek("__server_emojis__", Math.max(1, em.epoch));
    if (srv) return srv;
    if (activeChannelId) {
      return (
        client.getChannelCek(activeChannelId, Math.max(1, em.epoch)) ??
        client.getLatestChannelCek(activeChannelId)?.cek
      );
    }
    return undefined;
  }

  dispose(): void {
    for (const inner of this.byServer.values()) {
      for (const item of inner.values()) {
        URL.revokeObjectURL(item.url);
      }
    }
    this.byServer.clear();
    this.totalBytes = 0;
  }
}
