import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { storeSearchMessages } from "../sdk/storeClient";
import type { PresenceStatus } from "@campfire/sdk/browser";
import {
  executeClientSlashCommand,
  filterSlashCommands,
  mergeSlashCommands,
  type SlashCommandItem,
} from "../utils/slashCommands";
import { computeVirtualWindow, parseChatMessage, wrapSelection, type FormatNode } from "../utils/chatFormat";
import { formatByteSize } from "../utils/filename";
import type { AttachmentMeta, CachedMessage, ConversationRef, HistoryPageMeta, MessageBodyData, MetaContact, SearchHit } from "../types";
import { EmojiPicker } from "./EmojiPicker";
import {
  IconClose,
  IconEdit,
  IconFlame,
  IconPaperclip,
  IconPhone,
  IconPopOut,
  IconReply,
  IconSearch,
  IconShield,
  IconSmile,
  IconSwap,
  IconTrash,
  IconUsers,
  IconVideo,
} from "./Icons";

const MAX_VISIBLE_DOM_ROWS = 50;
const MAX_PARSED_CACHE = 600;
const SEARCH_DEBOUNCE_MS = 150;

interface ParsedMessageEntry {
  bodyData: MessageBodyData;
  ast: FormatNode[];
}

const parsedMessageCache = new Map<string, ParsedMessageEntry>();

function getParsedMessage(m: CachedMessage): ParsedMessageEntry {
  const key = `${m.account_key}::${m.message_id}::${m.edited_at ?? ""}::${m.body_json.length}`;
  const hit = parsedMessageCache.get(key);
  if (hit) {
    parsedMessageCache.delete(key);
    parsedMessageCache.set(key, hit);
    return hit;
  }
  let bodyData: MessageBodyData;
  try {
    const parsed = JSON.parse(m.body_json) as Partial<MessageBodyData>;
    bodyData = {
      body: typeof parsed.body === "string" ? parsed.body : "",
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : undefined,
      p2p_offer: parsed.p2p_offer,
    };
  } catch {
    bodyData = { body: m.body_json };
  }
  const entry: ParsedMessageEntry = {
    bodyData,
    ast: parseChatMessage(bodyData.body),
  };
  parsedMessageCache.set(key, entry);
  while (parsedMessageCache.size > MAX_PARSED_CACHE) {
    const oldest = parsedMessageCache.keys().next().value;
    if (oldest === undefined) break;
    parsedMessageCache.delete(oldest);
  }
  return entry;
}

interface Props {
  conversation: ConversationRef;
  messages: CachedMessage[];
  selfUserId: string;
  customEmojis: Map<string, string>;
  metaContact?: MetaContact;
  attachmentPreviews?: Map<string, string>;
  lastReadMessageId?: string | null;
  historyMeta?: HistoryPageMeta;
  isPopout?: boolean;
  onLoadOlderRemote?: () => Promise<void>;
  onSendMessage: (body: string, replyToId?: string | null) => Promise<void>;
  onEditMessage: (messageId: string, body: string) => Promise<void>;
  onDeleteMessage: (messageId: string) => Promise<void>;
  onPopOut?: () => void;
  onStartCall?: (video: boolean) => void;
  onSendFile?: (p2p: boolean) => void;
  onDroppedFiles?: (files: Array<{ token: string; filename: string; size_bytes: number; mime_guess: string; header_b64: string }>) => void;
  onManageGroup?: () => void;
  onVerifyFingerprint?: () => void;
  onChangeStatus?: (status: PresenceStatus) => void;
  onNotify?: (msg: string) => void;
  slashCommands?: SlashCommandItem[];
  onSwitchMetaRoute?: (accountKey: string, peerUserId: string) => void;
  onDownloadAttachment?: (meta: AttachmentMeta) => void;
  onJumpToSearchHit?: (hit: SearchHit) => void;
  retentionMode?: "archive" | "disappearing" | "delete_on_delivery";
  disappearingTtlSeconds?: number | null;
  canDeleteOnDelivery?: boolean;
  onChangeRetention?: (
    mode: "archive" | "disappearing" | "delete_on_delivery",
    ttlSeconds: number | null,
  ) => void;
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

export function ChatView(props: Props) {
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<CachedMessage | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showEmoji, setShowEmoji] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [windowEnd, setWindowEnd] = useState<number>(props.messages.length);
  const [dragActive, setDragActive] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const prevScrollHeightRef = useRef<number | null>(null);
  const searchReqIdRef = useRef(0);
  const searchTimerRef = useRef<number | null>(null);

  // Reset scroll & virtual window cleanly when switching conversations.
  useEffect(() => {
    isAtBottomRef.current = true;
    prevScrollHeightRef.current = null;
    setWindowEnd(props.messages.length);
    setReplyTo(null);
    setEditingId(null);
    setSendError(null);
    window.requestAnimationFrame(() => {
      const el = feedRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [props.conversation.accountKey, props.conversation.channelId]);

  // Only follow tail when user is already near the bottom of the feed.
  useEffect(() => {
    const el = feedRef.current;
    if (isAtBottomRef.current) {
      setWindowEnd(props.messages.length);
      if (el) {
        window.requestAnimationFrame(() => {
          el.scrollTop = el.scrollHeight;
        });
      }
    }
  }, [props.messages.length]);

  // Preserve viewport position when paging earlier messages (local cache or remote server).
  useEffect(() => {
    if (prevScrollHeightRef.current !== null && feedRef.current) {
      const delta = feedRef.current.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) feedRef.current.scrollTop += delta;
      prevScrollHeightRef.current = null;
    }
  }, [windowEnd, props.messages.length]);

  useEffect(() => {
    return () => {
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (!alive) return;
        unlisteners.push(
          await listen<boolean>("pager-drag-state", (ev) => {
            if (alive) setDragActive(Boolean(ev.payload));
          }),
        );
        unlisteners.push(
          await listen<Array<{ token: string; filename: string; size_bytes: number; mime_guess: string; header_b64: string }>>(
            "pager-files-dropped",
            (ev) => {
              if (!alive) return;
              setDragActive(false);
              if (Array.isArray(ev.payload) && ev.payload.length > 0) {
                props.onDroppedFiles?.(ev.payload);
              }
            },
          ),
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
      for (const u of unlisteners) u();
    };
  }, [props.onDroppedFiles]);

  const visibleMessages = useMemo(() => {
    const win = computeVirtualWindow({
      totalCount: props.messages.length,
      scrollTop: Math.max(0, windowEnd - MAX_VISIBLE_DOM_ROWS) * 64,
      viewportHeight: 64 * 12,
      estimatedRowHeight: 64,
      maxVisibleRows: MAX_VISIBLE_DOM_ROWS,
      overscan: 0,
    });
    return {
      start: win.start,
      end: win.end,
      topSpacerPx: win.topSpacerPx,
      bottomSpacerPx: win.bottomSpacerPx,
      slice: props.messages.slice(win.start, win.end),
    };
  }, [props.messages, windowEnd]);

  const msgById = useMemo(
    () => new Map(props.messages.map((m) => [m.message_id, m])),
    [props.messages],
  );

  const loadEarlier = () => {
    if (visibleMessages.start <= 0) return;
    if (feedRef.current) {
      prevScrollHeightRef.current = feedRef.current.scrollHeight;
    }
    isAtBottomRef.current = false;
    setWindowEnd((cur) => Math.max(MAX_VISIBLE_DOM_ROWS, cur - 25));
  };

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isAtBottomRef.current = distFromBottom < 48 && visibleMessages.end >= props.messages.length;
    if (el.scrollTop < 32 && visibleMessages.start > 0 && prevScrollHeightRef.current === null) {
      loadEarlier();
    }
  };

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

  const mergedSlashCommands = useMemo(
    () => mergeSlashCommands(props.slashCommands ?? []),
    [props.slashCommands],
  );
  const slashSuggestions = useMemo(
    () => filterSlashCommands(draft, mergedSlashCommands, 8),
    [draft, mergedSlashCommands],
  );

  const handleSubmit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSendError(null);
    try {
      if (editingId) {
        await props.onEditMessage(editingId, trimmed);
        setEditingId(null);
      } else {
        const handled = await executeClientSlashCommand(trimmed, {
          availableCommands: mergedSlashCommands,
          onSendText: (text) => props.onSendMessage(text, replyTo?.message_id ?? null),
          onVerifyFingerprint: props.onVerifyFingerprint,
          onChangeStatus: props.onChangeStatus,
          onNotify: props.onNotify,
        });
        if (!handled) {
          await props.onSendMessage(trimmed, replyTo?.message_id ?? null);
        }
        setReplyTo(null);
        isAtBottomRef.current = true;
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
    if (slashSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashSuggestions.length) % slashSuggestions.length);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const cmd = slashSuggestions[slashIdx % slashSuggestions.length];
        if (cmd) setDraft(`/${cmd.name} `);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        const cmd = slashSuggestions[slashIdx % slashSuggestions.length];
        const trimmed = draft.trim();
        if (cmd && trimmed.startsWith("/") && !/\s/.test(trimmed) && trimmed.slice(1).toLowerCase() !== cmd.name.toLowerCase()) {
          e.preventDefault();
          setDraft(`/${cmd.name} `);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const runSearch = (q: string) => {
    setSearchQuery(q);
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    const reqId = ++searchReqIdRef.current;
    if (!q.trim()) {
      setSearchHits([]);
      return;
    }
    searchTimerRef.current = window.setTimeout(() => {
      void storeSearchMessages(q, 30)
        .then((hits) => {
          if (searchReqIdRef.current === reqId) setSearchHits(hits);
        })
        .catch(() => {
          if (searchReqIdRef.current === reqId) setSearchHits([]);
        });
    }, SEARCH_DEBOUNCE_MS);
  };

  return (
    <div class="chat-wrap">
      {dragActive && (
        <div class="history-notice small" role="status">
          Drop file to send encrypted…
        </div>
      )}
      <header class="chat-header">
        <div class="chat-header-title">
          <div class="chat-title-line">
            {props.conversation.channelKind === "campfire" && <IconFlame size={15} />}
            {(props.conversation.channelKind === "video" || props.conversation.channelKind === "voice") && <IconVideo size={15} />}
            <span>{props.conversation.title}</span>
            <span class="server-pill">{props.conversation.serverName}</span>
            <span class="e2ee-pill" title="Post-Quantum Hybrid E2EE">PQ E2EE</span>
          </div>
          {props.metaContact && props.metaContact.members.length > 1 && props.onSwitchMetaRoute && (
            <div class="row-start meta-route-row">
              <span class="small muted">Route:</span>
              <select
                class="presence-select"
                aria-label="Active meta-contact account route"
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
          {props.conversation.kind === "dm" && props.onChangeRetention && (
            <label
              class="row-start retention-control"
              title={
                props.canDeleteOnDelivery
                  ? "Choose how long new messages stay on the server. After delivery removes server copies once delivered to your devices and theirs; your device keeps its local copy."
                  : "Choose how long new messages stay on the server."
              }
            >
              <span class="small muted">History</span>
              <select
                class="presence-select"
                aria-label="Message history"
                value={
                  props.retentionMode === "delete_on_delivery"
                    ? "delete_on_delivery"
                    : props.disappearingTtlSeconds
                      ? String(props.disappearingTtlSeconds)
                      : "archive"
                }
                onChange={(e) => {
                  const raw = (e.target as HTMLSelectElement).value;
                  if (raw === "archive") {
                    props.onChangeRetention?.("archive", null);
                  } else if (raw === "delete_on_delivery") {
                    props.onChangeRetention?.("delete_on_delivery", null);
                  } else {
                    props.onChangeRetention?.("disappearing", Number(raw));
                  }
                }}
              >
                <option value="archive">Keep</option>
                {(props.canDeleteOnDelivery || props.retentionMode === "delete_on_delivery") && (
                  <option value="delete_on_delivery">After delivery</option>
                )}
                <option value="300">5m</option>
                <option value="3600">1h</option>
                <option value="86400">24h</option>
                <option value="604800">7d</option>
                <option value="2592000">30d</option>
              </select>
            </label>
          )}
          <button class={searchOpen ? "icon-btn active" : "icon-btn"} title="Search cached history" aria-label="Search cached history" onClick={() => setSearchOpen(!searchOpen)}>
            <IconSearch />
          </button>
          {props.conversation.kind !== "channel" && props.onStartCall && (
            <>
              <button class="icon-btn" title="Start Audio Call" aria-label="Start Audio Call" onClick={() => props.onStartCall?.(false)}>
                <IconPhone />
              </button>
              <button class="icon-btn" title="Start Video Call" aria-label="Start Video Call" onClick={() => props.onStartCall?.(true)}>
                <IconVideo />
              </button>
            </>
          )}
          {props.conversation.kind === "group_dm" && props.onManageGroup && (
            <button class="icon-btn" title="Manage Group" aria-label="Manage Group" onClick={props.onManageGroup}>
              <IconUsers />
            </button>
          )}
          {props.conversation.peerUserId && props.onVerifyFingerprint && (
            <button class="icon-btn" title="Verify Safety Fingerprint" aria-label="Verify Safety Fingerprint" onClick={props.onVerifyFingerprint}>
              <IconShield />
            </button>
          )}
          {!props.isPopout && props.onPopOut && (
            <button class="icon-btn" title="Pop Out Chat Window" aria-label="Pop Out Chat Window" onClick={props.onPopOut}>
              <IconPopOut />
            </button>
          )}
        </div>
      </header>

      {searchOpen && (
        <div class="search-results">
          <input
            type="text"
            class="search-input search-input-spaced"
            placeholder="Search encrypted local cache across all accounts…"
            value={searchQuery}
            onInput={(e) => runSearch((e.target as HTMLInputElement).value)}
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

      <div class="feed-viewport" ref={feedRef} onScroll={handleFeedScroll}>
        {visibleMessages.start > 0 ? (
          <div class="feed-pager">
            <button class="btn" onClick={loadEarlier}>
              Load earlier ({visibleMessages.start} older cached)
            </button>
          </div>
        ) : (
          props.historyMeta?.hasMore && props.onLoadOlderRemote && (
            <div class="feed-pager">
              <button
                class="btn"
                disabled={props.historyMeta.loadingOlder}
                onClick={() => {
                  if (feedRef.current) {
                    prevScrollHeightRef.current = feedRef.current.scrollHeight;
                  }
                  isAtBottomRef.current = false;
                  void props.onLoadOlderRemote?.();
                }}
              >
                {props.historyMeta.loadingOlder ? "Loading older messages…" : "Load older messages"}
              </button>
            </div>
          )
        )}
        {(props.historyMeta?.skippedCount ?? 0) > 0 && (
          <div class="history-notice small" role="status">
            {props.historyMeta!.skippedCount} earlier message
            {props.historyMeta!.skippedCount === 1 ? "" : "s"} could not be decrypted on this device
            {props.historyMeta!.missingEpochs.length > 0
              ? ` (missing encryption key${props.historyMeta!.missingEpochs.length === 1 ? "" : "s"} ${props.historyMeta!.missingEpochs.join(", ")} — sent before this device was linked).`
              : "."}
          </div>
        )}
        {visibleMessages.slice.length === 0 && (
          <div class="empty-stage">
            <p class="muted small">No messages yet. Say hi — messages are encrypted end-to-end with Hybrid PQ keys.</p>
          </div>
        )}
        {visibleMessages.slice.map((m, idx) => {
          const { bodyData, ast } = getParsedMessage(m);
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
                  {m.verified ? (
                    <span class="msg-verified">✓ PQ</span>
                  ) : props.conversation.kind === "dm" ? (
                    <span class="msg-time" title="End-to-end encrypted">🔒</span>
                  ) : (
                    <span class="msg-unverified">⚠ unverified</span>
                  )}
                </div>
                <div class="msg-body">
                  {renderAstNodes(ast, props.customEmojis, m.message_id)}
                </div>
                {bodyData.attachments?.map((att) => {
                  const prevUrl = props.attachmentPreviews?.get(att.attachment_id);
                  return (
                    <div class="attachment-card" key={att.attachment_id}>
                      {prevUrl && <img class="attachment-preview" src={prevUrl} alt={att.filename} />}
                      <div class="row-between">
                        <span class="small inline-icon-label">
                          <IconPaperclip size={13} />
                          <span>{att.filename} ({formatByteSize(att.size_bytes)})</span>
                        </span>
                        {props.onDownloadAttachment && (
                          <button class="btn" onClick={() => props.onDownloadAttachment?.(att)}>
                            Download
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                <div class="msg-hover-actions">
                  <button class="icon-btn" title="Reply" aria-label="Reply" onClick={() => { setReplyTo(m); setEditingId(null); inputRef.current?.focus(); }}>
                    <IconReply size={14} />
                  </button>
                  {isSelf && (
                    <>
                      <button
                        class="icon-btn"
                        title="Edit"
                        aria-label="Edit"
                        onClick={() => {
                          setEditingId(m.message_id);
                          setReplyTo(null);
                          setDraft(bodyData.body);
                          inputRef.current?.focus();
                        }}
                      >
                        <IconEdit size={14} />
                      </button>
                      <button class="icon-btn" title="Delete" aria-label="Delete" onClick={() => void props.onDeleteMessage(m.message_id)}>
                        <IconTrash size={14} />
                      </button>
                    </>
                  )}
                </div>
              </div>
              {showUnreadAfter && <div class="unread-divider">New Messages</div>}
            </div>
          );
        })}
        {visibleMessages.end < props.messages.length && (
          <div class="feed-pager feed-pager-bottom">
            <button
              class="btn"
              onClick={() => {
                isAtBottomRef.current = true;
                setWindowEnd(props.messages.length);
                window.requestAnimationFrame(() => {
                  if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
                });
              }}
            >
              Jump to latest
            </button>
          </div>
        )}
      </div>

      <footer class="composer-wrap">
        {sendError && <div class="alert alert-danger alert-spacer">{sendError}</div>}
        {(replyTo || editingId) && (
          <div class="reply-banner">
            <span>{editingId ? "Editing message" : `Replying to ${replyTo?.author_name}`}</span>
            <button class="icon-btn" aria-label="Cancel reply or edit" onClick={() => { setReplyTo(null); setEditingId(null); }}>
              <IconClose size={14} />
            </button>
          </div>
        )}
        <div class="composer-toolbar">
          <button class="icon-btn" type="button" title="Bold (Ctrl+B)" onClick={() => applyFormat("**")}><strong>B</strong></button>
          <button class="icon-btn" type="button" title="Italic (Ctrl+I)" onClick={() => applyFormat("*")}><em>I</em></button>
          <button class="icon-btn" type="button" title="Underline (Ctrl+U)" onClick={() => applyFormat("__")}><u>U</u></button>
          <button class="icon-btn" type="button" title="Code" onClick={() => applyFormat("`")}><code>&lt;/&gt;</code></button>
          <button class="icon-btn" type="button" title="Insert Emoji" aria-label="Insert Emoji" onClick={() => setShowEmoji(!showEmoji)}>
            <IconSmile />
          </button>
          {props.onSendFile && (
            <>
              <button class="icon-btn" type="button" title="Send Encrypted File" aria-label="Send Encrypted File" onClick={() => props.onSendFile?.(false)}>
                <IconPaperclip />
              </button>
              {props.conversation.kind === "dm" && (
                <button class="icon-btn" type="button" title="Send Direct (P2P)" onClick={() => props.onSendFile?.(true)}>
                  <IconSwap size={14} />
                  <span class="small">P2P</span>
                </button>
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
        {slashSuggestions.length > 0 && (
          <div class="slash-popup" role="listbox" aria-label="Slash commands">
            {slashSuggestions.map((cmd, idx) => (
              <button
                key={`${cmd.name}::${cmd.botName ?? ""}`}
                type="button"
                role="option"
                aria-selected={idx === slashIdx % slashSuggestions.length}
                class={idx === slashIdx % slashSuggestions.length ? "slash-item active" : "slash-item"}
                onClick={() => {
                  setDraft(`/${cmd.name} `);
                  inputRef.current?.focus();
                }}
              >
                <span>
                  <strong>/{cmd.name}</strong>
                  {cmd.botName && <span class="muted"> · {cmd.botName}</span>}
                </span>
                <span class="muted small">{cmd.description}</span>
              </button>
            ))}
          </div>
        )}
        <div class="composer-row">
          <textarea
            ref={inputRef}
            class="composer-input"
            rows={2}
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
