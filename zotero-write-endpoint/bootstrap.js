/* Zotero Write Endpoint — bootstrap.js
 * Registers local HTTP write endpoints on Zotero's built-in server (port 23119),
 * in-process via Zotero.Server.Endpoints, using official item.saveTx() (safe).
 * Compatible with Zotero 7/8/9 (bootstrapped plugin, no build step).
 */

var registeredPaths = [];
var mutationTail = Promise.resolve();
const TOKEN_PREF = "zoteroWriteEndpoint.token";
const MAX_PDF_BYTES = 120 * 1024 * 1024;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Shared by every MCP process connected to this Zotero instance. A process-local
// mutex in the MCP server would not prevent two agents importing the same file.
function serializeMutation(operation) {
  const result = mutationTail.then(operation);
  mutationTail = result.catch(function () {});
  return result;
}

function ensureToken() {
  if (!Zotero.Prefs.get(TOKEN_PREF)) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    Zotero.Prefs.set(TOKEN_PREF, Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""));
  }
}

function requireToken(headers) {
  const expected = Zotero.Prefs.get(TOKEN_PREF);
  const supplied = headers && headers["x-zotero-write-token"];
  if (typeof expected !== "string" || !expected || typeof supplied !== "string" || supplied !== expected) {
    throw httpError(401, "A valid X-Zotero-Write-Token is required; configure ZOTERO_WRITE_TOKEN in the MCP client.");
  }
}

function requireKey(key, label) {
  if (typeof key !== "string" || !/^[A-Z0-9]{8}$/.test(key)) {
    throw httpError(400, label + " must be an eight-character Zotero key");
  }
}

function editableLibrary(libraryID, files) {
  const library = Zotero.Libraries.get(libraryID);
  if (!library || !library.editable || (files && !library.filesEditable)) {
    throw httpError(403, "The specified library does not permit this write");
  }
  return library;
}

async function regularParent(libraryID, key) {
  requireKey(key, "parentItemKey");
  const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
  if (!item || item.deleted || !item.isRegularItem()) {
    throw httpError(400, "The specified library must contain a non-trashed bibliographic parent with that key");
  }
  return item;
}

function zlog(msg) {
  try { Zotero.debug("[ZoteroWriteEndpoint] " + msg); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Endpoint implementations (return a plain JS value; wrapper JSON-encodes it)
// ---------------------------------------------------------------------------

function defaultLibraryID(data) {
  if (data && data.libraryID !== undefined) {
    if (!Number.isInteger(data.libraryID) || data.libraryID <= 0) {
      throw httpError(400, "libraryID must be a positive integer");
    }
    return data.libraryID;
  }
  return Zotero.Libraries.userLibraryID;
}

async function ep_version() {
  return {
    plugin: "zotero-write-endpoint",
    version: "1.1.0",
    authentication: "X-Zotero-Write-Token",
    zoteroVersion: Zotero.version,
    userLibraryID: Zotero.Libraries.userLibraryID,
    endpoints: registeredPaths
  };
}

// POST { query? | title? | doi? , libraryID?, limit? }
async function ep_search(data) {
  data = data || {};
  const s = new Zotero.Search();
  s.libraryID = defaultLibraryID(data);
  if (data.doi) s.addCondition("DOI", "is", String(data.doi).replace(/^https?:\/\/doi\.org\//i, ""));
  else if (data.title) s.addCondition("title", "contains", data.title);
  else if (data.query) s.addCondition("quicksearch-titleCreatorYear", "contains", data.query);
  else throw new Error("search requires one of: doi, title, query");
  let ids = await s.search();
  const limit = Number.isInteger(data.limit) ? data.limit : 25;
  ids = ids.slice(0, limit);
  const items = await Zotero.Items.getAsync(ids);
  return {
    count: items.length,
    items: items.map(function (it) {
      return {
        key: it.key,
        libraryID: it.libraryID,
        itemType: Zotero.ItemTypes.getName(it.itemTypeID),
        title: it.getField("title"),
        DOI: it.getField("DOI"),
        date: it.getField("date"),
        publicationTitle: it.getField("publicationTitle"),
        creators: it.getCreators().map(function (c) {
          return { firstName: c.firstName, lastName: c.lastName, creatorTypeID: c.creatorTypeID };
        })
      };
    })
  };
}

// POST { libraryID?, items: [ { key, DOI?, title?, creators?, tags?, collections?, <field>... } ] }
async function ep_itemUpdate(data) {
  data = data || {};
  if (!Array.isArray(data.items)) throw new Error("item-update requires an 'items' array");
  const libraryID = defaultLibraryID(data);
  const updated = [];
  for (const itemData of data.items) {
    if (!itemData || !itemData.key) throw new Error("each item needs a 'key'");
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemData.key);
    if (!item) throw new Error("No item with key " + itemData.key + " in library " + libraryID);
    for (const [k, v] of Object.entries(itemData)) {
      switch (k) {
        case "key":
        case "itemType":
        case "version":
        case "libraryID":
          break;
        case "creators": item.setCreators(v); break;
        case "tags": item.setTags(v); break;
        case "collections": item.setCollections(v); break;
        case "relations": item.setRelations(v); break;
        default: item.setField(k, v);
      }
    }
    await item.saveTx({ skipSelect: true });
    updated.push(item.key);
  }
  return { updated: updated, count: updated.length };
}

// POST { libraryID?, collections?, items: [ {itemType, ...} ]  |  "<raw text importable by a translator>" }
async function ep_createItems(data) {
  data = data || {};
  const libraryID = defaultLibraryID(data);
  const collections = data.collections || false;
  const items = data.items;
  let created = [];
  if (Array.isArray(items) && items[0] && typeof items[0] === "object" && items[0].itemType) {
    for (const itemData of items) {
      // 特殊类型: note
      if (itemData.itemType === "note") {
        const note = new Zotero.Item("note");
        note.libraryID = libraryID;
        if (itemData.parentItem) note.parentKey = itemData.parentItem;
        note.setNote(itemData.note || "");
        if (Array.isArray(itemData.tags)) note.setTags(itemData.tags);
        if (!itemData.parentItem && collections && Array.isArray(collections)) note.setCollections(collections);
        await note.saveTx({ skipSelect: true });
        created.push(note.key);
        continue;
      }
      // 特殊类型: attachment(linked_url)
      if (itemData.itemType === "attachment" && (itemData.linkMode === "linked_url" || itemData.url)) {
        let parentItemID;
        if (itemData.parentItem) {
          const p = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, itemData.parentItem);
          if (p) parentItemID = p.id;
        }
        const att = await Zotero.Attachments.linkFromURL({
          url: itemData.url,
          parentItemID: parentItemID,
          title: itemData.title,
          contentType: itemData.contentType,
          saveOptions: { skipSelect: true },
          collections: (!parentItemID && collections && Array.isArray(collections)) ? collections : undefined
        });
        created.push(att.key);
        continue;
      }
      const item = new Zotero.Item(itemData.itemType);
      item.libraryID = libraryID;
      for (const [k, v] of Object.entries(itemData)) {
        switch (k) {
          case "itemType":
          case "key":
          case "version":
            break;
          case "creators": item.setCreators(v); break;
          case "tags": item.setTags(v); break;
          case "collections": item.setCollections(v); break;
          case "relations": item.setRelations(v); break;
          default: item.setField(k, v);
        }
      }
      if (collections && Array.isArray(collections)) item.setCollections(collections);
      await item.saveTx({ skipSelect: true });
      created.push(item.key);
    }
  } else if (typeof items === "string") {
    await Zotero.Schema.schemaUpdatePromise;
    const translate = new Zotero.Translate.Import();
    translate.setString(items);
    const translators = await translate.getTranslators();
    if (!translators || !translators.length) throw new Error("No translator found for the provided text");
    translate.setTranslator(translators[0]);
    const newItems = await translate.translate({ libraryID, collections, saveOptions: { skipSelect: true } });
    created = newItems.map(function (i) { return i.key; });
  } else {
    throw new Error("create-items requires 'items' as an array of Zotero-JSON objects or an importable string");
  }
  return { created: created, count: created.length };
}

function parseIdentifier(raw) {
  if (raw && typeof raw === "object") return raw;
  let s = String(raw).trim();
  s = s.replace(/^https?:\/\/doi\.org\//i, "").replace(/^doi:\s*/i, "");
  if (/^10\.\d{4,}\//.test(s)) return { DOI: s };
  if (/^(978|979)[\d -]+[\dxX]$/.test(s)) return { ISBN: s.replace(/[ -]/g, "") };
  if (/^arxiv:/i.test(raw) || /^\d{4}\.\d{4,5}(v\d+)?$/.test(s)) return { arXiv: s.replace(/^arxiv:/i, "") };
  if (/^\d{6,9}$/.test(s)) return { PMID: s };
  return { DOI: s };
}

// POST { identifiers: ["10.xxx/...", ...] | [{DOI:"..."}], libraryID?, collections? }
// Fetches full metadata from CrossRef/etc. via Zotero translators (accurate titles).
async function ep_addByIdentifier(data) {
  data = data || {};
  if (!Array.isArray(data.identifiers) || !data.identifiers.length)
    throw new Error("add-by-identifier requires a non-empty 'identifiers' array");
  await Zotero.Schema.schemaUpdatePromise;
  const libraryID = defaultLibraryID(data);
  const collections = data.collections || false;
  const results = [];
  for (const raw of data.identifiers) {
    const identifier = parseIdentifier(raw);
    try {
      const translate = new Zotero.Translate.Search();
      translate.setIdentifier(identifier);
      const translators = await translate.getTranslators();
      if (!translators || !translators.length) {
        results.push({ identifier: raw, ok: false, error: "no translator / not found" });
        continue;
      }
      translate.setTranslator(translators);
      const newItems = await translate.translate({ libraryID, collections, saveOptions: { skipSelect: true } });
      results.push({
        identifier: raw,
        ok: true,
        keys: newItems.map(function (i) { return i.key; }),
        title: newItems[0] ? newItems[0].getField("title") : null
      });
    } catch (e) {
      results.push({ identifier: raw, ok: false, error: String((e && e.message) || e) });
    }
  }
  return { results: results };
}

// POST { libraryID?, keys: ["ABCD1234", ...] }
async function ep_deleteItems(data) {
  data = data || {};
  if (!Array.isArray(data.keys)) throw new Error("delete-items requires a 'keys' array");
  const libraryID = defaultLibraryID(data);
  const deleted = [];
  const missing = [];
  for (const key of data.keys) {
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
    if (!item) { missing.push(key); continue; }
    await item.eraseTx();
    deleted.push(key);
  }
  return { deleted: deleted, missing: missing, count: deleted.length };
}

// POST { libraryID?, name, parentCollection? }
async function ep_createCollection(data) {
  data = data || {};
  if (!data.name) throw new Error("create-collection requires 'name'");
  const libraryID = defaultLibraryID(data);
  const coll = new Zotero.Collection();
  coll.libraryID = libraryID;
  coll.name = data.name;
  if (data.parentCollection) coll.parentKey = data.parentCollection;
  await coll.saveTx({ skipSelect: true });
  return { key: coll.key, name: coll.name, parentCollection: data.parentCollection || null };
}

// Use explicit membership deltas inside the database transaction. Neither this
// endpoint nor attach-file reads or changes the selected collection/window.
async function ep_collectionMembership(data) {
  data = data || {};
  const libraryID = defaultLibraryID(data);
  requireKey(data.itemKey, "itemKey");
  requireKey(data.collectionKey, "collectionKey");
  if (data.action !== "add" && data.action !== "remove") {
    throw httpError(400, "action must be add or remove");
  }
  editableLibrary(libraryID, false);
  return Zotero.DB.executeTransaction(async function () {
    const item = await regularParent(libraryID, data.itemKey);
    const collection = await Zotero.Collections.getByLibraryAndKeyAsync(libraryID, data.collectionKey);
    if (!collection || collection.deleted) {
      throw httpError(400, "The specified library must contain the target collection");
    }
    const before = item.getCollections().map(id => Zotero.Collections.get(id).key);
    const present = before.includes(data.collectionKey);
    const changed = data.action === "add" ? !present : present;
    if (changed) {
      if (data.action === "add") item.addToCollection(collection.id);
      else item.removeFromCollection(collection.id);
      await item.save({ skipSelect: true });
    }
    const after = item.getCollections().map(id => Zotero.Collections.get(id).key);
    return { libraryID, itemKey: item.key, collectionKey: collection.key, before, after, changed };
  });
}

async function pdfDigest(path) {
  const stat = await IOUtils.stat(path);
  if (stat.type !== "regular" || stat.size > MAX_PDF_BYTES) {
    throw httpError(400, "PDF must be a regular file of at most 120 MiB");
  }
  // Bounded reads also cover a file growing after stat(). Web Crypto and IOUtils
  // are supplied by Zotero's plugin sandbox; no deprecated OS.File APIs needed.
  const bytes = await IOUtils.read(path, { maxBytes: MAX_PDF_BYTES + 1 });
  if (bytes.length > MAX_PDF_BYTES || bytes.length < 5 ||
      String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-") {
    throw httpError(400, "File must begin with a PDF header and be at most 120 MiB");
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
}

async function ep_attachFile(data) {
  data = data || {};
  const libraryID = defaultLibraryID(data);
  editableLibrary(libraryID, true);
  const parent = await regularParent(libraryID, data.parentItemKey);
  if (typeof data.filePath !== "string" || !PathUtils.isAbsolute(data.filePath)) {
    throw httpError(400, "filePath must be an absolute path on the Zotero computer");
  }
  if (typeof data.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(data.expectedSha256)) {
    throw httpError(400, "expectedSha256 must be a SHA-256 hex digest");
  }
  if (data.title !== undefined && (typeof data.title !== "string" || !data.title.trim())) {
    throw httpError(400, "title must be a nonempty string when provided");
  }
  const file = Zotero.File.pathToFile(data.filePath);
  file.normalize();
  const expected = data.expectedSha256.toLowerCase();
  if (await pdfDigest(file.path) !== expected) {
    throw httpError(409, "Source PDF differs from expectedSha256; nothing was imported");
  }
  // Deduplicate by actual stored bytes, never by title or filename. Missing,
  // linked, and trashed children cannot satisfy a managed-copy import.
  for (const id of parent.getAttachments()) {
    const child = await Zotero.Items.getAsync(id);
    if (!child || child.deleted || child.parentID !== parent.id || child.libraryID !== libraryID ||
        child.attachmentContentType !== "application/pdf" ||
        ![Zotero.Attachments.LINK_MODE_IMPORTED_FILE, Zotero.Attachments.LINK_MODE_IMPORTED_URL].includes(child.attachmentLinkMode)) continue;
    const childPath = await child.getFilePathAsync();
    if (!childPath) continue;
    try {
      if (await pdfDigest(childPath) === expected) {
        return { libraryID, parentItemKey: parent.key, attachmentKey: child.key, sha256: expected, status: "reused" };
      }
    } catch (error) {
      // An unavailable child is not evidence of a duplicate. Permission and I/O
      // errors must surface instead of silently importing another copy.
      if (error.name !== "NotFoundError") throw error;
    }
  }
  let child;
  try {
    child = await Zotero.Attachments.importFromFile({
      file: file.path, parentItemID: parent.id, title: data.title,
      contentType: "application/pdf", saveOptions: { skipSelect: true }
    });
    if (!child || !child.key || child.parentID !== parent.id || child.libraryID !== libraryID) {
      throw new Error("Zotero did not return an attachment under the requested parent");
    }
    const storedPath = await child.getFilePathAsync();
    if (!storedPath || await pdfDigest(storedPath) !== expected) {
      throw new Error("Stored PDF failed SHA-256 verification (the source may have changed during import)");
    }
    return { libraryID, parentItemKey: parent.key, attachmentKey: child.key, sha256: expected, status: "created" };
  } catch (error) {
    // Only compensate the child created by this call. Never erase a reused
    // attachment or the parent. Report a cleanup failure and its key explicitly.
    if (child && child.id) {
      try { await child.eraseTx(); }
      catch (cleanupError) {
        throw new Error("Attachment verification failed; cleanup also failed for " + child.key + ": " + cleanupError.message);
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Registration on Zotero's HTTP server
// ---------------------------------------------------------------------------

const ROUTES = [
  ["/zotero-write/version",           ["GET", "POST"], ep_version],
  ["/zotero-write/search",            ["POST"],        ep_search],
  ["/zotero-write/item-update",       ["POST"],        ep_itemUpdate],
  ["/zotero-write/create-items",      ["POST"],        ep_createItems],
  ["/zotero-write/add-by-identifier", ["POST"],        ep_addByIdentifier],
  ["/zotero-write/delete-items",      ["POST"],        ep_deleteItems],
  ["/zotero-write/create-collection", ["POST"],        ep_createCollection],
  ["/zotero-write/collection-membership", ["POST"],    ep_collectionMembership],
  ["/zotero-write/attach-file",       ["POST"],        ep_attachFile]
];

function makeEndpoint(fn, methods) {
  return function () {
    return {
      supportedMethods: methods,
      supportedDataTypes: ["application/json"],
      allowRequestsFromUnsafeWebContent: false,
      // One parameter is essential: Zotero passes headers only in this form.
      init: async function (request) {
        try {
          const publicHealthCheck = fn === ep_version;
          if (!publicHealthCheck) requireToken(request.headers);
          const operation = () => fn(request.data);
          const result = publicHealthCheck || fn === ep_search
            ? await operation() : await serializeMutation(operation);
          const json = JSON.stringify(result === undefined ? null : result);
          return [200, "application/json", json];
        } catch (e) {
          zlog("error: " + ((e && e.stack) || e));
          const json = JSON.stringify({ error: String((e && e.message) || e) });
          return [e.status || 500, "application/json", json];
        }
      }
    };
  };
}

function registerEndpoints() {
  if (!Zotero.Server || !Zotero.Server.Endpoints) {
    zlog("Zotero.Server.Endpoints unavailable; is the HTTP server enabled?");
    return;
  }
  for (const [path, methods, fn] of ROUTES) {
    Zotero.Server.Endpoints[path] = makeEndpoint(fn, methods);
    registeredPaths.push(path);
  }
  zlog("registered " + registeredPaths.length + " endpoints: " + registeredPaths.join(", "));
}

function unregisterEndpoints() {
  for (const path of registeredPaths) {
    try { delete Zotero.Server.Endpoints[path]; } catch (e) { /* ignore */ }
  }
  registeredPaths = [];
}

// ---------------------------------------------------------------------------
// Bootstrap lifecycle (Zotero 7+)
// ---------------------------------------------------------------------------

async function startup({ id, version, rootURI }, reason) {
  try { await Zotero.initializationPromise; } catch (e) { /* older API */ }
  ensureToken();
  registerEndpoints();
}

function shutdown() {
  unregisterEndpoints();
}

function install() {}
function uninstall() {}
