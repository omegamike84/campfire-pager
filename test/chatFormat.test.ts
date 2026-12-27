import assert from "node:assert/strict";
import test from "node:test";
import {
  isSafeHttpUrl,
  parseChatMessage,
  sanitizeUntrustedText,
  wrapSelection,
} from "../src/utils/chatFormat.ts";

test("sanitizeUntrustedText strips control, bidi override, and zero-width chars", () => {
  const dirty = "hi\u0000\u0007\u202Eevil\u200B\uFEFF\nthere\t!";
  assert.equal(sanitizeUntrustedText(dirty), "hievil\nthere\t!");
});

test("parseChatMessage parses bold, italic, underline, code, links, and emojis", () => {
  const ast = parseChatMessage(
    "Hello **bold** *ital* __under__ `code` :fire_cat: https://campfire.example/chat.",
  );
  assert.ok(ast.some((n) => n.type === "bold"));
  assert.ok(ast.some((n) => n.type === "italic"));
  assert.ok(ast.some((n) => n.type === "underline"));
  assert.ok(ast.some((n) => n.type === "code" && n.text === "code"));
  assert.ok(ast.some((n) => n.type === "emoji" && n.shortcode === "fire_cat"));
  assert.ok(ast.some((n) => n.type === "link" && n.href === "https://campfire.example/chat"));
});

test("parseChatMessage neutralizes XSS payloads and non-http links", () => {
  const ast = parseChatMessage("<img src=x onerror=alert(1)> javascript:alert(1) data:text/html,hi");
  assert.ok(ast.every((n) => n.type === "text"));
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), null);
  assert.equal(isSafeHttpUrl("data:text/html,hi"), null);
  assert.equal(isSafeHttpUrl("file:///etc/passwd"), null);
  assert.equal(isSafeHttpUrl("https://ok.example/"), "https://ok.example/");
});

test("parseChatMessage extracts fenced code blocks without parsing inner markdown", () => {
  const ast = parseChatMessage("before ```ts\nconst x = **not bold**;\n``` after");
  assert.equal(ast[1].type, "code_block");
  if (ast[1].type === "code_block") {
    assert.equal(ast[1].lang, "ts");
    assert.equal(ast[1].text, "const x = **not bold**;");
  }
});

test("wrapSelection wraps bold/italic/underline markers cleanly", () => {
  const r = wrapSelection("hello world", 6, 11, "__");
  assert.equal(r.value, "hello __world__");
  assert.equal(r.nextStart, 8);
  assert.equal(r.nextEnd, 13);
});
