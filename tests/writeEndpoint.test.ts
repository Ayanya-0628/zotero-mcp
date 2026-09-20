import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createHash, webcrypto } from "node:crypto";

const bootstrap = await fs.readFile(new URL("../zotero-write-endpoint/bootstrap.js", import.meta.url), "utf8");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pdf = Buffer.from("%PDF-1.7\nfixture content\n%%EOF");

async function harness(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-endpoint-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "paper.pdf");
  await fs.writeFile(source, pdf);
  const prefs = new Map<string, string>();
  const items = new Map<number, any>();
  const collections = new Map<number, any>();
  const saves: Array<{ kind: string; skipSelect: boolean; transaction: boolean }> = [];
  const imports: any[] = [];
  let nextID = 10;
  let transaction = false;
  let copyOverride: Buffer | undefined;
  let cleanupFailure = false;
  class Item {
    id = nextID++;
    key = `ITEM${String(this.id).padStart(4, "0")}`;
    libraryID = 1;
    deleted = false;
    parentID: number | undefined;
    attachmentContentType = "";
    attachmentLinkMode = 0;
    filePath: string | undefined;
    memberships = [1];
    fields: Record<string, any> = {};
    constructor(public type = "journalArticle") { items.set(this.id, this); }
    isRegularItem() { return this.type === "journalArticle"; }
    getAttachments() { return [...items.values()].filter(i => i.parentID === this.id && !i.deleted).map(i => i.id); }
    getCollections() { return [...this.memberships]; }
    addToCollection(id: number) { if (!this.memberships.includes(id)) this.memberships.push(id); }
    removeFromCollection(id: number) { this.memberships = this.memberships.filter(k => k !== id); }
    setCollections(keys: string[]) { this.memberships = keys.map(key => [...collections.values()].find(c => c.key === key).id); }
    setField(key: string, value: any) { this.fields[key] = value; }
    setCreators() {}
    setTags() {}
    setNote() {}
    async save(options: any = {}) {
      saves.push({ kind: this.type, skipSelect: options.skipSelect === true, transaction });
      return this.id;
    }
    async saveTx(options: any) { return this.save(options); }
    async getFilePathAsync() { return this.filePath; }
    async eraseTx() {
      if (cleanupFailure) throw new Error("simulated cleanup error");
      items.delete(this.id);
      if (this.filePath) await fs.rm(this.filePath, { force: true });
    }
  }
  class Collection {
    id = nextID++;
    key = `COLL${String(this.id).padStart(4, "0")}`;
    libraryID = 1;
    deleted = false;
    name = "";
    parentKey: string | undefined;
    constructor() { collections.set(this.id, this); }
    async saveTx(options: any) { saves.push({ kind: "collection", skipSelect: options.skipSelect === true, transaction }); }
  }
  collections.set(1, { id: 1, key: "BASE0001", libraryID: 1 });
  collections.set(2, { id: 2, key: "TARGET02", libraryID: 1 });
  collections.set(3, { id: 3, key: "TARGET03", libraryID: 1 });
  collections.set(4, { id: 4, key: "OTHER004", libraryID: 2 });
  const parent = new Item();
  const otherParent = new Item();
  otherParent.libraryID = 2;
  const libraries = new Map([[1, { editable: true, filesEditable: true }], [2, { editable: true, filesEditable: true }]]);
  const Zotero: any = {
    version: "test", initializationPromise: Promise.resolve(), debug() {},
    Prefs: { get: (key: string) => prefs.get(key), set: (key: string, value: string) => prefs.set(key, value) },
    Libraries: { userLibraryID: 1, get: (id: number) => libraries.get(id) },
    Items: {
      getByLibraryAndKeyAsync: async (libraryID: number, key: string) => [...items.values()].find(i => i.key === key && i.libraryID === libraryID),
      getAsync: async (id: number) => items.get(id)
    },
    Collections: {
      getByLibraryAndKeyAsync: async (libraryID: number, key: string) => [...collections.values()].find(c => c.key === key && c.libraryID === libraryID),
      get: (id: number) => collections.get(id)
    },
    DB: { executeTransaction: async (callback: () => Promise<any>) => {
      assert.equal(transaction, false, "writes must not overlap");
      transaction = true;
      try { return await callback(); } finally { transaction = false; }
    } },
    Item, Collection,
    File: { pathToFile: (p: string) => ({ path: p, normalize() {} }) },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0, LINK_MODE_IMPORTED_URL: 1,
      importFromFile: async (options: any) => {
        imports.push(options);
        const child = new Item("attachment");
        child.libraryID = items.get(options.parentItemID).libraryID;
        child.parentID = options.parentItemID;
        child.attachmentContentType = options.contentType;
        child.filePath = path.join(dir, child.key + ".pdf");
        await fs.writeFile(child.filePath, copyOverride || await fs.readFile(options.file));
        return child;
      }
    },
    Server: { Endpoints: {} }
  };
  Object.defineProperty(Zotero, "getActiveZoteroPane", { get() { throw new Error("UI selection must never be consulted"); } });
  const context = vm.createContext({ Zotero, crypto: webcrypto, PathUtils: { isAbsolute: path.isAbsolute }, IOUtils: {
    stat: async (p: string) => { const s = await fs.stat(p); return { type: s.isFile() ? "regular" : "directory", size: s.size }; },
    read: async (p: string, options: any) => (await fs.readFile(p)).subarray(0, options.maxBytes)
  } });
  vm.runInContext(bootstrap, context);
  await context.startup({}, 1);
  const token = prefs.get("zoteroWriteEndpoint.token")!;
  async function request(route: string, data: any = {}, tokenValue: string | undefined = token) {
    const endpoint = new Zotero.Server.Endpoints[`/zotero-write/${route}`]();
    assert.equal(endpoint.init.length, 1, "Zotero only supplies headers to single-argument endpoints");
    assert.equal(endpoint.allowRequestsFromUnsafeWebContent, false);
    const [status, contentType, text] = await endpoint.init({ method: "POST", data, headers: { "x-zotero-write-token": tokenValue } });
    assert.equal(contentType, "application/json");
    return { status, body: JSON.parse(text) };
  }
  const attach = (overrides: any = {}) => request("attach-file", {
    parentItemKey: parent.key, filePath: source, expectedSha256: hash(pdf), ...overrides
  });
  return { request, attach, context, token, prefs, parent, otherParent, items, collections, libraries, saves, imports, source,
    setCopyOverride: (bytes?: Buffer) => { copyOverride = bytes; },
    failCleanup: () => { cleanupFailure = true; }
  };
}

test("every non-health endpoint requires a token before accessing library state", async t => {
  const h = await harness(t);
  for (const route of ["search", "create-items", "item-update", "delete-items", "create-collection", "add-by-identifier", "collection-membership", "attach-file"]) {
    const r = await h.request(route, {}, "incorrect-token");
    assert.equal(r.status, 401, route);
    assert.ok(!JSON.stringify(r).includes(h.token));
  }
  assert.equal(h.imports.length, 0);
  assert.equal(h.saves.length, 0);
  const version = await h.request("version", {}, "");
  assert.equal(version.status, 200);
  assert.ok(!JSON.stringify(version).includes(h.token));
  await h.context.startup({}, 1);
  assert.equal(h.prefs.get("zoteroWriteEndpoint.token"), h.token, "startup must preserve the installation token");
});

test("concurrent filing keeps both additions and earlier memberships without consulting selection", async t => {
  const h = await harness(t);
  const results = await Promise.all(["TARGET02", "TARGET03"].map(collectionKey =>
    h.request("collection-membership", { itemKey: h.parent.key, collectionKey, action: "add" })));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(new Set(h.parent.memberships), new Set([1, 2, 3]));
  assert.deepEqual(results[1].body.before, ["BASE0001", "TARGET02"]);
  assert.ok(h.saves.every(s => s.transaction && s.skipSelect));
  const repeated = await h.request("collection-membership", { itemKey: h.parent.key, collectionKey: "TARGET02", action: "add" });
  assert.equal(repeated.body.changed, false);
  await h.request("collection-membership", { itemKey: h.parent.key, collectionKey: "TARGET02", action: "remove" });
  assert.deepEqual(h.parent.memberships, [1, 3]);
});

test("collection and parent keys are resolved in the specified library", async t => {
  const h = await harness(t);
  const bad = await h.request("collection-membership", { itemKey: h.parent.key, collectionKey: "OTHER004", action: "add" });
  assert.equal(bad.status, 400);
  assert.deepEqual(h.parent.memberships, [1]);
  assert.equal((await h.attach({ libraryID: 2 })).status, 400);
  assert.equal((await h.attach({ libraryID: -1 })).status, 400);
  h.libraries.get(1)!.filesEditable = false;
  assert.equal((await h.attach()).status, 403);
  assert.equal(h.imports.length, 0);
});

test("simultaneous imports reuse one verified stored child, including retries with another title", async t => {
  const h = await harness(t);
  const results = await Promise.all([h.attach({ title: "First title" }), h.attach({ title: "Another title" })]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(results.map(r => r.body.status), ["created", "reused"]);
  assert.equal(results[0].body.attachmentKey, results[1].body.attachmentKey);
  assert.equal(results[0].body.sha256, hash(pdf));
  assert.equal(h.imports.length, 1);
  assert.equal(h.imports[0].saveOptions.skipSelect, true);
  assert.equal((await h.attach()).body.status, "reused");
});

test("same bytes under another explicit parent create a separate child; same filename is not identity", async t => {
  const h = await harness(t);
  await h.attach();
  const other = await h.attach({ libraryID: 2, parentItemKey: h.otherParent.key });
  assert.equal(other.status, 200);
  assert.equal(other.body.libraryID, 2);
  assert.equal(other.body.status, "created");
  const differentPdf = Buffer.from("%PDF-1.7\ndifferent content");
  await fs.writeFile(h.source, differentPdf);
  assert.equal((await h.attach({ expectedSha256: hash(differentPdf) })).body.status, "created");
  assert.equal(h.imports.length, 3);
});

test("reject malformed paths, source hash mismatches and invalid parent types before import", async t => {
  const h = await harness(t);
  assert.equal((await h.attach({ filePath: "relative.pdf" })).status, 400);
  assert.equal((await h.attach({ expectedSha256: "0".repeat(64) })).status, 409);
  assert.equal((await h.attach({ expectedSha256: "bad" })).status, 400);
  await fs.writeFile(h.source, "plain text");
  assert.equal((await h.attach()).status, 400);
  h.parent.deleted = true;
  assert.equal((await h.attach()).status, 400);
  h.parent.deleted = false;
  h.parent.type = "attachment";
  assert.equal((await h.attach()).status, 400);
  assert.equal(h.imports.length, 0);
});

test("verify the copied file; compensate only the new child and let subsequent writes run", async t => {
  const h = await harness(t);
  h.setCopyOverride(Buffer.from("%PDF-1.7\nchanged while copying"));
  const failure = await h.attach();
  assert.equal(failure.status, 500);
  assert.match(failure.body.error, /Stored PDF failed SHA-256/);
  assert.equal(h.items.size, 2, "keep the original parents, remove only the failed child");
  h.setCopyOverride();
  assert.equal((await h.attach()).body.status, "created");
});

test("report orphan key when compensation fails instead of reporting import success", async t => {
  const h = await harness(t);
  h.setCopyOverride(Buffer.from("%PDF-1.7\nchanged"));
  h.failCleanup();
  const failure = await h.attach();
  assert.equal(failure.status, 500);
  assert.match(failure.body.error, /cleanup also failed for ITEM\d{4}/);
});

test("new collections and metadata records request skipSelect for background work", async t => {
  const h = await harness(t);
  assert.equal((await h.request("create-collection", { name: "Background", parentCollection: "BASE0001" })).status, 200);
  assert.equal((await h.request("create-items", { items: [{ itemType: "journalArticle", title: "Background", collections: ["BASE0001"] }] })).status, 200);
  assert.ok(h.saves.length >= 2);
  assert.ok(h.saves.every(s => s.skipSelect));
  const created = [...h.collections.values()].find(c => c.name === "Background");
  assert.equal(created.parentKey, "BASE0001");
});
