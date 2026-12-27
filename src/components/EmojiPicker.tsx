import { useState } from "preact/hooks";
import { UNICODE_EMOJIS } from "../services/emojiCache";

interface Props {
  customEmojis: Map<string, string>;
  onSelect: (insertText: string) => void;
  onClose: () => void;
}

export function EmojiPicker({ customEmojis, onSelect, onClose }: Props) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();

  const filteredUnicode = q
    ? UNICODE_EMOJIS.filter((e) => e.name.includes(q) || e.char === q)
    : UNICODE_EMOJIS;
  const filteredCustom = [...customEmojis.entries()].filter(([sc]) => !q || sc.includes(q));

  return (
    <div class="emoji-popover" onMouseDown={(e) => e.stopPropagation()}>
      <div class="row-between">
        <input
          type="text"
          style={{ flex: 1, padding: "4px 8px", borderRadius: "6px", border: "1px solid var(--border-subtle)", background: "var(--bg-input)" }}
          placeholder="Search emojis…"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          autoFocus
        />
        <button class="icon-btn" type="button" onClick={onClose}>×</button>
      </div>
      <div class="emoji-grid">
        {filteredUnicode.map((item) => (
          <button
            key={item.char}
            type="button"
            class="emoji-cell"
            title={item.name}
            onClick={() => {
              onSelect(item.char);
              onClose();
            }}
          >
            {item.char}
          </button>
        ))}
        {filteredCustom.map(([sc, url]) => (
          <button
            key={`c-${sc}`}
            type="button"
            class="emoji-cell"
            title={`:${sc}:`}
            onClick={() => {
              onSelect(`:${sc}:`);
              onClose();
            }}
          >
            <img src={url} alt={`:${sc}:`} />
          </button>
        ))}
      </div>
    </div>
  );
}
