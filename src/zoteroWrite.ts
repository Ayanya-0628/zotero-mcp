import { debugLog } from "./logger.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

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

function getWriteToken(): string {
  const token = process.env.ZOTERO_WRITE_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "ZOTERO_WRITE_TOKEN is required before using Zotero write tools. " +
        "Set it to the token in Zotero's extensions.zotero.zoteroWriteEndpoint.token preference."
    );
  }
  return token;
}

function redactWriteToken(value: unknown, token: string): string {
  return String(value).split(token).join("[redacted]");
}

async function callWritePlugin(path: string, body: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  const token = getWriteToken();
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${PLUGIN_WRITE_BASE}/${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Zotero-Write-Token": token },
        body: JSON.stringify(body)
      },
      timeoutMs
    );
  } catch {
    throw new Error(
      `Cannot reach the Zotero Write Endpoint plugin at ${PLUGIN_WRITE_BASE}/${path}. ` +
        "Ensure Zotero is running and the 'Zotero Write Endpoint' plugin is installed & enabled."
    );
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    let msg = text;
    try { msg = (JSON.parse(text) as { error?: string }).error || text; } catch { /* keep raw */ }
    throw new Error(
      `Zotero Write Endpoint /${path} → HTTP ${response.status}: ${redactWriteToken(msg, token)}`
    );
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Zotero Write Endpoint /${path} returned invalid JSON.`);
  }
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

const ZOTERO_KEY_PATTERN = /^[A-Z0-9]{8}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const MAX_ATTACH_FILE_BYTES = 120 * 1024 * 1024;
const ATTACH_FILE_TIMEOUT_MS = 120000;

export type CollectionMembershipResult = {
  libraryID: number;
  itemKey: string;
  collectionKey: string;
  before: string[];
  after: string[];
  changed: boolean;
};

export type AttachFileInput = {
  parentItemKey: string;
  filePath: string;
  title?: string;
  expectedSha256?: string;
  libraryID?: number;
};

export type AttachFileResult = {
  libraryID: number;
  parentItemKey: string;
  attachmentKey: string;
  sha256: string;
  status: "created" | "reused";
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isZoteroKey(value: unknown): value is string {
  return typeof value === "string" && ZOTERO_KEY_PATTERN.test(value);
}

function isPositiveLibraryID(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function assertZoteroKey(value: unknown, label: string): asserts value is string {
  if (!isZoteroKey(value)) {
    throw new Error(`${label} must be an eight-character uppercase alphanumeric Zotero key.`);
  }
}

function validateOptionalLibraryID(libraryID: unknown): number | undefined {
  if (libraryID === undefined) return undefined;
  if (!isPositiveLibraryID(libraryID)) {
    throw new Error("libraryID must be a positive integer when provided.");
  }
  return libraryID;
}

function validateExpectedSha256(expectedSha256: unknown): string | undefined {
  if (expectedSha256 === undefined) return undefined;
  if (typeof expectedSha256 !== "string" || !SHA256_PATTERN.test(expectedSha256)) {
    throw new Error("expectedSha256 must be a 64-character SHA-256 hexadecimal digest when provided.");
  }
  return expectedSha256.toLowerCase();
}

async function calculatePdfSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  let bytesRead = 0;
  try {
    for await (const chunk of createReadStream(filePath)) {
      bytesRead += chunk.length;
      if (bytesRead > MAX_ATTACH_FILE_BYTES) {
        throw new Error("PDF file exceeds the 120 MiB limit.");
      }
      hash.update(chunk);
    }
  } catch (error) {
    if (error instanceof Error && error.message === "PDF file exceeds the 120 MiB limit.") {
      throw error;
    }
    throw new Error("Unable to read filePath for SHA-256 validation.");
  }
  return hash.digest("hex");
}

async function canonicalPdfFile(
  filePath: unknown,
  expectedSha256: unknown
): Promise<{ filePath: string; sha256: string }> {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw new Error("filePath must be an absolute local path.");
  }
  const expected = validateExpectedSha256(expectedSha256);

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(filePath);
  } catch {
    throw new Error("filePath must resolve to an existing local file.");
  }

  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(canonicalPath);
  } catch {
    throw new Error("filePath must resolve to an existing local file.");
  }
  if (!fileStat.isFile()) {
    throw new Error("filePath must resolve to a regular local file.");
  }
  if (fileStat.size > MAX_ATTACH_FILE_BYTES) {
    throw new Error("PDF file exceeds the 120 MiB limit.");
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(canonicalPath, "r");
    const prefix = Buffer.alloc(5);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    if (bytesRead !== prefix.length || prefix.toString("ascii") !== "%PDF-") {
      throw new Error("filePath does not begin with a PDF header (%PDF-).");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "filePath does not begin with a PDF header (%PDF-).") {
      throw error;
    }
    throw new Error("Unable to read filePath for PDF validation.");
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }

  const sha256 = await calculatePdfSha256(canonicalPath);
  if (expected && expected !== sha256) {
    throw new Error("filePath SHA-256 does not match expectedSha256.");
  }
  return { filePath: canonicalPath, sha256 };
}

function invalidAttachReceipt(reason: string): never {
  throw new Error(`Zotero Write Endpoint returned an invalid attach-file receipt: ${reason}`);
}

function validateAttachFileReceipt(
  value: unknown,
  parentItemKey: string,
  sha256: string,
  libraryID: number | undefined
): AttachFileResult {
  if (!isRecord(value)) invalidAttachReceipt("response must be an object.");
  if (!isPositiveLibraryID(value.libraryID)) {
    invalidAttachReceipt("libraryID must be a positive integer.");
  }
  if (libraryID !== undefined && value.libraryID !== libraryID) {
    invalidAttachReceipt("libraryID does not match the requested library.");
  }
  if (value.parentItemKey !== parentItemKey) {
    invalidAttachReceipt("parentItemKey does not match the requested parent.");
  }
  if (!isZoteroKey(value.attachmentKey)) {
    invalidAttachReceipt("attachmentKey is not a Zotero key.");
  }
  if (typeof value.sha256 !== "string" || !SHA256_PATTERN.test(value.sha256) || value.sha256.toLowerCase() !== sha256) {
    invalidAttachReceipt("sha256 does not match the validated source PDF.");
  }
  if (value.status !== "created" && value.status !== "reused") {
    invalidAttachReceipt("status must be created or reused.");
  }
  return {
    libraryID: value.libraryID,
    parentItemKey: value.parentItemKey,
    attachmentKey: value.attachmentKey,
    sha256: value.sha256.toLowerCase(),
    status: value.status
  };
}

function invalidCollectionMembershipReceipt(reason: string): never {
  throw new Error(`Zotero Write Endpoint returned an invalid collection-membership receipt: ${reason}`);
}

function validateCollectionMembershipReceipt(
  value: unknown,
  itemKey: string,
  collectionKey: string,
  libraryID: number | undefined,
  action: "add" | "remove"
): CollectionMembershipResult {
  if (!isRecord(value)) invalidCollectionMembershipReceipt("response must be an object.");
  if (!isPositiveLibraryID(value.libraryID)) {
    invalidCollectionMembershipReceipt("libraryID must be a positive integer.");
  }
  if (libraryID !== undefined && value.libraryID !== libraryID) {
    invalidCollectionMembershipReceipt("libraryID does not match the requested library.");
  }
  if (value.itemKey !== itemKey || value.collectionKey !== collectionKey) {
    invalidCollectionMembershipReceipt("item or collection key does not match the request.");
  }
  if (!isStringArray(value.before)) {
    invalidCollectionMembershipReceipt("before must be an array of collection keys.");
  }
  if (!isStringArray(value.after)) {
    invalidCollectionMembershipReceipt("after must be an array of collection keys.");
  }
  if (typeof value.changed !== "boolean") {
    invalidCollectionMembershipReceipt("changed must be boolean.");
  }
  const before = new Set(value.before);
  const after = new Set(value.after);
  const expected = new Set(before);
  if (action === "add") expected.add(collectionKey);
  else expected.delete(collectionKey);
  if (after.size !== expected.size || [...expected].some(key => !after.has(key)) ||
      value.changed !== (before.has(collectionKey) !== after.has(collectionKey))) {
    invalidCollectionMembershipReceipt("membership change does not match the requested action.");
  }
  return {
    libraryID: value.libraryID,
    itemKey: value.itemKey,
    collectionKey: value.collectionKey,
    before: value.before,
    after: value.after,
    changed: value.changed
  };
}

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
    // Local plugin updates are explicit last-writer replacements; Zotero's sync
    // version is not used as a local compare-and-swap token.
    const r = await callWritePlugin("item-update", { items: [{ key: itemKey, ...patch }] });
    return { status: 200, bodyText: JSON.stringify(r) };
  }

  private async changeCollectionMembership(
    itemKey: string,
    collectionKey: string,
    action: "add" | "remove",
    libraryID?: number
  ): Promise<CollectionMembershipResult> {
    assertZoteroKey(itemKey, "itemKey");
    assertZoteroKey(collectionKey, "collectionKey");
    const validatedLibraryID = validateOptionalLibraryID(libraryID);
    const result = await callWritePlugin("collection-membership", {
      itemKey,
      collectionKey,
      action,
      ...(validatedLibraryID === undefined ? {} : { libraryID: validatedLibraryID })
    });
    return validateCollectionMembershipReceipt(result, itemKey, collectionKey, validatedLibraryID, action);
  }

  async addToCollection(
    itemKey: string,
    collectionKey: string,
    libraryID?: number
  ): Promise<CollectionMembershipResult> {
    return this.changeCollectionMembership(itemKey, collectionKey, "add", libraryID);
  }

  async removeFromCollection(
    itemKey: string,
    collectionKey: string,
    libraryID?: number
  ): Promise<CollectionMembershipResult> {
    return this.changeCollectionMembership(itemKey, collectionKey, "remove", libraryID);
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

  async attachFile(input: AttachFileInput): Promise<AttachFileResult> {
    assertZoteroKey(input.parentItemKey, "parentItemKey");
    const libraryID = validateOptionalLibraryID(input.libraryID);
    if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim())) {
      throw new Error("title must be a nonempty string when provided.");
    }
    const file = await canonicalPdfFile(input.filePath, input.expectedSha256);
    const result = await callWritePlugin(
      "attach-file",
      {
        parentItemKey: input.parentItemKey,
        filePath: file.filePath,
        ...(input.title === undefined ? {} : { title: input.title }),
        expectedSha256: file.sha256,
        ...(libraryID === undefined ? {} : { libraryID })
      },
      ATTACH_FILE_TIMEOUT_MS
    );
    return validateAttachFileReceipt(result, input.parentItemKey, file.sha256, libraryID);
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
