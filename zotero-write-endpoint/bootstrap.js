/* Zotero Write Endpoint — bootstrap.js
 * Registers local HTTP write endpoints on Zotero's built-in server (port 23119),
 * in-process via Zotero.Server.Endpoints, using official item.saveTx() (safe).
 * Compatible with Zotero 7/8/9 (bootstrapped plugin, no build step).
 */

var registeredPaths = [];

function zlog(msg) {
  try { Zotero.debug("[ZoteroWriteEndpoint] " + msg); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Endpoint implementations (return a plain JS value; wrapper JSON-encodes it)
// ---------------------------------------------------------------------------

function defaultLibraryID(data) {
  if (data && Number.isInteger(data.libraryID)) return data.libraryID;
  return Zotero.Libraries.userLibraryID;
}

async function ep_version() {
  return {
    plugin: "zotero-write-endpoint",
    version: "1.0.5",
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
    await item.saveTx();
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
        await note.saveTx();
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
      await item.saveTx();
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
  await coll.saveTx();
  return { key: coll.key, name: coll.name, parentCollection: data.parentCollection || null };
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
  ["/zotero-write/create-collection", ["POST"],        ep_createCollection]
];

// Extract the request body across Zotero server init conventions.
function extractBody(a) {
  // Legacy 2-arg callback style passes the decoded body directly.
  // Newer style may pass a requestData wrapper { method, pathname, query, headers, data }.
  if (a && typeof a === "object" && "data" in a && ("method" in a || "pathname" in a || "headers" in a)) {
    return a.data;
  }
  return a;
}

function makeEndpoint(fn, methods) {
  return function () {
    return {
      supportedMethods: methods,
      supportedDataTypes: ["application/json"],
      init: async function (a, b) {
        const cb = (typeof b === "function") ? b : null;
        const body = extractBody(a);
        try {
          const result = await fn(body);
          const json = JSON.stringify(result === undefined ? null : result);
          if (cb) { cb(200, "application/json", json); return; }
          return [200, "application/json", json];
        } catch (e) {
          zlog("error: " + ((e && e.stack) || e));
          const json = JSON.stringify({ error: String((e && e.message) || e) });
          if (cb) { cb(500, "application/json", json); return; }
          return [500, "application/json", json];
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
  registerEndpoints();
}

function shutdown() {
  unregisterEndpoints();
}

function install() {}
function uninstall() {}
