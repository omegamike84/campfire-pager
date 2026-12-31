import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

test("Pager Phase 28 PreferencesModal hydrates reachability and documents synced visibility", () => {
  const src = readFileSync(
    resolve(import.meta.dirname, "../src/components/PreferencesModal.tsx"),
    "utf8",
  );
  assert.match(src, /activeSecAccount\.client\.getMe\(\)/);
  assert.match(src, /setReachabilityMode\(tier\)/);
  assert.match(src, /Automatically syncs who can look up your keys/);
});
