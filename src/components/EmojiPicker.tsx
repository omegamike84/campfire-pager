import { useEffect, useState } from "preact/hooks";
import { UNICODE_EMOJIS } from "../services/emojiCache";
import { useEscapeKey } from "../utils/modal";

interface Props {
  customEmojis: Map<string, string>;
  onSelect: (insertText: string) => void;
  onClose: () => void;
}

export function EmojiPicker({ customEmojis, onSelect, onClose }: Props) {
  const [query, setQuery] = useState("");
  useEscapeKey(onClose);

  useEffect(() => {
    const onDown = () => onClose();
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [onClose]);

  const q = query.trim().toLowerCase();

  const filteredUnicode = q
    ? UNICODE_EMOJIS.filter((e) => e.name.includes(q) || e.char === q)
    : UNICODE_EMOJIS;
  const filteredCustom = [...customEmojis.entries()].filter(([sc]) => !q || sc.includes(q));

  return (
    <div class="emoji-popover" role="dialog" aria-label="Emoji picker" onMouseDown={(e) => e.stopPropagation()}>
      <div class="row-between">
        <input
          type="text"
          class="search-input"
          placeholder="Search emojis…"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          autoFocus
        />
        <button class="icon-btn" type="button" onClick={onClose} aria-label="Close emoji picker">×</button>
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
