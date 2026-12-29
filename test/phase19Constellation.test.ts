import assert from "node:assert/strict";
import test from "node:test";
import { isNonPeeredFederatedDm, selectSafeIceConfig } from "@campfire/sdk/browser";

test("Pager Phase 19 selectSafeIceConfig blocks non-peered host/srflx leaks", () => {
  const mixed = [
    { urls: "stun:stun.example.org:3478" },
    { urls: "turns:turn.example.org:5349", username: "u", credential: "p" },
  ];
  assert.equal(isNonPeeredFederatedDm({ peer_trust_tier: "peered", is_peered_domain: true }), false);
  assert.equal(isNonPeeredFederatedDm({ peer_trust_tier: "constellation", is_peered_domain: false }), true);
  // Fail-closed on missing, null, or empty DM metadata.
  assert.equal(isNonPeeredFederatedDm(undefined), true);
  assert.equal(isNonPeeredFederatedDm(null), true);
  assert.equal(isNonPeeredFederatedDm({}), true);
  assert.equal(
    selectSafeIceConfig([{ urls: "stun:stun.example.org:3478" }], undefined).mode,
    "blocked_no_turn",
  );

  const relay = selectSafeIceConfig(mixed, { peer_trust_tier: "lease", is_peered_domain: false });
  assert.equal(relay.mode, "relay_only");
  assert.equal(relay.rtcConfig?.iceTransportPolicy, "relay");
  assert.equal(relay.rtcConfig?.iceServers.length, 1);

  const blocked = selectSafeIceConfig([{ urls: "stun:stun.example.org:3478" }], {
    peer_trust_tier: "constellation",
    is_peered_domain: false,
  });
  assert.equal(blocked.mode, "blocked_no_turn");
  assert.equal(blocked.rtcConfig, null);
});
