import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeVirtualWindow, formatKeybindFromEvent, isOpaqueKeyHandle } from "../src/utils/chatFormat.ts";

test("R5 pager computeVirtualWindow caps mounted DOM rows at <= 60 across 10,500 messages", () => {
  const win = computeVirtualWindow({
    totalCount: 10500,
    scrollTop: 5000 * 64,
    viewportHeight: 64 * 12,
    estimatedRowHeight: 64,
    maxVisibleRows: 60,
    overscan: 8,
  });
  assert.ok(win.end - win.start <= 60);
  assert.ok(win.topSpacerPx > 0);
  assert.ok(win.bottomSpacerPx > 0);
});

test("R5 pager formatKeybindFromEvent & isOpaqueKeyHandle match Desktop parity", () => {
  assert.equal(formatKeybindFromEvent({ key: "Control", ctrlKey: true }), null);
  assert.equal(formatKeybindFromEvent({ key: "Escape" }), null);
  assert.equal(formatKeybindFromEvent({ key: " ", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Space");
  assert.equal(formatKeybindFromEvent({ key: "m", altKey: true }), "Alt+M");

  const valid = new Uint8Array(24);
  valid.set([0x43, 0x46, 0x4b, 0x48, 0x76, 0x31, 0x00, 0x01], 0);
  assert.equal(isOpaqueKeyHandle(valid), true);
  assert.equal(isOpaqueKeyHandle(new Uint8Array(32)), false);
});

test("R5 pager hygiene: zero hardcoded #RRGGBB hex colors in *.tsx and zero unsafe HTML sinks", () => {
  const srcRoot = path.resolve(import.meta.dirname, "../src");
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(dir, ent.name);
      return ent.isDirectory() ? walk(full) : [full];
    });
  for (const file of walk(srcRoot)) {
    if (!file.endsWith(".tsx") && !file.endsWith(".ts")) continue;
    const text = fs.readFileSync(file, "utf8");
    const codeOnly = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.equal(/dangerouslySetInnerHTML|\binnerHTML\b|\bouterHTML\b/.test(codeOnly), false, file);
    if (file.endsWith(".tsx")) {
      assert.equal(/#[0-9a-fA-F]{6}\b/.test(codeOnly), false, file);
    }
  }
});
