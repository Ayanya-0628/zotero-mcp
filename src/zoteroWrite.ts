import { debugLog } from "./logger.js";

const DEFAULT_CANDIDATES = [
  "http://127.0.0.1:23119/api",
  "http://localhost:23119/api",
  "http://127.0.0.1:23119",
  "http://localhost:23119"
];
const REQUEST_TIMEOUT_MS = 15000;
const DETECTION_RETRY_MS = 30000;
const CROSSREF_BASE = "https://api.crossref.org/works";
const CROSSREF_TIMEOUT_MS = 12000;

function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/api")) {
    return trimmed;
  }
  return `${trimmed}/api`;
}

function readHeaders() {
  return {
    Origin: "https://www.zotero.org",
    "Zotero-Allowed-Request": "true",
    "Zotero-API-Version": "3",
    "User-Agent": "zotero-local-mcp",
    Accept: "application/json"
  } as Record<string, string>;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Writes go through the "Zotero Write Endpoint" plugin (in-process saveTx),
// because the official local API is read-only (POST/PATCH/DELETE → 405/501).
// The plugin registers /zotero-write/* on the same server (port 23119).
// ---------------------------------------------------------------------------
const PLUGIN_WRITE_BASE = "http://127.0.0.1:23119/zotero-write";

async function callWritePlugin(path: string, body: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${PLUGIN_WRITE_BASE}/${path}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      timeoutMs
    );
  } catch (error) {
    throw new Error(
      `Cannot reach the Zotero Write Endpoint plugin at ${PLUGIN_WRITE_BASE}/${path}. ` +
        `Ensure Zotero is running and the 'Zotero Write Endpoint' plugin is installed & enabled. (${String(error)})`
    );
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    let msg = text;
    try { msg = (JSON.parse(text) as { error?: string }).error || text; } catch { /* keep raw */ }
    throw new Error(`Zotero Write Endpoint /${path} → HTTP ${response.status}: ${msg}`);
  }
  return text ? JSON.parse(text) : {};
}

// Adapt the plugin's { created: [keys] } into the legacy WriteCreateResult shape
// that callers expect (successful["0"].key).
function createdKeysToWriteResult(keys: string[]): WriteCreateResult {
  const successful: WriteCreateResult["successful"] = {};
  keys.forEach((key, i) => {
    successful[String(i)] = { key, version: 0, data: {} };
  });
  return { successful, unchanged: {}, failed: {} };
}

export type CrossrefWork = {
  DOI?: string;
  type?: string;
  title?: string[];
  "container-title"?: string[];
  "short-container-title"?: string[];
  author?: Array<{ given?: string; family?: string; name?: string; sequence?: string }>;
  editor?: Array<{ given?: string; family?: string; name?: string }>;
  issued?: { "date-parts"?: number[][] };
  published?: { "date-parts"?: number[][] };
  "published-print"?: { "date-parts"?: number[][] };
  "published-online"?: { "date-parts"?: number[][] };
  volume?: string;
  issue?: string;
  page?: string;
  publisher?: string;
  "publisher-location"?: string;
  abstract?: string;
  URL?: string;
  ISSN?: string[];
  ISBN?: string[];
  language?: string;
};

const CROSSREF_TYPE_TO_ZOTERO: Record<string, string> = {
  "journal-article": "journalArticle",
  "book-chapter": "bookSection",
  "book": "book",
  "edited-book": "book",
  "monograph": "book",
  "proceedings-article": "conferencePaper",
  "report": "report",
  "posted-content": "preprint",
  "dissertation": "thesis",
  "reference-entry": "encyclopediaArticle",
  "review": "journalArticle",
  "other": "document"
};

function stripJatsTags(text: string): string {
  return text
    .replace(/<jats:[^>]+>/g, "")
    .replace(/<\/jats:[^>]+>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pickDateString(work: CrossrefWork): string | null {
  const candidates = [work.issued, work["published-print"], work["published-online"], work.published];
  for (const c of candidates) {
    const parts = c?.["date-parts"]?.[0];
    if (parts && parts.length > 0) {
      const [y, m, d] = parts;
      if (typeof y !== "number") continue;
      if (typeof m === "number" && typeof d === "number") {
        return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      }
      if (typeof m === "number") {
        return `${y}-${String(m).padStart(2, "0")}`;
      }
      return String(y);
    }
  }
  return null;
}

export type ZoteroItemDraft = {
  itemType: string;
  title: string;
  creators: Array<
    | { creatorType: string; firstName: string; lastName: string }
    | { creatorType: string; name: string }
  >;
  date?: string;
  publicationTitle?: string;
  journalAbbreviation?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  place?: string;
  DOI?: string;
  url?: string;
  ISSN?: string;
  ISBN?: string;
  abstractNote?: string;
  language?: string;
  collections?: string[];
  tags?: Array<{ tag: string }>;
};

export function crossrefToZoteroDraft(work: CrossrefWork, collectionKey?: string): ZoteroItemDraft {
  const itemType = CROSSREF_TYPE_TO_ZOTERO[work.type || ""] || "journalArticle";
  const title = (work.title && work.title[0]) || "(untitled)";

  const authors = (work.author || []).map((a) => {
    if (a.family || a.given) {
      return {
        creatorType: "author",
        firstName: a.given || "",
        lastName: a.family || ""
      };
    }
    return { creatorType: "author", name: a.name || "" };
  });
  const editors = (work.editor || []).map((a) => {
    if (a.family || a.given) {
      return {
        creatorType: "editor",
        firstName: a.given || "",
        lastName: a.family || ""
      };
    }
    return { creatorType: "editor", name: a.name || "" };
  });

  const draft: ZoteroItemDraft = {
    itemType,
    title,
    creators: [...authors, ...editors]
  };

  const date = pickDateString(work);
  if (date) draft.date = date;

  const container = work["container-title"]?.[0];
  const containerShort = work["short-container-title"]?.[0];
  if (container) {
    if (itemType === "bookSection" || itemType === "conferencePaper") {
      (draft as Record<string, unknown>).bookTitle = container;
    } else {
      draft.publicationTitle = container;
    }
  }
  if (containerShort) draft.journalAbbreviation = containerShort;

  if (work.volume) draft.volume = work.volume;
  if (work.issue) draft.issue = work.issue;
  if (work.page) draft.pages = work.page;
  if (work.publisher) draft.publisher = work.publisher;
  if (work["publisher-location"]) draft.place = work["publisher-location"];
  if (work.DOI) draft.DOI = work.DOI;
  if (work.URL) draft.url = work.URL;
  if (work.ISSN && work.ISSN.length > 0) draft.ISSN = work.ISSN.join(", ");
  if (work.ISBN && work.ISBN.length > 0) draft.ISBN = work.ISBN.join(", ");
  if (work.abstract) draft.abstractNote = stripJatsTags(work.abstract);
  if (work.language) draft.language = work.language;

  if (collectionKey) draft.collections = [collectionKey];

  return draft;
}

export async function fetchCrossrefWork(doi: string): Promise<CrossrefWork> {
  const cleanDoi = doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const url = `${CROSSREF_BASE}/${encodeURIComponent(cleanDoi)}`;
  const response = await fetchWithTimeout(
    url,
    { headers: { "User-Agent": "zotero-local-mcp (mailto:local@local)", Accept: "application/json" } },
    CROSSREF_TIMEOUT_MS
  );
  if (!response.ok) {
    throw new Error(`Crossref HTTP ${response.status} for DOI ${cleanDoi}`);
  }
  const payload = (await response.json()) as { message?: CrossrefWork };
  if (!payload.message) {
    throw new Error(`Crossref returned no message for DOI ${cleanDoi}`);
  }
  return payload.message;
}

export type WriteCreateResult = {
  successful: Record<string, { key: string; version: number; data: Record<string, unknown> }>;
  unchanged: Record<string, unknown>;
  failed: Record<string, { code: number; message: string }>;
};

export class ZoteroWriteClient {
  private detectedBaseUrl: string | null = null;
  private lastDetectAt = 0;

  async getBaseUrl(): Promise<string | null> {
    if (this.detectedBaseUrl !== null) return this.detectedBaseUrl;
    const now = Date.now();
    if (this.lastDetectAt > 0 && now - this.lastDetectAt < DETECTION_RETRY_MS) {
      return null;
    }
    this.lastDetectAt = now;

    const envBase = process.env.ZOTERO_API_BASE_URL;
    const candidates = envBase ? [normalizeBaseUrl(envBase), ...DEFAULT_CANDIDATES] : DEFAULT_CANDIDATES;
    for (const candidate of candidates) {
      const base = normalizeBaseUrl(candidate);
      try {
        const response = await fetchWithTimeout(`${base}/`, { headers: readHeaders() }, 1500);
        if (response.ok) {
          this.detectedBaseUrl = base;
          return base;
        }
      } catch (error) {
        debugLog("write-detect", "candidate probe failed", { candidate: base, error });
      }
    }
    return null;
  }

  async createItem(draft: ZoteroItemDraft): Promise<WriteCreateResult> {
    const r = await callWritePlugin("create-items", { items: [draft] });
    return createdKeysToWriteResult((r.created as string[]) || []);
  }

  async getItemRaw(itemKey: string): Promise<{ key: string; version: number; data: Record<string, unknown> }> {
    const base = await this.getBaseUrl();
    if (!base) throw new Error("Zotero local API not available.");
    const url = `${base}/users/0/items/${encodeURIComponent(itemKey)}`;
    const response = await fetchWithTimeout(url, { headers: readHeaders() }, REQUEST_TIMEOUT_MS);
    if (!response.ok) {
      throw new Error(`GET ${url} → HTTP ${response.status}`);
    }
    return (await response.json()) as { key: string; version: number; data: Record<string, unknown> };
  }

  async patchItem(
    itemKey: string,
    patch: Record<string, unknown>,
    _version: number
  ): Promise<{ status: number; bodyText: string }> {
    // Route to the plugin's item-update (in-process saveTx; no version handshake needed).
    const r = await callWritePlugin("item-update", { items: [{ key: itemKey, ...patch }] });
    return { status: 200, bodyText: JSON.stringify(r) };
  }

  async addToCollection(itemKey: string, collectionKey: string): Promise<{
    itemKey: string;
    collectionKey: string;
    before: string[];
    after: string[];
    changed: boolean;
  }> {
    const current = await this.getItemRaw(itemKey);
    const before = (current.data.collections as string[] | undefined) || [];
    if (before.includes(collectionKey)) {
      return { itemKey, collectionKey, before, after: before, changed: false };
    }
    const after = [...before, collectionKey];
    await this.patchItem(itemKey, { collections: after }, current.version);
    return { itemKey, collectionKey, before, after, changed: true };
  }

  async removeFromCollection(itemKey: string, collectionKey: string): Promise<{
    itemKey: string;
    collectionKey: string;
    before: string[];
    after: string[];
    changed: boolean;
  }> {
    const current = await this.getItemRaw(itemKey);
    const before = (current.data.collections as string[] | undefined) || [];
    if (!before.includes(collectionKey)) {
      return { itemKey, collectionKey, before, after: before, changed: false };
    }
    const after = before.filter((k) => k !== collectionKey);
    await this.patchItem(itemKey, { collections: after }, current.version);
    return { itemKey, collectionKey, before, after, changed: true };
  }

  async addByDoi(doi: string, collectionKey?: string): Promise<{
    doi: string;
    collectionKey: string | null;
    createdItemKey: string | null;
    itemType: string;
    title: string;
    draft: ZoteroItemDraft;
    rawWriteResult: WriteCreateResult;
  }> {
    const work = await fetchCrossrefWork(doi);
    const draft = crossrefToZoteroDraft(work, collectionKey);
    const writeResult = await this.createItem(draft);
    const created = writeResult.successful["0"];
    return {
      doi: work.DOI || doi,
      collectionKey: collectionKey || null,
      createdItemKey: created?.key || null,
      itemType: draft.itemType,
      title: draft.title,
      draft,
      rawWriteResult: writeResult
    };
  }

  async createItemRaw(draft: Record<string, unknown>): Promise<WriteCreateResult> {
    const r = await callWritePlugin("create-items", { items: [draft] });
    return createdKeysToWriteResult((r.created as string[]) || []);
  }

  async deleteItem(itemKey: string): Promise<{ itemKey: string; deleted: boolean; status: number }> {
    const r = await callWritePlugin("delete-items", { keys: [itemKey] });
    const deleted = Array.isArray(r.deleted) && (r.deleted as string[]).includes(itemKey);
    if (!deleted && Array.isArray(r.missing) && (r.missing as string[]).includes(itemKey)) {
      throw new Error(`Item ${itemKey} not found in the library.`);
    }
    return { itemKey, deleted, status: 200 };
  }

  async updateItem(
    itemKey: string,
    patch: Record<string, unknown>
  ): Promise<{
    itemKey: string;
    patch: Record<string, unknown>;
    before: Record<string, unknown>;
    version: number;
    status: number;
  }> {
    const current = await this.getItemRaw(itemKey);
    const before: Record<string, unknown> = {};
    for (const k of Object.keys(patch)) {
      before[k] = (current.data as Record<string, unknown>)[k];
    }
    const result = await this.patchItem(itemKey, patch, current.version);
    return { itemKey, patch, before, version: current.version, status: result.status };
  }

  async createCollection(
    name: string,
    parentCollection?: string
  ): Promise<{
    name: string;
    parentCollection: string | null;
    createdKey: string | null;
    rawWriteResult: WriteCreateResult;
  }> {
    const r = await callWritePlugin("create-collection", {
      name,
      parentCollection: parentCollection || undefined
    });
    const createdKey = (r.key as string) || null;
    return {
      name,
      parentCollection: parentCollection || null,
      createdKey,
      rawWriteResult: createdKey
        ? { successful: { "0": { key: createdKey, version: 0, data: {} } }, unchanged: {}, failed: {} }
        : { successful: {}, unchanged: {}, failed: {} }
    };
  }

  async addNoteToItem(
    parentItemKey: string,
    noteHtml: string,
    tags?: string[]
  ): Promise<{
    parentItemKey: string;
    createdNoteKey: string | null;
    rawWriteResult: WriteCreateResult;
  }> {
    const draft: Record<string, unknown> = {
      itemType: "note",
      parentItem: parentItemKey,
      note: noteHtml
    };
    if (tags && tags.length > 0) draft.tags = tags.map((t) => ({ tag: t }));
    const writeResult = await this.createItemRaw(draft);
    return {
      parentItemKey,
      createdNoteKey: writeResult.successful["0"]?.key || null,
      rawWriteResult: writeResult
    };
  }

  async attachUrl(
    parentItemKey: string,
    url: string,
    title: string,
    accessDate?: string
  ): Promise<{
    parentItemKey: string;
    url: string;
    title: string;
    createdAttachmentKey: string | null;
    rawWriteResult: WriteCreateResult;
  }> {
    const draft: Record<string, unknown> = {
      itemType: "attachment",
      linkMode: "linked_url",
      parentItem: parentItemKey,
      url,
      title
    };
    if (accessDate) draft.accessDate = accessDate;
    const writeResult = await this.createItemRaw(draft);
    return {
      parentItemKey,
      url,
      title,
      createdAttachmentKey: writeResult.successful["0"]?.key || null,
      rawWriteResult: writeResult
    };
  }

  async addTag(
    itemKey: string,
    tag: string
  ): Promise<{ itemKey: string; tag: string; before: string[]; after: string[]; changed: boolean }> {
    const current = await this.getItemRaw(itemKey);
    const rawTags = (current.data.tags as Array<{ tag?: string }> | undefined) || [];
    const before = rawTags.map((t) => t.tag || "").filter(Boolean);
    if (before.includes(tag)) {
      return { itemKey, tag, before, after: before, changed: false };
    }
    const newTagObjs = [...rawTags, { tag }];
    const after = [...before, tag];
    await this.patchItem(itemKey, { tags: newTagObjs }, current.version);
    return { itemKey, tag, before, after, changed: true };
  }

  async removeTag(
    itemKey: string,
    tag: string
  ): Promise<{ itemKey: string; tag: string; before: string[]; after: string[]; changed: boolean }> {
    const current = await this.getItemRaw(itemKey);
    const rawTags = (current.data.tags as Array<{ tag?: string }> | undefined) || [];
    const before = rawTags.map((t) => t.tag || "").filter(Boolean);
    if (!before.includes(tag)) {
      return { itemKey, tag, before, after: before, changed: false };
    }
    const newTagObjs = rawTags.filter((t) => (t.tag || "") !== tag);
    const after = before.filter((t) => t !== tag);
    await this.patchItem(itemKey, { tags: newTagObjs }, current.version);
    return { itemKey, tag, before, after, changed: true };
  }
}

export type ManualItemInput = {
  itemType: string;
  title: string;
  creators?: Array<{
    creatorType?: string;
    firstName?: string;
    lastName?: string;
    name?: string;
  }>;
  date?: string;
  publicationTitle?: string;
  journalAbbreviation?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  place?: string;
  DOI?: string;
  url?: string;
  ISSN?: string;
  ISBN?: string;
  abstractNote?: string;
  language?: string;
  series?: string;
  edition?: string;
  bookTitle?: string;
  proceedingsTitle?: string;
  conferenceName?: string;
  institution?: string;
  reportNumber?: string;
  reportType?: string;
  thesisType?: string;
  university?: string;
  extra?: string;
  collectionKey?: string;
  tags?: string[];
  extraFields?: Record<string, unknown>;
};

export function manualInputToDraft(input: ManualItemInput): Record<string, unknown> {
  const {
    collectionKey,
    tags,
    extraFields,
    creators,
    ...rest
  } = input;
  const draft: Record<string, unknown> = { ...rest };
  if (creators && creators.length > 0) {
    draft.creators = creators.map((c) => {
      const creatorType = c.creatorType || "author";
      if (c.firstName !== undefined || c.lastName !== undefined) {
        return {
          creatorType,
          firstName: c.firstName || "",
          lastName: c.lastName || ""
        };
      }
      return { creatorType, name: c.name || "" };
    });
  }
  if (collectionKey) draft.collections = [collectionKey];
  if (tags && tags.length > 0) draft.tags = tags.map((t) => ({ tag: t }));
  if (extraFields) {
    for (const [k, v] of Object.entries(extraFields)) {
      draft[k] = v;
    }
  }
  return draft;
}
