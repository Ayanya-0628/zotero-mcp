type ApiCollection = {
  key: string;
  data?: {
    name?: string;
    parentCollection?: string;
  };
};

import { debugLog } from "./logger.js";

type ApiItem = {
  key: string;
  data?: {
    itemType?: string;
    title?: string;
    note?: string;
    date?: string;
    abstractNote?: string;
    publicationTitle?: string;
    creators?: Array<{
      firstName?: string;
      lastName?: string;
      name?: string;
    }>;
    tags?: Array<{ tag?: string }>;
    parentItem?: string;
    contentType?: string;
    path?: string;
    DOI?: string;
    extra?: string;
    annotationType?: string;
    annotationText?: string;
    annotationComment?: string;
    annotationColor?: string;
    annotationPageLabel?: string;
    annotationSortIndex?: string;
  };
};

export type ApiAnnotationResult = {
  itemKey: string;
  parentItemKey: string | null;
  annotationType: string;
  annotationText: string | null;
  annotationComment: string | null;
  annotationColor: string | null;
  annotationPageLabel: string | null;
  tags: string[];
};

export type ApiSearchByDoiResult = {
  itemKey: string;
  itemType: string;
  title: string | null;
  doi: string | null;
  date: string | null;
  creators: string[];
};

const DEFAULT_CANDIDATES = [
  "http://127.0.0.1:23119/api",
  "http://localhost:23119/api",
  "http://127.0.0.1:23119",
  "http://localhost:23119"
];
const REQUEST_TIMEOUT_MS = 8000;
const DETECTION_RETRY_MS = 30000;

function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/api")) {
    return trimmed;
  }
  return `${trimmed}/api`;
}

function getHeaders() {
  return {
    Origin: "https://www.zotero.org",
    "Zotero-Allowed-Request": "true",
    "Zotero-API-Version": "3",
    "User-Agent": "zotero-local-mcp"
  };
}

async function fetchWithTimeout(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers: getHeaders(), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T>(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const response = await fetchWithTimeout(url, timeoutMs);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return (await response.json()) as T;
}

async function fetchResponse(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const response = await fetchWithTimeout(url, timeoutMs);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return response;
}

function toCreatorName(c: { firstName?: string; lastName?: string; name?: string }): string {
  if (c.name) return c.name;
  const parts = [c.lastName, c.firstName].filter(Boolean);
  return parts.join(", ").trim();
}

export type ApiCollectionResult = {
  key: string;
  name: string;
  parentKey: string | null;
};

export type ApiItemResult = {
  itemKey: string;
  itemType: string;
  title: string;
  date: string | null;
  abstractNote: string | null;
  publicationTitle: string | null;
  creators: string[];
  tags: string[];
};

export type ApiAttachmentResult = {
  attachmentKey: string;
  parentItemKey: string;
  contentType: string | null;
  path: string | null;
};

export type ApiTagResult = {
  tag: string;
  type: number;
};

export type ApiChildItemResult = {
  itemKey: string;
  itemType: string;
  parentItemKey: string | null;
  title: string | null;
  note: string | null;
  contentType: string | null;
};

export class ZoteroApiClient {
  private detectedBaseUrl: string | null = null;
  private lastDetectAt = 0;

  async getBaseUrl(): Promise<string | null> {
    if (this.detectedBaseUrl !== null) {
      return this.detectedBaseUrl;
    }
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
        const response = await fetchWithTimeout(`${base}/`, 1500);
        if (response.ok) {
          this.detectedBaseUrl = base;
          return base;
        }
      } catch (error) {
        debugLog("api-detect", "candidate probe failed", { candidate: base, error });
        // Try next candidate.
      }
    }

    return null;
  }

  async isAvailable(): Promise<boolean> {
    const base = await this.getBaseUrl();
    return base !== null;
  }

  async listCollections(): Promise<ApiCollectionResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }

    const result: ApiCollectionResult[] = [];
    const seen = new Set<string>();

    const topRows = await fetchJson<ApiCollection[]>(`${base}/users/0/collections/top?limit=1000`);
    const queue: Array<{ key: string; parentKey: string | null; name: string }> = topRows.map((r) => ({
      key: r.key,
      parentKey: null,
      name: r.data?.name || "(unnamed collection)"
    }));

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seen.has(current.key)) continue;
      seen.add(current.key);
      result.push({
        key: current.key,
        name: current.name,
        parentKey: current.parentKey
      });

      const childRows = await fetchJson<ApiCollection[]>(
        `${base}/users/0/collections/${encodeURIComponent(current.key)}/collections?limit=1000`
      );
      for (const child of childRows) {
        queue.push({
          key: child.key,
          parentKey: current.key,
          name: child.data?.name || "(unnamed collection)"
        });
      }
    }

    return result;
  }

  async listItems(collectionKey: string, limit: number, offset: number): Promise<ApiItemResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const url =
      `${base}/users/0/collections/${encodeURIComponent(collectionKey)}/items/top` +
      `?limit=${encodeURIComponent(String(limit))}&start=${encodeURIComponent(String(offset))}`;
    const rows = await fetchJson<ApiItem[]>(url);
    return rows.map((r) => ({
      itemKey: r.key,
      itemType: r.data?.itemType || "unknown",
      title: r.data?.title || "(untitled)",
      date: r.data?.date || null,
      abstractNote: r.data?.abstractNote || null,
      publicationTitle: r.data?.publicationTitle || null,
      creators: (r.data?.creators || []).map(toCreatorName).filter(Boolean),
      tags: (r.data?.tags || []).map((t) => t.tag || "").filter(Boolean)
    }));
  }

  async countItemsInCollection(collectionKey: string): Promise<number> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const url =
      `${base}/users/0/collections/${encodeURIComponent(collectionKey)}/items/top` +
      `?limit=1&start=0`;
    const response = await fetchResponse(url);
    const header = response.headers.get("Total-Results");
    if (header && /^\d+$/.test(header)) {
      return Number(header);
    }
    const rows = (await response.json()) as ApiItem[];
    return rows.length;
  }

  async searchItems(query: string, limit: number, collectionKey?: string, offset = 0): Promise<ApiItemResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const results: ApiItemResult[] = [];
    const pageSize = Math.min(100, Math.max(20, limit));
    const endpoint = collectionKey
      ? `${base}/users/0/collections/${encodeURIComponent(collectionKey)}/items/top`
      : `${base}/users/0/items/top`;
    let start = Math.max(0, offset);
    let pageCount = 0;
    const maxPages = 200;
    while (results.length < limit && pageCount < maxPages) {
      const url =
        `${endpoint}?` + `q=${encodeURIComponent(query)}&qmode=everything&limit=${pageSize}&start=${start}`;
      const page = await fetchJson<ApiItem[]>(url);
      if (page.length === 0) break;
      pageCount += 1;
      results.push(
        ...page.map((r) => ({
          itemKey: r.key,
          itemType: r.data?.itemType || "unknown",
          title: r.data?.title || "(untitled)",
          date: r.data?.date || null,
          abstractNote: r.data?.abstractNote || null,
          publicationTitle: r.data?.publicationTitle || null,
          creators: (r.data?.creators || []).map(toCreatorName).filter(Boolean),
          tags: (r.data?.tags || []).map((t) => t.tag || "").filter(Boolean)
        }))
      );
      if (page.length < pageSize) break;
      start += pageSize;
    }
    if (pageCount >= maxPages) {
      debugLog("api", "searchItems pagination reached max pages", { query, limit, offset, collectionKey, maxPages });
    }
    return results.slice(0, limit);
  }

  async listRecent(limit: number): Promise<ApiItemResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const rows = await fetchJson<ApiItem[]>(
      `${base}/users/0/items/top?sort=dateModified&direction=desc&limit=${encodeURIComponent(String(limit))}`
    );
    return rows.map((r) => ({
      itemKey: r.key,
      itemType: r.data?.itemType || "unknown",
      title: r.data?.title || "(untitled)",
      date: r.data?.date || null,
      abstractNote: r.data?.abstractNote || null,
      publicationTitle: r.data?.publicationTitle || null,
      creators: (r.data?.creators || []).map(toCreatorName).filter(Boolean),
      tags: (r.data?.tags || []).map((t) => t.tag || "").filter(Boolean)
    }));
  }

  async listTags(limit: number): Promise<ApiTagResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    return await fetchJson<ApiTagResult[]>(`${base}/users/0/tags?limit=${encodeURIComponent(String(limit))}`);
  }

  async listItemChildren(itemKey: string): Promise<ApiChildItemResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const rows = await fetchJson<ApiItem[]>(
      `${base}/users/0/items/${encodeURIComponent(itemKey)}/children?limit=200`
    );
    return rows.map((r) => ({
      itemKey: r.key,
      itemType: r.data?.itemType || "unknown",
      parentItemKey: r.data?.parentItem || null,
      title: r.data?.title || null,
      note: r.data?.note || null,
      contentType: r.data?.contentType || null
    }));
  }

  async searchNotes(query: string, limit: number): Promise<ApiChildItemResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const rows = await fetchJson<ApiItem[]>(
      `${base}/users/0/items?itemType=note&q=${encodeURIComponent(query)}&qmode=everything&limit=${encodeURIComponent(String(limit))}`
    );
    return rows.map((r) => ({
      itemKey: r.key,
      itemType: r.data?.itemType || "note",
      parentItemKey: r.data?.parentItem || null,
      title: r.data?.title || null,
      note: r.data?.note || null,
      contentType: r.data?.contentType || null
    }));
  }

  async listPdfAttachments(parentItemKey: string): Promise<ApiAttachmentResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const rows = await fetchJson<ApiItem[]>(`${base}/users/0/items/${encodeURIComponent(parentItemKey)}/children?limit=100`);
    return rows
      .filter((r) => {
        const contentType = (r.data?.contentType || "").toLowerCase();
        const path = (r.data?.path || "").toLowerCase();
        return contentType === "application/pdf" || path.endsWith(".pdf") || (path.startsWith("storage:") && path.endsWith(".pdf"));
      })
      .map((r) => ({
        attachmentKey: r.key,
        parentItemKey: r.data?.parentItem || parentItemKey,
        contentType: r.data?.contentType || null,
        path: r.data?.path || null
      }));
  }

  async listAnnotations(parentKey: string): Promise<ApiAnnotationResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    // /items/<key>/children does NOT return annotations (only notes + attachments).
    // Use the items endpoint with itemType=annotation filter + parentItem filter.
    const rows = await fetchJson<ApiItem[]>(
      `${base}/users/0/items?itemType=annotation&parentItem=${encodeURIComponent(parentKey)}&limit=500&format=json`
    );
    return rows
      .map((r) => ({
        itemKey: r.key,
        parentItemKey: r.data?.parentItem || null,
        annotationType: r.data?.annotationType || "unknown",
        annotationText: r.data?.annotationText || null,
        annotationComment: r.data?.annotationComment || null,
        annotationColor: r.data?.annotationColor || null,
        annotationPageLabel: r.data?.annotationPageLabel || null,
        tags: (r.data?.tags || []).map((t) => t.tag || "").filter(Boolean)
      }));
  }

  async searchByDoi(doi: string, limit = 5): Promise<ApiSearchByDoiResult[]> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const cleanDoi = doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase();
    const rows = await fetchJson<ApiItem[]>(
      `${base}/users/0/items?q=${encodeURIComponent(cleanDoi)}&qmode=everything&limit=${encodeURIComponent(
        String(limit * 4)
      )}`
    );
    const matches = rows.filter((r) => {
      if (r.data?.itemType === "attachment" || r.data?.itemType === "note" || r.data?.itemType === "annotation") {
        return false;
      }
      const fieldDoi = (r.data?.DOI || "").toLowerCase();
      if (fieldDoi === cleanDoi) return true;
      const extra = (r.data?.extra || "").toLowerCase();
      if (extra.includes(`doi: ${cleanDoi}`) || extra.includes(`doi:${cleanDoi}`)) return true;
      return false;
    });
    return matches.slice(0, limit).map((r) => ({
      itemKey: r.key,
      itemType: r.data?.itemType || "unknown",
      title: r.data?.title || null,
      doi: r.data?.DOI || null,
      date: r.data?.date || null,
      creators: (r.data?.creators || [])
        .map((c) => `${c.firstName || ""} ${c.lastName || c.name || ""}`.trim())
        .filter(Boolean)
    }));
  }

  async getAttachmentByKey(attachmentKey: string): Promise<ApiAttachmentResult> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero local API not available.");
    }
    const row = await fetchJson<ApiItem>(`${base}/users/0/items/${encodeURIComponent(attachmentKey)}`);
    const contentType = (row.data?.contentType || "").toLowerCase();
    const path = (row.data?.path || "").toLowerCase();
    const isPdf = contentType === "application/pdf" || path.endsWith(".pdf") || (path.startsWith("storage:") && path.endsWith(".pdf"));
    if (!isPdf) {
      throw new Error(`Attachment ${attachmentKey} is not a PDF.`);
    }
    return {
      attachmentKey: row.key,
      parentItemKey: row.data?.parentItem || "",
      contentType: row.data?.contentType || null,
      path: row.data?.path || null
    };
  }
}
