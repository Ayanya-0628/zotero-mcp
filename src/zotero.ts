import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { ZoteroApiClient } from "./zoteroApi.js";
import { debugLog } from "./logger.js";

export type CollectionNode = {
  key: string;
  name: string;
  parentKey: string | null;
};

export type ItemSummary = {
  itemKey: string;
  itemType: string;
  title: string;
  date: string | null;
  creators: string[];
};

export type SearchResultItem = ItemSummary & {
  abstractNote: string | null;
  publicationTitle: string | null;
  tags: string[];
  score: number;
  matchedTokens: string[];
};

export type SearchFilters = {
  yearFrom?: number;
  yearTo?: number;
  authorIncludes?: string;
  collectionKey?: string;
};

const QUERY_EXPANSION_MAP: Array<{ pattern: RegExp; expansions: string[] }> = [
  {
    pattern: /(?:\u51a0\u5c42.*\u5149\u6c2e\u5206\u5e03|\u5149\u6c2e\u5206\u5e03|\u51a0\u5c42\u6c2e\u5206\u5e03|\u51a0\u5c42\u5149\u5206\u5e03)/u,
    expansions: [
      "canopy light and nitrogen distribution",
      "canopy nitrogen distribution",
      "light and nitrogen distribution in canopy"
    ]
  },
  {
    pattern: /(?:\u7a3b\u7c73|\u6c34\u7a3b|\u518d\u751f\u7a3b)/u,
    expansions: ["rice", "paddy rice", "ratoon rice"]
  },
  {
    pattern: /\u4ea7\u91cf/u,
    expansions: ["yield", "grain yield", "crop yield"]
  },
  {
    pattern: /\u6c2e/u,
    expansions: ["nitrogen", "nitrogen use efficiency", "nue"]
  }
];

export type ChildItem = {
  itemKey: string;
  itemType: string;
  parentItemKey: string | null;
  title: string | null;
  note: string | null;
  contentType: string | null;
};

export type TagInfo = {
  tag: string;
  count: number;
};

export type PdfAttachment = {
  attachmentKey: string;
  parentItemKey: string;
  contentType: string | null;
  dbPath: string | null;
  isPdf: boolean;
  resolvedPath: string | null;
  fileExists: boolean;
  sizeBytes: number | null;
};

export type HealthCheckResult = {
  dataDir: string;
  dbPath: string;
  storageDir: string;
  exists: {
    dataDir: boolean;
    dbPath: boolean;
    storageDir: boolean;
  };
  readable: {
    dbPath: boolean;
  };
  counts: {
    collections: number;
    items: number;
  } | null;
  api: {
    available: boolean;
    baseUrl: string | null;
  };
};

type SqliteDb = InstanceType<typeof Database>;

type ZoteroApiClientLike = Pick<
  ZoteroApiClient,
  | "isAvailable"
  | "getBaseUrl"
  | "listCollections"
  | "listItems"
  | "countItemsInCollection"
  | "searchItems"
  | "listRecent"
  | "listTags"
  | "listItemChildren"
  | "searchNotes"
  | "listPdfAttachments"
  | "getAttachmentByKey"
  | "listAnnotations"
  | "searchByDoi"
>;

export type Annotation = {
  itemKey: string;
  parentItemKey: string | null;
  annotationType: string;
  annotationText: string | null;
  annotationComment: string | null;
  annotationColor: string | null;
  annotationPageLabel: string | null;
  tags: string[];
};

export type DoiHit = {
  itemKey: string;
  itemType: string;
  title: string | null;
  doi: string | null;
  date: string | null;
  creators: string[];
};

function defaultZoteroDataDir(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME;
  if (!home) {
    throw new Error("Cannot determine home directory. Set ZOTERO_DATA_DIR.");
  }
  return path.join(home, "Zotero");
}

export function resolveZoteroPaths() {
  const dataDir = process.env.ZOTERO_DATA_DIR || defaultZoteroDataDir();
  const dbPath = process.env.ZOTERO_DB_PATH || path.join(dataDir, "zotero.sqlite");
  const storageDir = process.env.ZOTERO_STORAGE_DIR || path.join(dataDir, "storage");
  return { dataDir, dbPath, storageDir };
}

function openDbReadonly(dbPath: string): SqliteDb {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 10000 });
  db.pragma("busy_timeout = 10000");
  db.pragma("query_only = ON");
  return db;
}

function hasTable(db: SqliteDb, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row?.name);
}

function extractYear(dateValue: string | null): string | null {
  if (!dateValue) return null;
  const match = dateValue.match(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/);
  return match ? match[1] : null;
}

function normalizeText(input: string): string {
  return input.toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenizeQuery(query: string): string[] {
  const tokens = normalizeText(query)
    .split(/[^a-z0-9\u4e00-\u9fff]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return Array.from(new Set(tokens)).slice(0, 12);
}

function expandQueryVariants(query: string): string[] {
  const normalized = query.trim();
  const variants = new Set<string>([normalized]);
  for (const rule of QUERY_EXPANSION_MAP) {
    if (rule.pattern.test(normalized)) {
      for (const e of rule.expansions) variants.add(e);
    }
  }
  return Array.from(variants);
}

function chunkArray<T>(input: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < input.length; i += chunkSize) {
    chunks.push(input.slice(i, i + chunkSize));
  }
  return chunks;
}

function isLikelyPdfAttachment(contentType: string | null, dbPath: string | null): boolean {
  const contentTypeNorm = (contentType || "").toLowerCase();
  const dbPathNorm = (dbPath || "").toLowerCase();
  return (
    contentTypeNorm === "application/pdf" ||
    dbPathNorm.endsWith(".pdf") ||
    dbPathNorm.includes("storage:") && dbPathNorm.endsWith(".pdf")
  );
}

export function resolveAttachmentFsPath(storageDir: string, attachmentKey: string, dbPath: string | null): string | null {
  if (!dbPath) {
    const fallback = path.join(storageDir, attachmentKey);
    if (fs.existsSync(fallback)) {
      const files = fs.readdirSync(fallback);
      const pdf = files.find((f) => f.toLowerCase().endsWith(".pdf"));
      return pdf ? path.join(fallback, pdf) : null;
    }
    return null;
  }

  if (dbPath.startsWith("storage:")) {
    const relativePart = dbPath.slice("storage:".length).replace(/[\\/]/g, path.sep);
    return path.join(storageDir, attachmentKey, relativePart);
  }

  if (path.isAbsolute(dbPath)) {
    return dbPath;
  }

  return path.resolve(dbPath);
}

export class ZoteroRepository {
  private readonly paths: ReturnType<typeof resolveZoteroPaths>;
  private readonly api: ZoteroApiClientLike;

  constructor(options?: { paths?: ReturnType<typeof resolveZoteroPaths>; apiClient?: ZoteroApiClientLike }) {
    this.paths = options?.paths ?? resolveZoteroPaths();
    this.api = options?.apiClient ?? new ZoteroApiClient();
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const { dataDir, dbPath, storageDir } = this.paths;
    const exists = {
      dataDir: fs.existsSync(dataDir),
      dbPath: fs.existsSync(dbPath),
      storageDir: fs.existsSync(storageDir)
    };

    let readableDb = false;
    let counts: HealthCheckResult["counts"] = null;
    if (exists.dbPath) {
      try {
        const db = openDbReadonly(dbPath);
        readableDb = true;
        const collections = db.prepare("SELECT COUNT(*) as c FROM collections").get() as { c: number };
        const items = db.prepare("SELECT COUNT(*) as c FROM items").get() as { c: number };
        counts = { collections: collections.c, items: items.c };
        db.close();
      } catch (error) {
        debugLog("health", "SQLite readability check failed", error);
        readableDb = false;
      }
    }

    const apiBaseUrl = await this.api.getBaseUrl();
    return {
      dataDir,
      dbPath,
      storageDir,
      exists,
      readable: { dbPath: readableDb },
      counts,
      api: {
        available: Boolean(apiBaseUrl),
        baseUrl: apiBaseUrl
      }
    };
  }

  async listCollections(): Promise<CollectionNode[]> {
    if (await this.api.isAvailable()) {
      try {
        return await this.api.listCollections();
      } catch (error) {
        debugLog("fallback", "listCollections API failed; switching to SQLite", error);
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const rows = db
        .prepare(
          `
          SELECT c.key as key, c.collectionName as name, p.key as parentKey
          FROM collections c
          LEFT JOIN collections p ON p.collectionID = c.parentCollectionID
          ORDER BY COALESCE(p.collectionName, ''), c.collectionName
          `
        )
        .all() as CollectionNode[];
      return rows;
    } finally {
      db.close();
    }
  }

  async listItems(collectionKey: string, limit = 50, offset = 0): Promise<ItemSummary[]> {
    if (await this.api.isAvailable()) {
      try {
        const rows = await this.api.listItems(collectionKey, limit, offset);
        return rows.map((r) => ({
          itemKey: r.itemKey,
          itemType: r.itemType,
          title: r.title || "(untitled)",
          date: extractYear(r.date),
          creators: r.creators
        }));
      } catch (error) {
        debugLog("fallback", "listItems API failed; switching to SQLite", { collectionKey, limit, offset, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const creatorDataExists = hasTable(db, "creatorData");
      const collection = db
        .prepare("SELECT collectionID FROM collections WHERE key = ?")
        .get(collectionKey) as { collectionID: number } | undefined;

      if (!collection) {
        throw new Error(`Collection key not found: ${collectionKey}`);
      }

      const rows = db
        .prepare(
          `
          SELECT
            i.itemID as itemID,
            i.key as itemKey,
            it.typeName as itemType,
            MAX(CASE WHEN f.fieldName = 'title' THEN idv.value END) as title,
            MAX(CASE WHEN f.fieldName = 'date' THEN idv.value END) as dateValue
          FROM collectionItems ci
          JOIN items i ON i.itemID = ci.itemID
          JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
          LEFT JOIN itemData id ON id.itemID = i.itemID
          LEFT JOIN fields f ON f.fieldID = id.fieldID
          LEFT JOIN itemDataValues idv ON idv.valueID = id.valueID
          WHERE ci.collectionID = @collectionID
            AND it.typeName NOT IN ('attachment', 'note', 'annotation')
            AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
          GROUP BY i.itemID
          ORDER BY i.dateModified DESC
          LIMIT @limit OFFSET @offset
          `
        )
        .all({ collectionID: collection.collectionID, limit, offset }) as Array<{
        itemID: number;
        itemKey: string;
        itemType: string;
        title: string | null;
        dateValue: string | null;
      }>;

      if (rows.length === 0) {
        return [];
      }

      const idPlaceholders = rows.map(() => "?").join(",");
      const creatorSql = creatorDataExists
        ? `
          SELECT
            ic.itemID as itemID,
            cd.firstName as firstName,
            cd.lastName as lastName
          FROM itemCreators ic
          JOIN creators c ON c.creatorID = ic.creatorID
          JOIN creatorData cd ON cd.creatorDataID = c.creatorDataID
          WHERE ic.itemID IN (${idPlaceholders})
          ORDER BY ic.itemID, ic.orderIndex
          `
        : `
          SELECT
            ic.itemID as itemID,
            c.firstName as firstName,
            c.lastName as lastName
          FROM itemCreators ic
          JOIN creators c ON c.creatorID = ic.creatorID
          WHERE ic.itemID IN (${idPlaceholders})
          ORDER BY ic.itemID, ic.orderIndex
          `;
      const creatorRows = db.prepare(creatorSql).all(...rows.map((r) => r.itemID)) as Array<{
        itemID: number;
        firstName: string | null;
        lastName: string | null;
      }>;

      const creatorsByItem = new Map<number, string[]>();
      for (const cr of creatorRows) {
        const name = [cr.lastName, cr.firstName].filter(Boolean).join(", ").trim();
        if (!name) continue;
        const curr = creatorsByItem.get(cr.itemID) ?? [];
        curr.push(name);
        creatorsByItem.set(cr.itemID, curr);
      }

      return rows.map((r) => ({
        itemKey: r.itemKey,
        itemType: r.itemType,
        title: r.title || "(untitled)",
        date: extractYear(r.dateValue),
        creators: creatorsByItem.get(r.itemID) ?? []
      }));
    } finally {
      db.close();
    }
  }

  async countItemsInCollection(collectionKey: string): Promise<number> {
    if (await this.api.isAvailable()) {
      try {
        return await this.api.countItemsInCollection(collectionKey);
      } catch (error) {
        debugLog("fallback", "countItemsInCollection API failed; switching to SQLite", { collectionKey, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const collection = db
        .prepare("SELECT collectionID FROM collections WHERE key = ?")
        .get(collectionKey) as { collectionID: number } | undefined;
      if (!collection) {
        throw new Error(`Collection key not found: ${collectionKey}`);
      }

      const row = db
        .prepare(
          `
          SELECT COUNT(*) as c
          FROM collectionItems ci
          JOIN items i ON i.itemID = ci.itemID
          JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
          WHERE ci.collectionID = @collectionID
            AND it.typeName NOT IN ('attachment', 'note', 'annotation')
            AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
          `
        )
        .get({ collectionID: collection.collectionID }) as { c: number };

      return row.c;
    } finally {
      db.close();
    }
  }

  async listRecent(limit = 20): Promise<ItemSummary[]> {
    if (await this.api.isAvailable()) {
      try {
        const rows = await this.api.listRecent(limit);
        return rows.map((r) => ({
          itemKey: r.itemKey,
          itemType: r.itemType,
          title: r.title || "(untitled)",
          date: extractYear(r.date),
          creators: r.creators
        }));
      } catch (error) {
        debugLog("fallback", "listRecent API failed; switching to SQLite", { limit, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const creatorDataExists = hasTable(db, "creatorData");
      const rows = db
        .prepare(
          `
          SELECT
            i.itemID as itemID,
            i.key as itemKey,
            it.typeName as itemType,
            MAX(CASE WHEN f.fieldName = 'title' THEN idv.value END) as title,
            MAX(CASE WHEN f.fieldName = 'date' THEN idv.value END) as dateValue
          FROM items i
          JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
          LEFT JOIN itemData id ON id.itemID = i.itemID
          LEFT JOIN fields f ON f.fieldID = id.fieldID
          LEFT JOIN itemDataValues idv ON idv.valueID = id.valueID
          WHERE it.typeName NOT IN ('attachment', 'note', 'annotation')
            AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
          GROUP BY i.itemID
          ORDER BY i.dateModified DESC
          LIMIT @limit
          `
        )
        .all({ limit }) as Array<{
        itemID: number;
        itemKey: string;
        itemType: string;
        title: string | null;
        dateValue: string | null;
      }>;

      if (rows.length === 0) return [];
      const idPlaceholders = rows.map(() => "?").join(",");
      const creatorSql = creatorDataExists
        ? `
          SELECT ic.itemID as itemID, cd.firstName as firstName, cd.lastName as lastName
          FROM itemCreators ic
          JOIN creators c ON c.creatorID = ic.creatorID
          JOIN creatorData cd ON cd.creatorDataID = c.creatorDataID
          WHERE ic.itemID IN (${idPlaceholders})
          ORDER BY ic.itemID, ic.orderIndex
          `
        : `
          SELECT ic.itemID as itemID, c.firstName as firstName, c.lastName as lastName
          FROM itemCreators ic
          JOIN creators c ON c.creatorID = ic.creatorID
          WHERE ic.itemID IN (${idPlaceholders})
          ORDER BY ic.itemID, ic.orderIndex
          `;
      const creatorRows = db.prepare(creatorSql).all(...rows.map((r) => r.itemID)) as Array<{
        itemID: number;
        firstName: string | null;
        lastName: string | null;
      }>;
      const creatorsByItem = new Map<number, string[]>();
      for (const cr of creatorRows) {
        const name = [cr.lastName, cr.firstName].filter(Boolean).join(", ").trim();
        if (!name) continue;
        const curr = creatorsByItem.get(cr.itemID) ?? [];
        curr.push(name);
        creatorsByItem.set(cr.itemID, curr);
      }

      return rows.map((r) => ({
        itemKey: r.itemKey,
        itemType: r.itemType,
        title: r.title || "(untitled)",
        date: extractYear(r.dateValue),
        creators: creatorsByItem.get(r.itemID) ?? []
      }));
    } finally {
      db.close();
    }
  }

  async listTags(limit = 200): Promise<TagInfo[]> {
    if (await this.api.isAvailable()) {
      try {
        const tags = await this.api.listTags(limit);
        return tags.map((t) => ({ tag: t.tag, count: 0 }));
      } catch (error) {
        debugLog("fallback", "listTags API failed; switching to SQLite", { limit, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const rows = db
        .prepare(
          `
          SELECT t.name as tag, COUNT(*) as c
          FROM tags t
          JOIN itemTags it ON it.tagID = t.tagID
          GROUP BY t.tagID
          ORDER BY c DESC, t.name ASC
          LIMIT @limit
          `
        )
        .all({ limit }) as Array<{ tag: string; c: number }>;
      return rows.map((r) => ({ tag: r.tag, count: r.c }));
    } finally {
      db.close();
    }
  }

  async listItemChildren(itemKey: string): Promise<ChildItem[]> {
    if (await this.api.isAvailable()) {
      try {
        return await this.api.listItemChildren(itemKey);
      } catch (error) {
        debugLog("fallback", "listItemChildren API failed; switching to SQLite", { itemKey, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const parent = db.prepare("SELECT itemID FROM items WHERE key = ?").get(itemKey) as { itemID: number } | undefined;
      if (!parent) throw new Error(`Item key not found: ${itemKey}`);

      const rows = db
        .prepare(
          `
          SELECT
            i.key as itemKey,
            it.typeName as itemType,
            p.key as parentItemKey,
            MAX(CASE WHEN f.fieldName = 'title' THEN idv.value END) as title,
            n.note as note,
            ia.contentType as contentType
          FROM items i
          JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
          LEFT JOIN itemNotes n ON n.itemID = i.itemID
          LEFT JOIN itemAttachments ia ON ia.itemID = i.itemID
          LEFT JOIN items p ON p.itemID = COALESCE(n.parentItemID, ia.parentItemID)
          LEFT JOIN itemData id ON id.itemID = i.itemID
          LEFT JOIN fields f ON f.fieldID = id.fieldID
          LEFT JOIN itemDataValues idv ON idv.valueID = id.valueID
          WHERE i.itemID IN (
            SELECT itemID FROM itemNotes WHERE parentItemID = @parentItemID
            UNION
            SELECT itemID FROM itemAttachments WHERE parentItemID = @parentItemID
          )
          GROUP BY i.itemID
          ORDER BY i.dateModified DESC
          `
        )
        .all({ parentItemID: parent.itemID }) as Array<{
        itemKey: string;
        itemType: string;
        parentItemKey: string | null;
        title: string | null;
        note: string | null;
        contentType: string | null;
      }>;

      return rows.map((r) => ({
        itemKey: r.itemKey,
        itemType: r.itemType,
        parentItemKey: r.parentItemKey,
        title: r.title,
        note: r.note,
        contentType: r.contentType
      }));
    } finally {
      db.close();
    }
  }

  async listAnnotations(itemKey: string): Promise<Annotation[]> {
    if (!(await this.api.isAvailable())) {
      throw new Error(
        "Zotero local API not available. listAnnotations requires the local API (annotation fields are not in the SQLite schema this server queries)."
      );
    }
    // itemKey may be either an attachment (direct parent of annotations) or a paper.
    // Try attachment first; on empty result, fall through to listing PDF attachments and collecting their annotations.
    const direct = await this.api.listAnnotations(itemKey);
    if (direct.length > 0) {
      return direct;
    }
    let attachments: Array<{ attachmentKey: string }> = [];
    try {
      attachments = await this.api.listPdfAttachments(itemKey);
    } catch {
      return [];
    }
    if (attachments.length === 0) {
      return [];
    }
    const all: Annotation[] = [];
    for (const att of attachments) {
      try {
        const rows = await this.api.listAnnotations(att.attachmentKey);
        all.push(...rows);
      } catch (error) {
        debugLog("annotations", "failed to list annotations for attachment", { attachmentKey: att.attachmentKey, error });
      }
    }
    return all;
  }

  async searchByDoi(doi: string, limit = 5): Promise<DoiHit[]> {
    if (!(await this.api.isAvailable())) {
      throw new Error(
        "Zotero local API not available. searchByDoi requires the local API to filter the DOI field."
      );
    }
    return this.api.searchByDoi(doi, limit);
  }

  async getNotes(parentItemKey?: string, limit = 100): Promise<ChildItem[]> {
    if (await this.api.isAvailable()) {
      try {
        if (parentItemKey) {
          const children = await this.api.listItemChildren(parentItemKey);
          return children.filter((c) => c.itemType === "note").slice(0, limit);
        }
        const rows = await this.api.searchNotes("", limit);
        return rows;
      } catch (error) {
        debugLog("fallback", "getNotes API failed; switching to SQLite", { parentItemKey, limit, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      let query = `
        SELECT
          i.key as itemKey,
          'note' as itemType,
          p.key as parentItemKey,
          NULL as title,
          n.note as note,
          NULL as contentType
        FROM itemNotes n
        JOIN items i ON i.itemID = n.itemID
        LEFT JOIN items p ON p.itemID = n.parentItemID
      `;
      if (parentItemKey) {
        query += ` WHERE n.parentItemID = (SELECT itemID FROM items WHERE key = @parentItemKey) `;
      }
      query += ` ORDER BY i.dateModified DESC LIMIT @limit `;
      return db.prepare(query).all({ parentItemKey, limit }) as ChildItem[];
    } finally {
      db.close();
    }
  }

  async searchNotes(query: string, limit = 30): Promise<ChildItem[]> {
    if (await this.api.isAvailable()) {
      try {
        return await this.api.searchNotes(query, limit);
      } catch (error) {
        debugLog("fallback", "searchNotes API failed; switching to SQLite", { query, limit, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const rows = db
        .prepare(
          `
          SELECT
            i.key as itemKey,
            'note' as itemType,
            p.key as parentItemKey,
            NULL as title,
            n.note as note,
            NULL as contentType
          FROM itemNotes n
          JOIN items i ON i.itemID = n.itemID
          LEFT JOIN items p ON p.itemID = n.parentItemID
          WHERE lower(COALESCE(n.note, '')) LIKE '%' || lower(@query) || '%'
          ORDER BY i.dateModified DESC
          LIMIT @limit
          `
        )
        .all({ query, limit }) as ChildItem[];
      return rows;
    } finally {
      db.close();
    }
  }

  async searchItemsByTag(
    includeTags: string[],
    excludeTags: string[] = [],
    limit = 30,
    collectionKey?: string
  ): Promise<SearchResultItem[]> {
    const seedQuery = includeTags.join(" ").trim() || "item";
    const filters: SearchFilters = { collectionKey };
    const candidates = await this.searchItemsSmart(seedQuery, Math.max(limit * 4, 80), 0, filters);
    const includeNorm = includeTags.map((t) => normalizeText(t));
    const excludeNorm = excludeTags.map((t) => normalizeText(t));
    const filtered = candidates.filter((item) => {
      const itemTags = item.tags.map((t) => normalizeText(t));
      const hasIncludes =
        includeNorm.length === 0 || includeNorm.every((t) => itemTags.some((it) => it.includes(t) || t.includes(it)));
      const hasExcludes = excludeNorm.some((t) => itemTags.some((it) => it.includes(t) || t.includes(it)));
      return hasIncludes && !hasExcludes;
    });
    return filtered.slice(0, limit);
  }

  async searchItems(query: string, limit = 30, offset = 0, filters?: SearchFilters): Promise<SearchResultItem[]> {
    if (await this.api.isAvailable()) {
      try {
        const fetchLimit = Math.max(120, (offset + limit) * 4);
        const apiRows = await this.api.searchItems(query, fetchLimit, filters?.collectionKey, 0);
        const prepared = apiRows.map((r) => ({
          itemKey: r.itemKey,
          itemType: r.itemType,
          title: r.title || "(untitled)",
          date: extractYear(r.date),
          creators: r.creators,
          abstractNote: r.abstractNote,
          publicationTitle: r.publicationTitle,
          tags: r.tags,
          score: 0,
          matchedTokens: [] as string[]
        }));

        const tokens = tokenizeQuery(query);
        const scored = prepared
          .map((r) => {
            const titleNorm = normalizeText(r.title);
            const abstractNorm = normalizeText(r.abstractNote || "");
            const creatorsNorm = normalizeText(r.creators.join(" "));
            const tagsNorm = normalizeText(r.tags.join(" "));
            const venueNorm = normalizeText(r.publicationTitle || "");

            let score = 0;
            const matchedTokens: string[] = [];
            for (const t of tokens) {
              let tokenScore = 0;
              if (titleNorm.includes(t)) tokenScore += 8;
              if (abstractNorm.includes(t)) tokenScore += 5;
              if (tagsNorm.includes(t)) tokenScore += 4;
              if (venueNorm.includes(t)) tokenScore += 3;
              if (creatorsNorm.includes(t)) tokenScore += 2;
              if (tokenScore > 0) {
                score += tokenScore;
                matchedTokens.push(t);
              }
            }

            if (filters?.yearFrom || filters?.yearTo) {
              const yearNum = r.date ? Number(r.date) : NaN;
              if (!Number.isFinite(yearNum)) {
                score = 0;
              } else {
                if (filters.yearFrom && yearNum < filters.yearFrom) score = 0;
                if (filters.yearTo && yearNum > filters.yearTo) score = 0;
              }
            }

            if (filters?.authorIncludes) {
              const expected = normalizeText(filters.authorIncludes);
              if (!creatorsNorm.includes(expected)) {
                score = 0;
              }
            }

            return { ...r, score, matchedTokens } satisfies SearchResultItem;
          })
          .filter((r) => r.score > 0)
          .sort((a, b) => b.score - a.score || (b.date || "").localeCompare(a.date || ""));

        return scored.slice(offset, offset + limit);
      } catch (error) {
        debugLog("fallback", "searchItems API failed; switching to SQLite", { query, limit, offset, filters, error });
        // Fall back to SQLite mode.
      }
    }

    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) {
      return [];
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const creatorDataExists = hasTable(db, "creatorData");
      let collectionId: number | undefined;
      if (filters?.collectionKey) {
        const collection = db
          .prepare("SELECT collectionID FROM collections WHERE key = ?")
          .get(filters.collectionKey) as { collectionID: number } | undefined;
        if (!collection) {
          throw new Error(`Collection key not found: ${filters.collectionKey}`);
        }
        collectionId = collection.collectionID;
      }

      const pageSize = 500;
      const maxRows = Math.max(2000, (offset + limit) * 12);
      const rows: Array<{
        itemID: number;
        itemKey: string;
        itemType: string;
        title: string | null;
        dateValue: string | null;
        abstractNote: string | null;
        publicationTitle: string | null;
      }> = [];
      let pageOffset = 0;

      while (rows.length < maxRows) {
        const pageRows = db
          .prepare(
            `
            SELECT
              i.itemID as itemID,
              i.key as itemKey,
              it.typeName as itemType,
              MAX(CASE WHEN f.fieldName = 'title' THEN idv.value END) as title,
              MAX(CASE WHEN f.fieldName = 'date' THEN idv.value END) as dateValue,
              MAX(CASE WHEN f.fieldName = 'abstractNote' THEN idv.value END) as abstractNote,
              MAX(CASE WHEN f.fieldName = 'publicationTitle' THEN idv.value END) as publicationTitle
            FROM items i
            JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
            LEFT JOIN itemData id ON id.itemID = i.itemID
            LEFT JOIN fields f ON f.fieldID = id.fieldID
            LEFT JOIN itemDataValues idv ON idv.valueID = id.valueID
            WHERE it.typeName NOT IN ('attachment', 'note', 'annotation')
              AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
              AND (@collectionID IS NULL OR i.itemID IN (
                SELECT ci.itemID FROM collectionItems ci WHERE ci.collectionID = @collectionID
              ))
            GROUP BY i.itemID
            ORDER BY i.dateModified DESC
            LIMIT @pageSize OFFSET @pageOffset
            `
          )
          .all({ collectionID: collectionId ?? null, pageSize, pageOffset }) as Array<{
          itemID: number;
          itemKey: string;
          itemType: string;
          title: string | null;
          dateValue: string | null;
          abstractNote: string | null;
          publicationTitle: string | null;
        }>;

        if (pageRows.length === 0) break;
        rows.push(...pageRows);
        if (pageRows.length < pageSize) break;
        pageOffset += pageSize;
      }

      if (rows.length >= maxRows) {
        debugLog("search", "SQLite candidate cap reached", { query, offset, limit, maxRows });
      }

      if (rows.length === 0) {
        return [];
      }

      const itemIds = rows.map((r) => r.itemID);
      const creatorsByItem = new Map<number, string[]>();
      const tagsByItem = new Map<number, string[]>();
      for (const idChunk of chunkArray(itemIds, 300)) {
        const chunkPlaceholders = idChunk.map(() => "?").join(",");
        const creatorSql = creatorDataExists
          ? `
            SELECT
              ic.itemID as itemID,
              cd.firstName as firstName,
              cd.lastName as lastName
            FROM itemCreators ic
            JOIN creators c ON c.creatorID = ic.creatorID
            JOIN creatorData cd ON cd.creatorDataID = c.creatorDataID
            WHERE ic.itemID IN (${chunkPlaceholders})
            ORDER BY ic.itemID, ic.orderIndex
            `
          : `
            SELECT
              ic.itemID as itemID,
              c.firstName as firstName,
              c.lastName as lastName
            FROM itemCreators ic
            JOIN creators c ON c.creatorID = ic.creatorID
            WHERE ic.itemID IN (${chunkPlaceholders})
            ORDER BY ic.itemID, ic.orderIndex
            `;
        const creatorRows = db.prepare(creatorSql).all(...idChunk) as Array<{
          itemID: number;
          firstName: string | null;
          lastName: string | null;
        }>;

        for (const cr of creatorRows) {
          const name = [cr.lastName, cr.firstName].filter(Boolean).join(", ").trim();
          if (!name) continue;
          const curr = creatorsByItem.get(cr.itemID) ?? [];
          curr.push(name);
          creatorsByItem.set(cr.itemID, curr);
        }

        const tagRows = db
          .prepare(
            `
            SELECT
              it.itemID as itemID,
              t.name as tagName
            FROM itemTags it
            JOIN tags t ON t.tagID = it.tagID
            WHERE it.itemID IN (${chunkPlaceholders})
            ORDER BY it.itemID
            `
          )
          .all(...idChunk) as Array<{
          itemID: number;
          tagName: string | null;
        }>;

        for (const tr of tagRows) {
          if (!tr.tagName) continue;
          const curr = tagsByItem.get(tr.itemID) ?? [];
          curr.push(tr.tagName);
          tagsByItem.set(tr.itemID, curr);
        }
      }

      const scored = rows
        .map((r) => {
          const title = r.title || "(untitled)";
          const abstractNote = r.abstractNote || "";
          const creators = creatorsByItem.get(r.itemID) ?? [];
          const tags = tagsByItem.get(r.itemID) ?? [];
          const publicationTitle = r.publicationTitle || "";
          const year = extractYear(r.dateValue);

          const titleNorm = normalizeText(title);
          const abstractNorm = normalizeText(abstractNote);
          const creatorsNorm = normalizeText(creators.join(" "));
          const tagsNorm = normalizeText(tags.join(" "));
          const venueNorm = normalizeText(publicationTitle);

          let score = 0;
          const matchedTokens: string[] = [];
          for (const t of tokens) {
            let tokenScore = 0;
            if (titleNorm.includes(t)) tokenScore += 8;
            if (abstractNorm.includes(t)) tokenScore += 5;
            if (tagsNorm.includes(t)) tokenScore += 4;
            if (venueNorm.includes(t)) tokenScore += 3;
            if (creatorsNorm.includes(t)) tokenScore += 2;
            if (tokenScore > 0) {
              score += tokenScore;
              matchedTokens.push(t);
            }
          }

          // Light bonus for phrase match.
          const queryNorm = normalizeText(query);
          if (queryNorm.length > 3 && (titleNorm.includes(queryNorm) || abstractNorm.includes(queryNorm))) {
            score += 10;
          }

          if (filters?.yearFrom || filters?.yearTo) {
            const yearNum = year ? Number(year) : NaN;
            if (!Number.isFinite(yearNum)) {
              score = 0;
            } else {
              if (filters.yearFrom && yearNum < filters.yearFrom) score = 0;
              if (filters.yearTo && yearNum > filters.yearTo) score = 0;
            }
          }

          if (filters?.authorIncludes) {
            const expected = normalizeText(filters.authorIncludes);
            if (!creatorsNorm.includes(expected)) {
              score = 0;
            }
          }

          return {
            itemKey: r.itemKey,
            itemType: r.itemType,
            title,
            date: year,
            creators,
            abstractNote: r.abstractNote,
            publicationTitle: r.publicationTitle,
            tags,
            score,
            matchedTokens
          } satisfies SearchResultItem;
        })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score || (b.date || "").localeCompare(a.date || ""));

      return scored.slice(offset, offset + limit);
    } finally {
      db.close();
    }
  }

  async searchItemsSmart(query: string, limit = 30, offset = 0, filters?: SearchFilters): Promise<SearchResultItem[]> {
    const variants = expandQueryVariants(query);
    const aggregate = new Map<string, SearchResultItem>();
    const fetchPerVariant = Math.max((offset + limit) * 3, 40);
    const variantResults = await Promise.all(
      variants.map(async (variant, index) => ({
        index,
        items: await this.searchItems(variant, fetchPerVariant, 0, filters)
      }))
    );

    for (const { index, items } of variantResults) {
      const variantBoost = index === 0 ? 4 : 0;
      for (const item of items) {
        const existing = aggregate.get(item.itemKey);
        const adjustedScore = item.score + variantBoost;
        if (!existing || adjustedScore > existing.score) {
          aggregate.set(item.itemKey, {
            ...item,
            score: adjustedScore,
            matchedTokens: Array.from(new Set([...(existing?.matchedTokens ?? []), ...item.matchedTokens]))
          });
        }
      }
    }

    return Array.from(aggregate.values())
      .sort((a, b) => b.score - a.score || (b.date || "").localeCompare(a.date || ""))
      .slice(offset, offset + limit);
  }

  async listPdfAttachments(parentItemKey: string): Promise<PdfAttachment[]> {
    if (await this.api.isAvailable()) {
      try {
        const apiRows = await this.api.listPdfAttachments(parentItemKey);
        return apiRows.map((r) => {
          const isPdf = isLikelyPdfAttachment(r.contentType, r.path);
          const resolvedPath = resolveAttachmentFsPath(this.paths.storageDir, r.attachmentKey, r.path);
          const fileExists = resolvedPath ? fs.existsSync(resolvedPath) : false;
          const sizeBytes = fileExists ? fs.statSync(resolvedPath!).size : null;
          return {
            attachmentKey: r.attachmentKey,
            parentItemKey: r.parentItemKey,
            contentType: r.contentType,
            dbPath: r.path,
            isPdf,
            resolvedPath,
            fileExists,
            sizeBytes
          };
        });
      } catch (error) {
        debugLog("fallback", "listPdfAttachments API failed; switching to SQLite", { parentItemKey, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const parent = db
        .prepare("SELECT itemID FROM items WHERE key = ?")
        .get(parentItemKey) as { itemID: number } | undefined;
      if (!parent) {
        throw new Error(`Item key not found: ${parentItemKey}`);
      }

      const rows = db
        .prepare(
          `
          SELECT
            i.key as attachmentKey,
            p.key as parentItemKey,
            ia.contentType as contentType,
            ia.path as dbPath
          FROM itemAttachments ia
          JOIN items i ON i.itemID = ia.itemID
          JOIN items p ON p.itemID = ia.parentItemID
          WHERE ia.parentItemID = @parentItemID
            AND (
              lower(COALESCE(ia.contentType, '')) = 'application/pdf'
              OR lower(COALESCE(ia.path, '')) LIKE '%.pdf'
              OR lower(COALESCE(ia.path, '')) LIKE 'storage:%.pdf'
            )
          ORDER BY i.dateModified DESC
          `
        )
        .all({ parentItemID: parent.itemID }) as Array<{
        attachmentKey: string;
        parentItemKey: string;
        contentType: string | null;
        dbPath: string | null;
      }>;

      return rows.map((r) => {
        const isPdf = isLikelyPdfAttachment(r.contentType, r.dbPath);
        const resolvedPath = resolveAttachmentFsPath(this.paths.storageDir, r.attachmentKey, r.dbPath);
        const fileExists = resolvedPath ? fs.existsSync(resolvedPath) : false;
        const sizeBytes = fileExists ? fs.statSync(resolvedPath!).size : null;
        return {
          attachmentKey: r.attachmentKey,
          parentItemKey: r.parentItemKey,
          contentType: r.contentType,
          dbPath: r.dbPath,
          isPdf,
          resolvedPath,
          fileExists,
          sizeBytes
        };
      });
    } finally {
      db.close();
    }
  }

  async getPdfAttachmentByKey(attachmentKey: string): Promise<PdfAttachment> {
    if (await this.api.isAvailable()) {
      try {
        const row = await this.api.getAttachmentByKey(attachmentKey);
        const isPdf = isLikelyPdfAttachment(row.contentType, row.path);
        const resolvedPath = resolveAttachmentFsPath(this.paths.storageDir, row.attachmentKey, row.path);
        const fileExists = resolvedPath ? fs.existsSync(resolvedPath) : false;
        const sizeBytes = fileExists ? fs.statSync(resolvedPath!).size : null;
        return {
          attachmentKey: row.attachmentKey,
          parentItemKey: row.parentItemKey,
          contentType: row.contentType,
          dbPath: row.path,
          isPdf,
          resolvedPath,
          fileExists,
          sizeBytes
        };
      } catch (error) {
        debugLog("fallback", "getPdfAttachmentByKey API failed; switching to SQLite", { attachmentKey, error });
        // Fall back to SQLite mode.
      }
    }

    const db = openDbReadonly(this.paths.dbPath);
    try {
      const row = db
        .prepare(
          `
          SELECT
            i.key as attachmentKey,
            p.key as parentItemKey,
            ia.contentType as contentType,
            ia.path as dbPath
          FROM itemAttachments ia
          JOIN items i ON i.itemID = ia.itemID
          LEFT JOIN items p ON p.itemID = ia.parentItemID
          WHERE i.key = @attachmentKey
          LIMIT 1
          `
        )
        .get({ attachmentKey }) as
        | {
            attachmentKey: string;
            parentItemKey: string | null;
            contentType: string | null;
            dbPath: string | null;
          }
        | undefined;

      if (!row) {
        throw new Error(`Attachment key not found: ${attachmentKey}`);
      }
      const isPdf = isLikelyPdfAttachment(row.contentType, row.dbPath);
      if (!isPdf) {
        throw new Error(`Attachment ${attachmentKey} is not a PDF (contentType=${row.contentType ?? "null"}).`);
      }

      const resolvedPath = resolveAttachmentFsPath(this.paths.storageDir, row.attachmentKey, row.dbPath);
      const fileExists = resolvedPath ? fs.existsSync(resolvedPath) : false;
      const sizeBytes = fileExists ? fs.statSync(resolvedPath!).size : null;
      return {
        attachmentKey: row.attachmentKey,
        parentItemKey: row.parentItemKey ?? "",
        contentType: row.contentType,
        dbPath: row.dbPath,
        isPdf,
        resolvedPath,
        fileExists,
        sizeBytes
      };
    } finally {
      db.close();
    }
  }

  async getPrimaryPdfAttachment(parentItemKey: string): Promise<PdfAttachment | null> {
    const attachments = await this.listPdfAttachments(parentItemKey);
    if (attachments.length === 0) {
      return null;
    }
    const existing = attachments.find((a) => a.fileExists);
    return existing ?? attachments[0];
  }
}
