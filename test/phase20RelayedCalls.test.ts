import test from "node:test";
import assert from "node:assert/strict";
import { filterTurnOnlyIceServers } from "../src/services/callManager.ts";

test("R3 pager filterTurnOnlyIceServers strips STUN and preserves TURN/TURNS credentials", () => {
  assert.deepEqual(filterTurnOnlyIceServers([{ urls: ["stun:s.example.test:3478"] }]), []);
  assert.deepEqual(
    filterTurnOnlyIceServers([
      {
        urls: ["stun:s.example.test:3478", "turn:t.example.test:3478", "turns:t.example.test:5349"],
        username: "exp:uid",
        credential: "hmac",
      },
    ]),
    [
      {
        urls: ["turn:t.example.test:3478", "turns:t.example.test:5349"],
        username: "exp:uid",
        credential: "hmac",
      },
    ],
  );
});
