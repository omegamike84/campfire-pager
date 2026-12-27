import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { storeSearchMessages } from "../sdk/storeClient";
import { parseChatMessage, wrapSelection, type FormatNode } from "../utils/chatFormat";
import type { AttachmentMeta, CachedMessage, ConversationRef, MessageBodyData, MetaContact, SearchHit } from "../types";
import { EmojiPicker } from "./EmojiPicker";

const MAX_VISIBLE_DOM_ROWS = 50;

interface Props {
  conversation: ConversationRef;
  messages: CachedMessage[];
  selfUserId: string;
  customEmojis: Map<string, string>;
  metaContact?: MetaContact;
  attachmentPreviews?: Map<string, string>;
  lastReadMessageId?: string | null;
  isPopout?: boolean;
  onSendMessage: (body: string, replyToId?: string | null) => Promise<void>;
  onEditMessage: (messageId: string, body: string) => Promise<void>;
  onDeleteMessage: (messageId: string) => Promise<void>;
  onPopOut?: () => void;
  onStartCall?: (video: boolean) => void;
  onSendFile?: (p2p: boolean) => void;
  onManageGroup?: () => void;
  onVerifyFingerprint?: () => void;
  onSwitchMetaRoute?: (accountKey: string, peerUserId: string) => void;
  onDownloadAttachment?: (meta: AttachmentMeta) => void;
  onJumpToSearchHit?: (hit: SearchHit) => void;
}

function renderAstNodes(nodes: FormatNode[], customEmojis: Map<string, string>, keyPrefix: string): ComponentChildren {
  return nodes.map((node, idx) => {
    const k = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <span key={k}>{node.text}</span>;
      case "bold":
        return <strong key={k}>{renderAstNodes(node.children, customEmojis, k)}</strong>;
      case "italic":
        return <em key={k}>{renderAstNodes(node.children, customEmojis, k)}</em>;
      case "underline":
        return <u key={k}>{renderAstNodes(node.children, customEmojis, k)}</u>;
      case "code":
        return <code key={k}>{node.text}</code>;
      case "code_block":
        return (
          <pre class="msg-code-block" key={k}>
            <code>{node.text}</code>
          </pre>
        );
      case "link":
        return (
          <a key={k} href={node.href} target="_blank" rel="noopener noreferrer">
            {node.label}
          </a>
        );
      case "emoji": {
        const url = customEmojis.get(node.shortcode.toLowerCase());
        return url ? (
          <img class="msg-custom-emoji" key={k} src={url} alt={`:${node.shortcode}:`} title={`:${node.shortcode}:`} />
        ) : (
          <span key={k}>{`:${node.shortcode}:`}</span>
        );
      }
      default:
        return null;
    }
  });
}

function parseBody(bodyJson: string): MessageBodyData {
  try {
    const parsed = JSON.parse(bodyJson) as Partial<MessageBodyData>;
    return {
      body: typeof parsed.body === "string" ? parsed.body : "",
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : undefined,
      p2p_offer: parsed.p2p_offer,
    };
  } catch {
    return { body: bodyJson };
  }
}

export function ChatView(props: Props) {
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<CachedMessage | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showEmoji, setShowEmoji] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [windowEnd, setWindowEnd] = useState<number>(props.messages.length);
  const [sendError, setSendError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  // Keep virtual window pinned to tail when new messages arrive
  useEffect(() => {
    setWindowEnd(props.messages.length);
    const el = feedRef.current;
    if (el && windowEnd >= props.messages.length - 5) {
      window.requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  }, [props.messages.length, props.conversation.channelId]);

  const visibleMessages = useMemo(() => {
    const end = Math.min(props.messages.length, Math.max(MAX_VISIBLE_DOM_ROWS, windowEnd));
    const start = Math.max(0, end - MAX_VISIBLE_DOM_ROWS);
    return { start, end, slice: props.messages.slice(start, end) };
  }, [props.messages, windowEnd]);

  const msgById = useMemo(
    () => new Map(props.messages.map((m) => [m.message_id, m])),
    [props.messages],
  );

  const applyFormat = (marker: string) => {
    const ta = inputRef.current;
    const start = ta?.selectionStart ?? draft.length;
    const end = ta?.selectionEnd ?? draft.length;
    const r = wrapSelection(draft, start, end, marker);
    setDraft(r.value);
    window.requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(r.nextStart, r.nextEnd);
    });
  };

  const handleSubmit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSendError(null);
    try {
      if (editingId) {
        await props.onEditMessage(editingId, trimmed);
        setEditingId(null);
      } else {
        await props.onSendMessage(trimmed, replyTo?.message_id ?? null);
        setReplyTo(null);
      }
      setDraft("");
    } catch (err) {
      setSendError(String(err));
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      applyFormat("**");
      return;
    }
    if (mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      applyFormat("*");
      return;
    }
    if (mod && e.key.toLowerCase() === "u") {
      e.preventDefault();
      applyFormat("__");
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const runSearch = async (q: string) => {
    setSearchQuery(q);
    if (!q.trim()) {
      setSearchHits([]);
      return;
    }
    try {
      setSearchHits(await storeSearchMessages(q, 30));
    } catch {
      setSearchHits([]);
    }
  };

  return (
    <div class="chat-wrap">
      <header class="chat-header">
        <div class="chat-header-title">
          <div class="chat-title-line">
            <span>{props.conversation.title}</span>
            <span class="server-pill">{props.conversation.serverName}</span>
            <span class="e2ee-pill" title="Post-Quantum Hybrid E2EE">PQ E2EE</span>
          </div>
          {props.metaContact && props.metaContact.members.length > 1 && props.onSwitchMetaRoute && (
            <div class="row-start" style={{ marginTop: "3px" }}>
              <span class="small muted">Route:</span>
              <select
                class="presence-select"
                value={`${props.conversation.accountKey}::${props.conversation.peerUserId ?? ""}`}
                onChange={(e) => {
                  const [ak, uid] = (e.target as HTMLSelectElement).value.split("::");
                  props.onSwitchMetaRoute?.(ak, uid);
                }}
              >
                {props.metaContact.members.map((m) => (
                  <option key={`${m.accountKey}::${m.peerUserId}`} value={`${m.accountKey}::${m.peerUserId}`}>
                    {m.handle}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <div class="chat-actions">
          <button class={searchOpen ? "icon-btn active" : "icon-btn"} title="Search cached history" onClick={() => setSearchOpen(!searchOpen)}>
            🔍
          </button>
          {props.conversation.kind !== "channel" && props.onStartCall && (
            <>
              <button class="icon-btn" title="Start Audio Call" onClick={() => props.onStartCall?.(false)}>📞</button>
              <button class="icon-btn" title="Start Video Call" onClick={() => props.onStartCall?.(true)}>🎥</button>
            </>
          )}
          {props.conversation.kind === "group_dm" && props.onManageGroup && (
            <button class="icon-btn" title="Manage Group" onClick={props.onManageGroup}>👥</button>
          )}
          {props.conversation.peerUserId && props.onVerifyFingerprint && (
            <button class="icon-btn" title="Verify Safety Fingerprint" onClick={props.onVerifyFingerprint}>🛡</button>
          )}
          {!props.isPopout && props.onPopOut && (
            <button class="icon-btn" title="Pop Out Chat Window" onClick={props.onPopOut}>⧉</button>
          )}
        </div>
      </header>

      {searchOpen && (
        <div class="search-results">
          <input
            type="text"
            style={{ width: "100%", padding: "5px 8px", borderRadius: "6px", border: "1px solid var(--border-subtle)", background: "var(--bg-input)", marginBottom: "6px" }}
            placeholder="Search encrypted local cache across all accounts…"
            value={searchQuery}
            onInput={(e) => void runSearch((e.target as HTMLInputElement).value)}
            autoFocus
          />
          {searchHits.map((hit) => (
            <button key={`${hit.account_key}-${hit.message_id}`} class="search-hit" onClick={() => props.onJumpToSearchHit?.(hit)}>
              <div class="small">
                <strong>{hit.author_name}</strong>{" "}
                <span class="muted">{new Date(hit.created_at).toLocaleString()}</span>
              </div>
              <div class="small muted">{hit.snippet}</div>
            </button>
          ))}
        </div>
      )}

      <div class="feed-viewport" ref={feedRef}>
        {visibleMessages.start > 0 && (
          <div style={{ textAlign: "center", marginBottom: "8px" }}>
            <button class="btn" onClick={() => setWindowEnd(Math.max(MAX_VISIBLE_DOM_ROWS, windowEnd - 25))}>
              Load earlier ({visibleMessages.start} older cached)
            </button>
          </div>
        )}
        {visibleMessages.slice.length === 0 && (
          <div class="empty-stage">
            <p class="muted small">No messages yet. Say hi — messages are encrypted end-to-end with Hybrid PQ keys.</p>
          </div>
        )}
        {visibleMessages.slice.map((m, idx) => {
          const parsed = parseBody(m.body_json);
          const isSelf = m.author_id === props.selfUserId;
          const replied = m.reply_to_id ? msgById.get(m.reply_to_id) : undefined;
          const showUnreadAfter =
            Boolean(props.lastReadMessageId) &&
            m.message_id === props.lastReadMessageId &&
            idx < visibleMessages.slice.length - 1;
          return (
            <div key={m.message_id}>
            <div class="msg-row">
              {replied && (
                <div class="msg-reply-ref">
                  ↩ {replied.author_name}: {replied.search_text.slice(0, 72)}
                </div>
              )}
              <div class="msg-row-head">
                <span class={isSelf ? "msg-author self" : "msg-author"}>{m.author_name}</span>
                <span class="msg-time">{new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                {m.edited_at && <span class="msg-time">(edited)</span>}
                <span class={m.verified ? "msg-verified" : "msg-unverified"}>
                  {m.verified ? "✓ PQ" : "⚠ unverified"}
                </span>
              </div>
              <div class="msg-body">
                {renderAstNodes(parseChatMessage(parsed.body), props.customEmojis, m.message_id)}
              </div>
              {parsed.attachments?.map((att) => {
                const prevUrl = props.attachmentPreviews?.get(att.attachment_id);
                return (
                  <div class="attachment-card" key={att.attachment_id}>
                    {prevUrl && <img class="attachment-preview" src={prevUrl} alt={att.filename} />}
                    <div class="row-between">
                      <span class="small">📎 {att.filename} ({Math.ceil(att.size_bytes / 1024)} KiB)</span>
                      <button class="btn" onClick={() => props.onDownloadAttachment?.(att)}>
                        Download
                      </button>
                    </div>
                  </div>
                );
              })}
              <div class="msg-hover-actions">
                <button class="icon-btn" title="Reply" onClick={() => { setReplyTo(m); setEditingId(null); inputRef.current?.focus(); }}>↩</button>
                {isSelf && (
                  <>
                    <button
                      class="icon-btn"
                      title="Edit"
                      onClick={() => {
                        setEditingId(m.message_id);
                        setReplyTo(null);
                        setDraft(parsed.body);
                        inputRef.current?.focus();
                      }}
                    >
                      ✎
                    </button>
                    <button class="icon-btn" title="Delete" onClick={() => void props.onDeleteMessage(m.message_id)}>🗑</button>
                  </>
                )}
              </div>
            </div>
            {showUnreadAfter && <div class="unread-divider">New Messages</div>}
            </div>
          );
        })}
        {visibleMessages.end < props.messages.length && (
          <div style={{ textAlign: "center", marginTop: "8px" }}>
            <button class="btn" onClick={() => setWindowEnd(props.messages.length)}>
              Jump to latest
            </button>
          </div>
        )}
      </div>

      <footer class="composer-wrap">
        {sendError && <div class="alert alert-danger" style={{ marginBottom: "6px" }}>{sendError}</div>}
        {(replyTo || editingId) && (
          <div class="reply-banner">
            <span>{editingId ? "Editing message" : `Replying to ${replyTo?.author_name}`}</span>
            <button class="icon-btn" onClick={() => { setReplyTo(null); setEditingId(null); }}>×</button>
          </div>
        )}
        <div class="composer-toolbar">
          <button class="icon-btn" type="button" title="Bold (Ctrl+B)" onClick={() => applyFormat("**")}><strong>B</strong></button>
          <button class="icon-btn" type="button" title="Italic (Ctrl+I)" onClick={() => applyFormat("*")}><em>I</em></button>
          <button class="icon-btn" type="button" title="Underline (Ctrl+U)" onClick={() => applyFormat("__")}><u>U</u></button>
          <button class="icon-btn" type="button" title="Code" onClick={() => applyFormat("`")}><code>&lt;/&gt;</code></button>
          <button class="icon-btn" type="button" title="Insert Emoji" onClick={() => setShowEmoji(!showEmoji)}>😀</button>
          {props.onSendFile && (
            <>
              <button class="icon-btn" type="button" title="Send Encrypted File" onClick={() => props.onSendFile?.(false)}>📎</button>
              {props.conversation.kind === "dm" && (
                <button class="icon-btn" type="button" title="Send Direct (P2P)" onClick={() => props.onSendFile?.(true)}>⇄ P2P</button>
              )}
            </>
          )}
        </div>
        {showEmoji && (
          <EmojiPicker
            customEmojis={props.customEmojis}
            onSelect={(txt) => {
              const ta = inputRef.current;
              const start = ta?.selectionStart ?? draft.length;
              const end = ta?.selectionEnd ?? draft.length;
              const next = `${draft.slice(0, start)}${txt}${draft.slice(end)}`;
              setDraft(next);
              window.requestAnimationFrame(() => ta?.focus());
            }}
            onClose={() => setShowEmoji(false)}
          />
        )}
        <div class="composer-row">
          <textarea
            ref={inputRef}
            class="composer-input"
            rows={1}
            value={draft}
            onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
            onKeyDown={handleKeyDown}
            placeholder={`Message ${props.conversation.title}… (Enter to send, Shift+Enter newline)`}
          />
          <button class="btn btn-primary" type="button" onClick={() => void handleSubmit()}>
            {editingId ? "Save" : "Send"}
          </button>
        </div>
      </footer>
    </div>
  );
}
