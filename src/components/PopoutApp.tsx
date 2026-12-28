import { emit, listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "preact/hooks";
import { storeListMessages, storeLoadPreferences } from "../sdk/storeClient";
import type { CachedMessage, ConversationRef, HistoryPageMeta, PagerPreferences } from "../types";
import { applyThemeToDocument } from "../utils/modal";
import { ChatView } from "./ChatView";

export function PopoutApp() {
  const params = new URLSearchParams(window.location.search);
  const accountKey = params.get("accountKey") ?? "";
  const channelId = params.get("channelId") ?? "";
  const kind = (params.get("kind") ?? "dm") as ConversationRef["kind"];
  const title = params.get("title") ?? "Chat";

  const [messages, setMessages] = useState<CachedMessage[]>([]);
  const [selfUserId, setSelfUserId] = useState("");
  const [serverName, setServerName] = useState(accountKey.split("|")[0] ?? "");
  const [customEmojis, setCustomEmojis] = useState<Map<string, string>>(new Map());
  const [attachmentPreviews, setAttachmentPreviews] = useState<Map<string, string>>(new Map());
  const [historyMeta, setHistoryMeta] = useState<HistoryPageMeta | undefined>(undefined);
  const [peerUserId, setPeerUserId] = useState<string | undefined>(undefined);
  const [retentionMode, setRetentionMode] = useState<"archive" | "disappearing" | "delete_on_delivery">("archive");
  const [disappearingTtlSeconds, setDisappearingTtlSeconds] = useState<number | null>(null);
  const [canDeleteOnDelivery, setCanDeleteOnDelivery] = useState(false);
  const themeModeRef = useRef<PagerPreferences["theme_mode"]>("system");
  const uiScaleRef = useRef<number>(1.15);
  const pendingActionsRef = useRef<
    Map<string, { resolve: () => void; reject: (err: Error) => void; timer: number }>
  >(new Map());

  const dispatchPopoutAction = (eventName: string, payload: Record<string, unknown>): Promise<void> => {
    const requestId =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingActionsRef.current.delete(requestId);
        reject(new Error("Timed out waiting for main window response"));
      }, 25_000);
      pendingActionsRef.current.set(requestId, { resolve, reject, timer });
      emit(eventName, { ...payload, requestId }).catch((err) => {
        window.clearTimeout(timer);
        pendingActionsRef.current.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  };

  useEffect(() => {
    const unsubs: Array<() => void> = [];

    void storeLoadPreferences().then((p) => {
      themeModeRef.current = p.theme_mode;
      uiScaleRef.current = p.ui_scale;
      applyThemeToDocument(p);
    });

    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onSystemThemeChange = () => {
      if (themeModeRef.current === "system") {
        applyThemeToDocument({ theme_mode: "system", ui_scale: uiScaleRef.current });
      }
    };
    mq?.addEventListener("change", onSystemThemeChange);

    const reload = () => {
      void storeListMessages(accountKey, channelId, 500).then(setMessages).catch(() => {});
    };
    reload();
    void emit("popout-hello", { accountKey, channelId });

    void listen<{ theme_mode: PagerPreferences["theme_mode"]; ui_scale: number }>(
      "prefs-updated",
      (ev) => {
        themeModeRef.current = ev.payload.theme_mode;
        uiScaleRef.current = ev.payload.ui_scale;
        applyThemeToDocument(ev.payload);
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; message?: CachedMessage }>(
      "popout-message-update",
      (ev) => {
        if (ev.payload.accountKey !== accountKey || ev.payload.channelId !== channelId) return;
        const msg = ev.payload.message;
        if (!msg) {
          reload();
          return;
        }
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.message_id === msg.message_id);
          if (idx >= 0) {
            const next = prev.slice();
            next[idx] = msg;
            return next;
          }
          const next = [...prev, msg];
          return next.length > 500 ? next.slice(next.length - 500) : next;
        });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; messageId: string }>(
      "popout-message-deleted",
      (ev) => {
        if (ev.payload.accountKey !== accountKey || ev.payload.channelId !== channelId) return;
        setMessages((prev) => prev.filter((m) => m.message_id !== ev.payload.messageId));
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{
      accountKey: string;
      selfUserId: string;
      serverName: string;
      customEmojis?: Record<string, string>;
      attachmentPreviews?: Record<string, string>;
    }>(
      "popout-meta",
      (ev) => {
        if (ev.payload.accountKey !== accountKey) return;
        setSelfUserId(ev.payload.selfUserId);
        setServerName(ev.payload.serverName);
        if (ev.payload.customEmojis) {
          setCustomEmojis(new Map(Object.entries(ev.payload.customEmojis)));
        }
        if (ev.payload.attachmentPreviews) {
          setAttachmentPreviews(new Map(Object.entries(ev.payload.attachmentPreviews)));
        }
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ attachmentId: string; url: string }>(
      "popout-preview-update",
      (ev) => {
        setAttachmentPreviews((prev) => {
          if (prev.get(ev.payload.attachmentId) === ev.payload.url) return prev;
          const next = new Map(prev);
          next.set(ev.payload.attachmentId, ev.payload.url);
          return next;
        });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; meta: HistoryPageMeta }>(
      "popout-history-meta",
      (ev) => {
        if (ev.payload.accountKey !== accountKey || ev.payload.channelId !== channelId) return;
        setHistoryMeta(ev.payload.meta);
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{
      accountKey: string;
      channelId: string;
      peerUserId?: string;
      retentionMode?: "archive" | "disappearing" | "delete_on_delivery";
      disappearingTtlSeconds?: number | null;
      canDeleteOnDelivery?: boolean;
    }>(
      "popout-conv-meta",
      (ev) => {
        if (ev.payload.accountKey !== accountKey || ev.payload.channelId !== channelId) return;
        setPeerUserId(ev.payload.peerUserId);
        if (ev.payload.retentionMode) setRetentionMode(ev.payload.retentionMode);
        if (ev.payload.disappearingTtlSeconds !== undefined) {
          setDisappearingTtlSeconds(ev.payload.disappearingTtlSeconds);
        }
        if (ev.payload.canDeleteOnDelivery !== undefined) {
          setCanDeleteOnDelivery(ev.payload.canDeleteOnDelivery);
        }
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ requestId: string; ok: boolean; error?: string }>(
      "popout-action-result",
      (ev) => {
        const pending = pendingActionsRef.current.get(ev.payload.requestId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        pendingActionsRef.current.delete(ev.payload.requestId);
        if (ev.payload.ok) {
          pending.resolve();
        } else {
          pending.reject(new Error(ev.payload.error || "Action failed"));
        }
      },
    ).then((fn) => unsubs.push(fn));

    return () => {
      mq?.removeEventListener("change", onSystemThemeChange);
      for (const [, p] of pendingActionsRef.current) {
        window.clearTimeout(p.timer);
        p.reject(new Error("Pop-out window closed"));
      }
      pendingActionsRef.current.clear();
      for (const u of unsubs) u();
    };
  }, [accountKey, channelId]);

  const conv: ConversationRef = {
    accountKey,
    channelId,
    kind,
    title,
    serverName,
    ...(peerUserId ? { peerUserId } : {}),
  };

  return (
    <div class="popout-shell">
      <ChatView
        conversation={conv}
        messages={messages}
        selfUserId={selfUserId}
        customEmojis={customEmojis}
        attachmentPreviews={attachmentPreviews}
        historyMeta={historyMeta}
        retentionMode={retentionMode}
        disappearingTtlSeconds={disappearingTtlSeconds}
        canDeleteOnDelivery={canDeleteOnDelivery}
        onChangeRetention={
          kind === "dm"
            ? (mode, ttl) => {
                void emit("popout-change-retention", { accountKey, channelId, mode, ttl });
              }
            : undefined
        }
        onVerifyFingerprint={
          peerUserId
            ? () => {
                void emit("popout-verify-fingerprint", {
                  accountKey,
                  channelId,
                  peerUserId,
                  peerName: title,
                });
              }
            : undefined
        }
        onManageGroup={
          kind === "group_dm"
            ? () => {
                void emit("popout-manage-group", { accountKey, channelId });
              }
            : undefined
        }
        isPopout
        onLoadOlderRemote={async () => {
          await emit("popout-load-older", { accountKey, channelId });
        }}
        onSendMessage={(body, replyToId) =>
          dispatchPopoutAction("popout-send-message", { accountKey, channelId, body, replyToId: replyToId ?? null })
        }
        onEditMessage={(messageId, body) =>
          dispatchPopoutAction("popout-edit-message", { accountKey, channelId, messageId, body })
        }
        onDeleteMessage={(messageId) =>
          dispatchPopoutAction("popout-delete-message", { accountKey, channelId, messageId })
        }
        onStartCall={(video) => {
          void emit("popout-start-call", { accountKey, channelId, video, title });
        }}
        onSendFile={(p2p) => {
          void emit("popout-send-file", { accountKey, channelId, p2p });
        }}
        onDownloadAttachment={(meta) => {
          void emit("popout-download-attachment", { accountKey, channelId, meta });
        }}
      />
    </div>
  );
}
