import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZoteroWriteClient } from "../src/zoteroWrite.js";

function setWriteToken(
  t: { after: (callback: () => void) => void },
  token: string | undefined
): void {
  const previous = process.env.ZOTERO_WRITE_TOKEN;
  if (token === undefined) delete process.env.ZOTERO_WRITE_TOKEN;
  else process.env.ZOTERO_WRITE_TOKEN = token;
  t.after(() => {
    if (previous === undefined) delete process.env.ZOTERO_WRITE_TOKEN;
    else process.env.ZOTERO_WRITE_TOKEN = previous;
  });
}

function replaceFetch(
  t: { after: (callback: () => void) => void },
  fetchImpl: typeof fetch
): void {
  const previous = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => {
    globalThis.fetch = previous;
  });
}

test("plugin writes require an auth token before making HTTP requests", async (t) => {
  setWriteToken(t, undefined);
  let calls = 0;
  replaceFetch(t, async () => {
    calls += 1;
    return new Response("unexpected", { status: 500 });
  });

  const writer = new ZoteroWriteClient();
  await assert.rejects(
    () => writer.createItemRaw({ itemType: "document", title: "No token" }),
    /ZOTERO_WRITE_TOKEN is required/
  );
  assert.equal(calls, 0);
});

test("plugin writes send a trimmed token header without exposing it in errors", async (t) => {
  const token = "write-token-secret-123";
  setWriteToken(t, `  ${token}  `);
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  replaceFetch(t, async (url, init) => {
    calls.push({ url: url.toString(), init });
    return new Response(JSON.stringify({ error: `Rejected ${token}` }), { status: 401 });
  });

  const writer = new ZoteroWriteClient();
  await assert.rejects(
    () => writer.createItemRaw({ itemType: "document", title: "Token header" }),
    (error: Error) => {
      assert.match(error.message, /HTTP 401/);
      assert.match(error.message, /\[redacted\]/);
      assert.doesNotMatch(error.message, new RegExp(token));
      return true;
    }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:23119/zotero-write/create-items");
  assert.equal(new Headers(calls[0].init?.headers).get("X-Zotero-Write-Token"), token);
});

test("attachFile canonicalizes a PDF, hashes it, and validates the receipt", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-write-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const pdfPath = path.join(dir, "paper.pdf");
  const bytes = Buffer.from("%PDF-1.7\nlocal attachment\n");
  await fs.writeFile(pdfPath, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  setWriteToken(t, "test-token");
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  replaceFetch(t, async (url, init) => {
    calls.push({ url: url.toString(), init });
    return new Response(
      JSON.stringify({
        libraryID: 7,
        parentItemKey: "PARENT01",
        attachmentKey: "ATTACH01",
        sha256,
        status: "created"
      }),
      { status: 200 }
    );
  });

  const writer = new ZoteroWriteClient();
  const result = await writer.attachFile({
    parentItemKey: "PARENT01",
    filePath: pdfPath,
    title: "Paper PDF",
    expectedSha256: sha256.toUpperCase(),
    libraryID: 7
  });

  assert.deepEqual(result, {
    libraryID: 7,
    parentItemKey: "PARENT01",
    attachmentKey: "ATTACH01",
    sha256,
    status: "created"
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:23119/zotero-write/attach-file");
  assert.equal((calls[0].init as RequestInit).method, "POST");
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.parentItemKey, "PARENT01");
  assert.equal(body.filePath, await fs.realpath(pdfPath));
  assert.equal(body.title, "Paper PDF");
  assert.equal(body.expectedSha256, sha256);
  assert.equal(body.libraryID, 7);
});

test("attachFile rejects invalid local files and expected hashes before HTTP", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-write-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const textPath = path.join(dir, "not-a-pdf.txt");
  const pdfPath = path.join(dir, "paper.pdf");
  await fs.writeFile(textPath, "not a PDF");
  await fs.writeFile(pdfPath, "%PDF-1.7\nlocal attachment\n");
  const largePath = path.join(dir, "too-large.pdf");
  await fs.writeFile(largePath, "%PDF-");
  await fs.truncate(largePath, 120 * 1024 * 1024 + 1);

  setWriteToken(t, "test-token");
  let calls = 0;
  replaceFetch(t, async () => {
    calls += 1;
    return new Response("unexpected", { status: 500 });
  });

  const writer = new ZoteroWriteClient();
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: "relative.pdf" }),
    /absolute local path/
  );
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: textPath }),
    /does not begin with a PDF header/
  );
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: dir }),
    /regular local file/
  );
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: largePath }),
    /120 MiB limit/
  );
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: pdfPath, expectedSha256: "bad" }),
    /64-character SHA-256/
  );
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: pdfPath, expectedSha256: "0".repeat(64) }),
    /does not match expectedSha256/
  );
  assert.equal(calls, 0);
});

test("attachFile rejects a malformed or mismatched endpoint receipt", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-write-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const pdfPath = path.join(dir, "paper.pdf");
  const bytes = Buffer.from("%PDF-1.7\nlocal attachment\n");
  await fs.writeFile(pdfPath, bytes);

  setWriteToken(t, "test-token");
  replaceFetch(t, async () =>
    new Response(
      JSON.stringify({
        libraryID: 1,
        parentItemKey: "PARENT01",
        attachmentKey: "ATTACH01",
        sha256: "f".repeat(64),
        status: "created"
      }),
      { status: 200 }
    )
  );

  const writer = new ZoteroWriteClient();
  await assert.rejects(
    () => writer.attachFile({ parentItemKey: "PARENT01", filePath: pdfPath }),
    /invalid attach-file receipt: sha256 does not match/
  );
});

test("collection membership sends independent atomic intents without local reads", async (t) => {
  setWriteToken(t, "test-token");
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  replaceFetch(t, async (url, init) => {
    calls.push({ url: url.toString(), init });
    const body = JSON.parse(String(init?.body)) as {
      itemKey: string;
      collectionKey: string;
      action: "add" | "remove";
      libraryID?: number;
    };
    return new Response(
      JSON.stringify({
        libraryID: body.libraryID ?? 1,
        itemKey: body.itemKey,
        collectionKey: body.collectionKey,
        before: body.action === "add" ? [] : [body.collectionKey],
        after: body.action === "add" ? [body.collectionKey] : [],
        changed: true
      }),
      { status: 200 }
    );
  });

  const writer = new ZoteroWriteClient();
  const results = await Promise.all([
    writer.addToCollection("ITEM0001", "COLLECT1", 7),
    writer.addToCollection("ITEM0001", "COLLECT1"),
    writer.removeFromCollection("ITEM0001", "COLLECT1", 7)
  ]);

  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url === "http://127.0.0.1:23119/zotero-write/collection-membership"));
  assert.ok(calls.every((call) => call.init?.method === "POST"));
  const intents = calls.map((call) => JSON.parse(String(call.init?.body)));
  assert.deepEqual(intents, [
    { itemKey: "ITEM0001", collectionKey: "COLLECT1", action: "add", libraryID: 7 },
    { itemKey: "ITEM0001", collectionKey: "COLLECT1", action: "add" },
    { itemKey: "ITEM0001", collectionKey: "COLLECT1", action: "remove", libraryID: 7 }
  ]);
  assert.deepEqual(
    results.map((result) => result.changed),
    [true, true, true]
  );
});

test("collection receipts must preserve unrelated memberships and apply the requested action", async t => {
  setWriteToken(t, "test-token");
  replaceFetch(t, async () => new Response(JSON.stringify({
    libraryID: 1, itemKey: "ITEM0001", collectionKey: "COLLECT1",
    before: ["EXISTING"], after: ["COLLECT1"], changed: true
  })));
  await assert.rejects(() => new ZoteroWriteClient().addToCollection("ITEM0001", "COLLECT1"),
    /membership change does not match/);
});
