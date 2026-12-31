import type { PresenceStatus } from "@campfire/sdk/browser";

export interface SlashCommandItem {
  name: string;
  description: string;
  usage?: string;
  botName?: string;
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  { name: "help", description: "List available built-in and bot slash commands", usage: "/help" },
  { name: "me", description: "Send an action message in italics", usage: "/me <action>" },
  { name: "shrug", description: "Append ¯\\_(ツ)_/¯ to your message", usage: "/shrug [message]" },
  { name: "tableflip", description: "Append (╯°□°）╯︵ ┻━┻ to your message", usage: "/tableflip [message]" },
  { name: "unflip", description: "Append ┬─┬ ノ( ゜-゜ノ) to your message", usage: "/unflip [message]" },
  { name: "verify", description: "Verify safety fingerprint", usage: "/verify" },
  { name: "status", description: "Set presence status (online, idle, dnd)", usage: "/status <status>" },
];

const GODOT_ONLY_COMMANDS = new Set(["toy", "cartridge", "scene", "campfire", "tabletop"]);

const VALID_PRESENCE = new Map<string, PresenceStatus>([
  ["online", "online"],
  ["away", "idle"],
  ["idle", "idle"],
  ["dnd", "dnd"],
  ["busy", "dnd"],
]);

export function parseChannelCommandsPayload(raw: unknown): SlashCommandItem[] {
  const out: SlashCommandItem[] = [];
  const seen = new Set<string>();
  const pushItem = (item: unknown, fallbackBotName?: string) => {
    if (!item || typeof item !== "object") return;
    const obj = item as Record<string, unknown>;
    const name = String(obj.name ?? obj.command ?? "").replace(/^\/+/, "").trim();
    if (!name) return;
    const botName = obj.bot_name ? String(obj.bot_name) : fallbackBotName;
    const key = `${name.toLowerCase()}::${(botName ?? "").toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      name,
      description: String(obj.description ?? ""),
      usage: obj.usage ? String(obj.usage) : undefined,
      botName: botName || undefined,
    });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) pushItem(item);
    return out;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as { bots?: unknown[]; commands?: unknown[] };
    if (Array.isArray(rec.bots)) {
      for (const bot of rec.bots) {
        if (!bot || typeof bot !== "object") continue;
        const botObj = bot as Record<string, unknown>;
        const botName = String(botObj.display_name ?? botObj.username ?? botObj.handle ?? "").trim() || undefined;
        if (Array.isArray(botObj.commands)) {
          for (const cmd of botObj.commands) pushItem(cmd, botName);
        }
      }
    }
    if (Array.isArray(rec.commands)) {
      for (const item of rec.commands) pushItem(item);
    }
  }
  return out;
}

export function mergeSlashCommands(botCommands: SlashCommandItem[]): SlashCommandItem[] {
  const out: SlashCommandItem[] = [];
  const seen = new Set<string>();
  for (const cmd of botCommands) {
    const key = `${cmd.name.toLowerCase()}::${(cmd.botName ?? "").toLowerCase()}`;
    if (!cmd.name || seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  for (const cmd of BUILTIN_SLASH_COMMANDS) {
    const key = `${cmd.name.toLowerCase()}::`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  return out;
}

export function filterSlashCommands(input: string, commands: SlashCommandItem[], limit = 8): SlashCommandItem[] {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  const token = input.slice(1).toLowerCase();
  return commands
    .filter(
      (c) => c.name.toLowerCase().startsWith(token) || c.description.toLowerCase().includes(token),
    )
    .slice(0, limit);
}

export async function executeClientSlashCommand(
  input: string,
  ctx: {
    availableCommands: SlashCommandItem[];
    onSendText: (text: string) => Promise<void>;
    onVerifyFingerprint?: () => void;
    onChangeStatus?: (status: PresenceStatus) => void;
    onNotify?: (msg: string) => void;
  },
): Promise<boolean> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return false;
  const name = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();
  const notify = ctx.onNotify ?? (() => {});

  const hasBotOverride = ctx.availableCommands.some(
    (c) => Boolean(c.botName) && c.name.toLowerCase() === name,
  );
  if (hasBotOverride) return false;

  switch (name) {
    case "help": {
      const botNames = ctx.availableCommands.filter((c) => Boolean(c.botName)).map((c) => `/${c.name}`);
      const builtinNames = BUILTIN_SLASH_COMMANDS.map((c) => `/${c.name}`);
      notify(`Built-in: ${builtinNames.join(", ")}${botNames.length > 0 ? ` · Bots: ${botNames.join(", ")}` : ""}`);
      return true;
    }
    case "me": {
      if (!args) {
        notify("Usage: /me <action>");
        return true;
      }
      await ctx.onSendText(`*${args}*`);
      return true;
    }
    case "shrug": {
      await ctx.onSendText(args ? `${args} ¯\\_(ツ)_/¯` : "¯\\_(ツ)_/¯");
      return true;
    }
    case "tableflip": {
      await ctx.onSendText(args ? `${args} (╯°□°）╯︵ ┻━┻` : "(╯°□°）╯︵ ┻━┻");
      return true;
    }
    case "unflip": {
      await ctx.onSendText(args ? `${args} ┬─┬ ノ( ゜-゜ノ)` : "┬─┬ ノ( ゜-゜ノ)");
      return true;
    }
    case "verify": {
      if (ctx.onVerifyFingerprint) ctx.onVerifyFingerprint();
      else notify("Safety fingerprint verification is only available for direct messages.");
      return true;
    }
    case "status": {
      const mapped = VALID_PRESENCE.get(args.toLowerCase());
      if (!mapped) {
        notify("Usage: /status <online|idle|dnd>");
        return true;
      }
      ctx.onChangeStatus?.(mapped);
      notify(`Status set to ${mapped}.`);
      return true;
    }
    default: {
      if (GODOT_ONLY_COMMANDS.has(name)) {
        notify(`/${name} requires the Godot Campfire client for interactive 2D/3D rooms, toys, and cartridges.`);
        return true;
      }
      return false;
    }
  }
}
