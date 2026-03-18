import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveAttachmentFsPath } from "../src/zotero.js";

test("resolveAttachmentFsPath resolves storage: paths", () => {
  const resolved = resolveAttachmentFsPath("C:/Users/me/Zotero/storage", "ABC123", "storage:paper.pdf");
  assert.equal(resolved, path.join("C:/Users/me/Zotero/storage", "ABC123", "paper.pdf"));
});

test("resolveAttachmentFsPath keeps absolute paths", () => {
  const absolute = path.resolve("C:/data/papers/a.pdf");
  const resolved = resolveAttachmentFsPath("C:/Users/me/Zotero/storage", "ABC123", absolute);
  assert.equal(resolved, absolute);
});
