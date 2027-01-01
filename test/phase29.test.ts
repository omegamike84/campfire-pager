import assert from "node:assert/strict";
import test from "node:test";
import {
  formatIntroTrustTier,
  isIncomingPendingStatus,
  shouldNotifyFriendRequest,
} from "../src/components/sidebarHelpers.ts";

test("Phase 29 Pager: incoming status normalization, mute predicate & trust tier labels", () => {
  assert.equal(isIncomingPendingStatus("pending_in"), true);
  assert.equal(isIncomingPendingStatus("pending_incoming"), true);
  assert.equal(isIncomingPendingStatus("pending_received"), true);
  assert.equal(isIncomingPendingStatus("accepted"), false);

  assert.equal(shouldNotifyFriendRequest({ is_quarantined: true }), false);
  assert.equal(shouldNotifyFriendRequest({ is_quarantined: false }), true);
  assert.equal(formatIntroTrustTier("constellation"), "Constellation");
  assert.equal(formatIntroTrustTier("open"), "Open");
});
