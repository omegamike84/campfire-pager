import assert from "node:assert/strict";
import test from "node:test";
import { makeAccountKey, normalizeServerUrl } from "../src/sdk/url.ts";

test("normalizeServerUrl normalizes scheme, case, and trailing slashes", () => {
  assert.equal(normalizeServerUrl("https://Campfire.Example.COM///"), "https://campfire.example.com");
  assert.equal(normalizeServerUrl("campfire.example.com/"), "https://campfire.example.com");
  assert.equal(normalizeServerUrl("http://127.0.0.1:8000/sub/"), "http://127.0.0.1:8000/sub");
  assert.throws(() => normalizeServerUrl("   "));
  assert.throws(() => normalizeServerUrl("ftp://example.com"));
});

test("makeAccountKey uniquely scopes (normalized_server_url, username)", () => {
  const k1 = makeAccountKey("https://Family.Example.org/", "Alice");
  const k2 = makeAccountKey("https://family.example.org", "alice");
  const k3 = makeAccountKey("https://friends.example.org", "alice");
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.equal(k1, "https://family.example.org|alice");
});
