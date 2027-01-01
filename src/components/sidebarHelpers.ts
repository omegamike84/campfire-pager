/**
 * Pure, unit-testable helpers for partitioning incoming friend requests
 * into normal Pending vs muted Filtered Requests (Phase 29 CF-8).
 * Zero DOM/Preact dependencies so Node `--test` can import this directly.
 */

export interface PagerPendingFriendLike {
  peer_user_id: string | null;
  peer_handle: string;
  peer_domain: string;
  status: string;
  display_name?: string | null;
  intro_trust_tier?: string;
  is_quarantined?: boolean;
  issuer_nexus_id?: string | null;
}

const INCOMING_STATUSES = new Set([
  "pending_in",
  "pending_incoming",
  "pending_received",
]);

export function isIncomingPendingStatus(status: string | null | undefined): boolean {
  return INCOMING_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

export function shouldNotifyFriendRequest(
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (!payload || typeof payload !== "object") return true;
  return !Boolean(payload.is_quarantined);
}

export function formatIntroTrustTier(tier: string | null | undefined): string {
  switch (String(tier ?? "").trim().toLowerCase()) {
    case "peered":
      return "Peered";
    case "contact_card":
      return "Contact Card";
    case "constellation":
      return "Constellation";
    case "open":
      return "Open";
    case "local":
      return "Local";
    default:
      return "Unpeered";
  }
}
