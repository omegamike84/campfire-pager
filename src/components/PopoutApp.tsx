import { emit, listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "preact/hooks";
import { storeListMessages, storeLoadPreferences } from "../sdk/storeClient";
import type { CachedMessage, ConversationRef } from "../types";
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

  useEffect(() => {
    void storeLoadPreferences().then((p) => {
      document.documentElement.style.setProperty("--ui-scale", String(p.ui_scale));
      if (p.theme_mode === "system") {
        document.documentElement.dataset.theme = window.matchMedia?.("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
      } else {
        document.documentElement.dataset.theme = p.theme_mode;
      }
    });

    const reload = () => {
      void storeListMessages(accountKey, channelId, 500).then(setMessages).catch(() => {});
    };
    reload();
    void emit("popout-hello", { accountKey, channelId });

    let unsubMsg: (() => void) | undefined;
    let unsubMeta: (() => void) | undefined;
    void listen<{ accountKey: string; channelId: string }>("popout-message-update", (ev) => {
      if (ev.payload.accountKey === accountKey && ev.payload.channelId === channelId) {
        reload();
      }
    }).then((fn) => (unsubMsg = fn));

    void listen<{
      accountKey: string;
      selfUserId: string;
      serverName: string;
      customEmojis?: Record<string, string>;
    }>(
      "popout-meta",
      (ev) => {
        if (ev.payload.accountKey === accountKey) {
          setSelfUserId(ev.payload.selfUserId);
          setServerName(ev.payload.serverName);
          if (ev.payload.customEmojis) {
            setCustomEmojis(new Map(Object.entries(ev.payload.customEmojis)));
          }
        }
      },
    ).then((fn) => (unsubMeta = fn));

    return () => {
      unsubMsg?.();
      unsubMeta?.();
    };
  }, [accountKey, channelId]);

  const conv: ConversationRef = {
    accountKey,
    channelId,
    kind,
    title,
    serverName,
  };

  return (
    <div class="popout-shell">
      <ChatView
        conversation={conv}
        messages={messages}
        selfUserId={selfUserId}
        customEmojis={customEmojis}
        isPopout
        onSendMessage={async (body, replyToId) => {
          await emit("popout-send-message", { accountKey, channelId, body, replyToId: replyToId ?? null });
        }}
        onEditMessage={async (messageId, body) => {
          await emit("popout-edit-message", { accountKey, channelId, messageId, body });
        }}
        onDeleteMessage={async (messageId) => {
          await emit("popout-delete-message", { accountKey, channelId, messageId });
        }}
        onStartCall={(video) => {
          void emit("popout-start-call", { accountKey, channelId, video, title });
        }}
      />
    </div>
  );
}
