import assert from "node:assert/strict";
import test from "node:test";
import { formatByteSize, sanitizeDownloadFilename } from "../src/utils/filename.ts";
import {
  createSequentialQueue,
  MAX_P2P_FILE_BYTES,
  validateIncomingChunkSize,
} from "../src/services/p2pTransfer.ts";

test("sanitizeDownloadFilename strips traversal, bidi/control, leading dots, reserved names, and caps length", () => {
  assert.equal(sanitizeDownloadFilename("../../evil/report.pdf"), ".._.._evil_report.pdf".replace(/^\.+/, ""));
  assert.equal(sanitizeDownloadFilename(".bashrc"), "bashrc");
  assert.equal(sanitizeDownloadFilename("hi\u202E\u0007file.txt   "), "hifile.txt");
  assert.equal(sanitizeDownloadFilename("CON.txt"), "_CON.txt");
  assert.equal(sanitizeDownloadFilename("nul"), "_nul");
  assert.equal(sanitizeDownloadFilename("   ...   "), "download.bin");
  assert.equal(sanitizeDownloadFilename("trailing. ."), "trailing");
  assert.equal(sanitizeDownloadFilename("a\u2019;calc;\u2019.txt"), "a_;calc;_.txt");
  assert.equal(sanitizeDownloadFilename("a\u2018+$(calc)+\u2018.txt"), "a_+_(calc)+_.txt");
  assert.equal(sanitizeDownloadFilename("a`id`$'x'.txt"), "a_id___x_.txt");

  const longName = `${"a".repeat(200)}.tar.gz`;
  const sanitized = sanitizeDownloadFilename(longName);
  assert.ok(sanitized.length <= 128);
  assert.ok(sanitized.endsWith(".gz"));
});

test("formatByteSize formats B, KiB, MiB, and GiB cleanly", () => {
  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(1536), "1.5 KiB");
  assert.equal(formatByteSize(20 * 1024), "20 KiB");
  assert.equal(formatByteSize(3 * 1024 * 1024), "3.0 MiB");
  assert.equal(formatByteSize(2 * 1024 * 1024 * 1024), "2.00 GiB");
});

test("createSequentialQueue serializes async tasks with varying delays strictly FIFO", async () => {
  const queue = createSequentialQueue();
  const seen: number[] = [];
  const p1 = queue.enqueue(async () => {
    await new Promise((r) => setTimeout(r, 30));
    seen.push(0);
  });
  const p2 = queue.enqueue(async () => {
    await new Promise((r) => setTimeout(r, 5));
    seen.push(1);
  });
  const p3 = queue.enqueue(async () => {
    seen.push(2);
  });
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(seen, [0, 1, 2]);
});

test("validateIncomingChunkSize enforces declared size and MAX_P2P_FILE_BYTES", () => {
  assert.doesNotThrow(() => validateIncomingChunkSize(0, 64, 128));
  assert.doesNotThrow(() => validateIncomingChunkSize(64, 64, 128));
  assert.throws(() => validateIncomingChunkSize(100, 64, 128), /declared size/i);
  assert.throws(
    () => validateIncomingChunkSize(MAX_P2P_FILE_BYTES - 10, 64, MAX_P2P_FILE_BYTES + 100),
    /maximum allowed size/i,
  );
});
