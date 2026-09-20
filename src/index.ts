#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { readPdfPages, extractDoiFromPdf } from "./pdf.js";
import { resolveZoteroPaths, ZoteroRepository, type SearchResultItem } from "./zotero.js";
import { ZoteroConnectorClient } from "./zoteroConnector.js";
import { ZoteroWriteClient, manualInputToDraft } from "./zoteroWrite.js";
import { parseNaturalLanguageIntent, normalizeForMatch, tokenizeClaim } from "./queryUtils.js";
import { debugLog } from "./logger.js";
import packageJson from "../package.json" with { type: "json" };

const server = new McpServer({
  name: "zotero-local-mcp",
  version: packageJson.version
});

const repo = new ZoteroRepository();
const connector = new ZoteroConnectorClient();
const writer = new ZoteroWriteClient();
type CitationStyle = "apa" | "gbt";

function asJsonContent(data: unknown) {
  return [{ type: "text" as const, text: JSON.stringify(data, null, 2) }];
}

function withActionableError(error: unknown, action: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const { dataDir, dbPath, storageDir } = resolveZoteroPaths();
  return new Error(
    `${action} failed: ${message}\n` +
      `ZOTERO_DATA_DIR=${dataDir}\n` +
      `ZOTERO_DB_PATH=${dbPath}\n` +
      `ZOTERO_STORAGE_DIR=${storageDir}\n` +
      "Check these paths and verify your Zotero database/files are readable."
  );
}


function extractEvidenceSnippets(text: string, tokens: string[], maxSnippets: number, maxSnippetChars: number): string[] {
  if (!text.trim()) return [];
  const pieces = text
    .split(/(?<=[.!?;\u3002\uff01\uff1f\uff1b])\s+|\n+/g)
    .map((s) => s.trim())
    .filter(Boolean);

  const scored = pieces
    .map((s) => {
      const norm = normalizeForMatch(s);
      let score = 0;
      for (const t of tokens) {
        if (norm.includes(t)) score += 1;
      }
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.s.length - a.s.length);

  return scored.slice(0, maxSnippets).map((x) => x.s.slice(0, maxSnippetChars));
}

function dedupeSnippets(snippets: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const snippet of snippets) {
    const key = normalizeForMatch(snippet).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(snippet);
  }
  return output;
}

async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  const safeConcurrency = Math.max(1, Math.min(concurrency, items.length || 1));
  let current = 0;
  async function runWorker() {
    while (current < items.length) {
      const index = current;
      current += 1;
      await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: safeConcurrency }, () => runWorker()));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatApaAuthor(name: string): string {
  const parts = name.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length === 0) return name;
  if (parts.length === 1) return parts[0];
  const last = parts[0];
  const given = parts.slice(1).join(" ");
  const initials = given
    .split(/\s+/)
    .filter(Boolean)
    .map((x) => `${x[0]?.toUpperCase() ?? ""}.`)
    .join(" ");
  return `${last}, ${initials}`.trim();
}

function formatCitation(item: SearchResultItem, style: CitationStyle): string {
  const year = item.date ?? "n.d.";
  const title = item.title || "(untitled)";
  const venue = item.publicationTitle || "";
  const authorText = item.creators.length > 0 ? item.creators : ["Unknown"];

  if (style === "gbt") {
    const gbtAuthors = authorText.slice(0, 3).join(", ");
    const suffix = authorText.length > 3 ? ", et al." : "";
    const venuePart = venue ? `${venue}, ` : "";
    return `${gbtAuthors}${suffix}. ${title}[J]. ${venuePart}${year}.`;
  }

  const apaAuthors = authorText.map(formatApaAuthor).join(", ");
  const venuePart = venue ? ` ${venue}.` : "";
  return `${apaAuthors} (${year}). ${title}.${venuePart}`;
}

server.registerTool(
  "search_items",
  {
    description: "Search literature across local Zotero library by keywords/claim text.",
    inputSchema: {
      query: z.string().min(2).describe("Search query or a short claim."),
      limit: z.number().int().min(1).max(100).default(30),
      offset: z.number().int().min(0).default(0),
      yearFrom: z.number().int().min(1500).max(2100).optional(),
      yearTo: z.number().int().min(1500).max(2100).optional(),
      authorIncludes: z.string().min(1).optional(),
      collectionKey: z.string().min(1).optional()
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ query, limit, offset, yearFrom, yearTo, authorIncludes, collectionKey }) => {
    try {
      if (yearFrom && yearTo && yearFrom > yearTo) {
        throw new Error(`yearFrom (${yearFrom}) must be <= yearTo (${yearTo}).`);
      }
      const filters = { yearFrom, yearTo, authorIncludes, collectionKey };
      const result = await repo.searchItemsSmart(query, limit, offset, filters);
      return {
        content: asJsonContent(result),
        structuredContent: { query, limit, offset, filters, items: result }
      };
    } catch (error) {
      throw withActionableError(error, "search_items");
    }
  }
);

server.registerTool(
  "find_claim_evidence",
  {
    description:
      "Given a claim, return top relevant Zotero papers and optional PDF page evidence snippets.",
    inputSchema: {
      claim: z.string().min(5).describe("Claim/argument to support or investigate."),
      topK: z.number().int().min(1).max(30).default(10),
      candidatePool: z.number().int().min(5).max(120).default(40),
      includePdfEvidence: z.boolean().default(true),
      pagesPerPdf: z.number().int().min(1).max(8).default(3),
      maxCharsPerPage: z.number().int().min(1000).max(20000).default(5000),
      yearFrom: z.number().int().min(1500).max(2100).optional(),
      yearTo: z.number().int().min(1500).max(2100).optional(),
      authorIncludes: z.string().min(1).optional(),
      collectionKey: z.string().min(1).optional(),
      citationStyle: z.enum(["apa", "gbt"]).default("apa"),
      maxPdfCandidates: z.number().int().min(1).max(50).default(12),
      pdfConcurrency: z.number().int().min(1).max(8).default(3),
      perPdfTimeoutMs: z.number().int().min(1000).max(120000).default(15000)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({
    claim,
    topK,
    candidatePool,
    includePdfEvidence,
    pagesPerPdf,
    maxCharsPerPage,
    yearFrom,
    yearTo,
    authorIncludes,
    collectionKey,
    citationStyle,
    maxPdfCandidates,
    pdfConcurrency,
    perPdfTimeoutMs
  }) => {
    try {
      if (yearFrom && yearTo && yearFrom > yearTo) {
        throw new Error(`yearFrom (${yearFrom}) must be <= yearTo (${yearTo}).`);
      }

      const tokens = tokenizeClaim(claim);
      const filters = { yearFrom, yearTo, authorIncludes, collectionKey };
      const candidates = await repo.searchItemsSmart(claim, candidatePool, 0, filters);
      const enriched: Array<{
        itemKey: string;
        title: string;
        itemType: string;
        date: string | null;
        creators: string[];
        publicationTitle: string | null;
        citation: string;
        tags: string[];
        retrievalScore: number;
        matchedTokens: string[];
        evidence: Array<{
          attachmentKey: string;
          page: number;
          snippets: string[];
        }>;
        evidenceScore: number;
        totalScore: number;
        evidenceError?: string;
        citationIsSimplified: boolean;
      }> = [];

      for (const c of candidates) {
        const base = {
          itemKey: c.itemKey,
          title: c.title,
          itemType: c.itemType,
          date: c.date,
          creators: c.creators,
          publicationTitle: c.publicationTitle,
          citation: formatCitation(c, citationStyle as CitationStyle),
          tags: c.tags,
          retrievalScore: c.score,
          matchedTokens: c.matchedTokens,
          evidence: [] as Array<{ attachmentKey: string; page: number; snippets: string[] }>,
          evidenceScore: 0,
          totalScore: c.score,
          citationIsSimplified: true
        };
        enriched.push(base);
      }

      if (includePdfEvidence) {
        const targetCount = Math.min(maxPdfCandidates, enriched.length);
        const evidenceTargets = enriched.slice(0, targetCount);
        await mapWithConcurrency(evidenceTargets, pdfConcurrency, async (base) => {
          try {
            const attachment = await repo.getPrimaryPdfAttachment(base.itemKey);
            if (!attachment?.resolvedPath || !attachment.fileExists) {
              base.totalScore = base.retrievalScore;
              return;
            }

            const pdf = await withTimeout(
              readPdfPages(attachment.resolvedPath, 1, pagesPerPdf, maxCharsPerPage),
              perPdfTimeoutMs,
              `PDF parse for attachment ${attachment.attachmentKey}`
            );
            const perPaperSeen = new Set<string>();
            for (const page of pdf.pages) {
              const snippets = dedupeSnippets(extractEvidenceSnippets(page.text, tokens, 2, 360)).filter((s) => {
                const key = normalizeForMatch(s);
                if (perPaperSeen.has(key)) return false;
                perPaperSeen.add(key);
                return true;
              });
              if (snippets.length > 0) {
                base.evidence.push({
                  attachmentKey: attachment.attachmentKey,
                  page: page.page,
                  snippets
                });
                base.evidenceScore += snippets.length * 3;
              }
            }
            base.totalScore = base.retrievalScore + base.evidenceScore;
          } catch (error) {
            base.evidenceError = error instanceof Error ? error.message : String(error);
            base.totalScore = base.retrievalScore;
          }
        });
      }

      const ranked = enriched
        .sort((a, b) => b.totalScore - a.totalScore || (b.date || "").localeCompare(a.date || ""))
        .slice(0, topK);

      const result = {
        claim,
        topK,
        filters,
        citationStyle,
        citationIsSimplified: true,
        evidenceConfig: {
          includePdfEvidence,
          maxPdfCandidates,
          pdfConcurrency,
          perPdfTimeoutMs,
          pagesPerPdf,
          maxCharsPerPage
        },
        returned: ranked.length,
        results: ranked
      };

      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "find_claim_evidence");
    }
  }
);

server.registerTool(
  "ask_zotero_nl",
  {
    description: "Natural-language Zotero query. Example: 找2024年发表的有关冠层光氮分布的文献。",
    inputSchema: {
      question: z.string().min(3).describe("Natural language request."),
      topK: z.number().int().min(1).max(20).default(8),
      includePdfEvidence: z.boolean().default(true),
      citationStyle: z.enum(["apa", "gbt"]).default("gbt")
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ question, topK, includePdfEvidence, citationStyle }) => {
    try {
      const parsed = parseNaturalLanguageIntent(question);
      const filters = {
        yearFrom: parsed.yearFrom,
        yearTo: parsed.yearTo
      };

      const candidates = await repo.searchItemsSmart(parsed.query, Math.max(topK * 4, 20), 0, filters);
      const resultRows = candidates.slice(0, topK).map((c) => ({
        itemKey: c.itemKey,
        title: c.title,
        date: c.date,
        creators: c.creators,
        publicationTitle: c.publicationTitle,
        citation: formatCitation(c, citationStyle as CitationStyle),
        citationIsSimplified: true,
        score: c.score
      }));

      if (includePdfEvidence && resultRows.length > 0) {
        await mapWithConcurrency(resultRows.slice(0, Math.min(5, resultRows.length)), 2, async (r) => {
          try {
            const attachment = await repo.getPrimaryPdfAttachment(r.itemKey);
            if (!attachment?.resolvedPath || !attachment.fileExists) return;
            const pdf = await withTimeout(readPdfPages(attachment.resolvedPath, 1, 1, 3000), 8000, "ask_zotero_nl");
            const tokens = tokenizeClaim(parsed.query);
            const snippets = dedupeSnippets(extractEvidenceSnippets(pdf.pages[0]?.text || "", tokens, 2, 280));
            Object.assign(r, {
              evidence: snippets,
              evidenceAttachmentKey: attachment.attachmentKey
            });
          } catch (error) {
            Object.assign(r, { evidenceError: error instanceof Error ? error.message : String(error) });
          }
        });
      }

      const output = {
        question,
        parsedIntent: parsed,
        filters,
        returned: resultRows.length,
        results: resultRows
      };
      return { content: asJsonContent(output), structuredContent: output };
    } catch (error) {
      throw withActionableError(error, "ask_zotero_nl");
    }
  }
);

server.registerTool(
  "search_by_tag",
  {
    description: "Search Zotero items by include/exclude tags with optional collection filter.",
    inputSchema: {
      includeTags: z.array(z.string().min(1)).default([]),
      excludeTags: z.array(z.string().min(1)).default([]),
      limit: z.number().int().min(1).max(100).default(30),
      collectionKey: z.string().min(1).optional()
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ includeTags, excludeTags, limit, collectionKey }) => {
    try {
      const items = await repo.searchItemsByTag(includeTags, excludeTags, limit, collectionKey);
      const result = { includeTags, excludeTags, limit, collectionKey, returned: items.length, items };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "search_by_tag");
    }
  }
);

server.registerTool(
  "get_recent",
  {
    description: "Get recently modified top-level Zotero items.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(20)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ limit }) => {
    try {
      const items = await repo.listRecent(limit);
      const result = { limit, returned: items.length, items };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "get_recent");
    }
  }
);

server.registerTool(
  "get_tags",
  {
    description: "List Zotero tags and counts when available.",
    inputSchema: {
      limit: z.number().int().min(1).max(1000).default(200)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ limit }) => {
    try {
      const tags = await repo.listTags(limit);
      const result = { limit, returned: tags.length, tags };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "get_tags");
    }
  }
);

server.registerTool(
  "get_item_children",
  {
    description: "Get child items for a parent item key. Use filterType to narrow results: 'all' (default) returns notes+attachments+annotations, 'pdf' returns only PDF attachments, 'note' returns only notes.",
    inputSchema: {
      itemKey: z.string().min(1).describe("Parent bibliographic item key."),
      filterType: z.enum(["all", "pdf", "note"]).default("all").describe("Filter children by type: 'all', 'pdf', or 'note'.")
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, filterType }) => {
    try {
      if (filterType === "pdf") {
        const attachments = await repo.listPdfAttachments(itemKey);
        const result = { itemKey, filterType, returned: attachments.length, attachments };
        return { content: asJsonContent(result), structuredContent: result };
      }
      const children = await repo.listItemChildren(itemKey);
      const filtered = filterType === "note"
        ? children.filter((c) => c.itemType === "note")
        : children;
      const result = { itemKey, filterType, returned: filtered.length, children: filtered };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "get_item_children");
    }
  }
);

server.registerTool(
  "notes",
  {
    description: "Query Zotero notes. Without query: list notes (optionally under a parent item). With query: search note content by keywords. Both query and parentItemKey can be combined.",
    inputSchema: {
      query: z.string().min(1).optional().describe("Keyword query for note content. Omit to list all notes."),
      parentItemKey: z.string().min(1).optional().describe("Limit to notes under this parent item."),
      limit: z.number().int().min(1).max(500).default(30)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ query, parentItemKey, limit }) => {
    try {
      let notes;
      if (query) {
        const searchResults = await repo.searchNotes(query, limit * 3);
        if (parentItemKey) {
          const parentItem = await repo.listItemChildren(parentItemKey);
          const childKeys = new Set(parentItem.map((c) => c.itemKey));
          notes = searchResults.filter((n) => childKeys.has(n.itemKey)).slice(0, limit);
        } else {
          notes = searchResults.slice(0, limit);
        }
      } else {
        notes = await repo.getNotes(parentItemKey, limit);
      }
      const result = { query: query ?? null, parentItemKey: parentItemKey ?? null, limit, returned: notes.length, notes };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "notes");
    }
  }
);
server.registerTool(
  "health_check",
  {
    description: "Check local Zotero DB/storage path availability and basic readability.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const result = await repo.healthCheck();
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "health_check");
    }
  }
);

server.registerTool(
  "import_pdf",
  {
    description:
      "Import a local PDF into the running Zotero desktop app through the Connector write API (always local, port 23119 — never the cloud sync API at api.zotero.org). Zotero will auto-recognize metadata and create a parent item when possible. With collectionKey set, the PDF is filed via /connector/updateSession (official protocol — works even if recognition fails); falls back to addToCollection after recognition if the connector path can't resolve the collection name.",
    inputSchema: {
      pdfPath: z.string().min(1).describe("Absolute path to a local PDF file."),
      title: z.string().min(1).optional().describe("Optional title to send as connector metadata."),
      expectedTitle: z
        .string()
        .min(1)
        .optional()
        .describe("Optional title to poll for after Zotero recognizes the imported PDF."),
      expectedDoi: z
        .string()
        .min(1)
        .optional()
        .describe("Optional DOI to poll for after Zotero recognizes the imported PDF."),
      recognitionWaitSeconds: z
        .number()
        .int()
        .min(0)
        .max(180)
        .default(45)
        .describe("How long to poll Zotero for the recognized parent item after import."),
      collectionKey: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional Zotero collection key (e.g. 'CEPESSD5' from list_collections) to file the PDF under. Resolution: collectionKey → local API name → connector treeViewID match. Filed via /connector/updateSession so the standalone attachment lands in the right folder even if recognition fails; falls back to addToCollection on the recognized parent if the connector path can't resolve the name."
        ),
      autoDetectDoi: z
        .boolean()
        .default(true)
        .describe("When true (default) and expectedDoi is not given, scan the first 2 pages of the PDF for a DOI and use it as the recognition query — much higher hit rate than searching by filename."),
      force: z
        .boolean()
        .default(false)
        .describe("When false (default) and a DOI is detected (via expectedDoi or auto-detect), check the library for an existing item with the same DOI BEFORE importing — if found, skip the import and return the existing item. Set true to bypass the check.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ pdfPath, title, expectedTitle, expectedDoi, recognitionWaitSeconds, collectionKey, autoDetectDoi, force }) => {
    try {
      // PRE-IMPORT: auto-detect DOI from the PDF if caller didn't supply one. Substantially
      // boosts the recognition poll hit rate, since the default confirmQuery is just the file name.
      let detectedDoi: string | null = null;
      let doiCandidates: string[] = [];
      if (!expectedDoi && autoDetectDoi) {
        try {
          const extracted = await extractDoiFromPdf(pdfPath);
          detectedDoi = extracted.doi;
          doiCandidates = extracted.candidates;
        } catch (extractErr) {
          debugLog("import_pdf", "extractDoiFromPdf failed", { pdfPath, extractErr });
        }
      }
      const effectiveDoi = expectedDoi || detectedDoi;

      // PRE-IMPORT: DOI-based dedup. If we know the DOI and force=false, look up the library
      // before any write so we don't pollute it with duplicate parent items.
      let dedup: {
        attempted: boolean;
        doi: string | null;
        hits: number;
        existingItem: { itemKey: string; title: string | null } | null;
        skippedImport: boolean;
      } = { attempted: false, doi: null, hits: 0, existingItem: null, skippedImport: false };
      if (effectiveDoi && !force) {
        try {
          const hits = await repo.searchByDoi(effectiveDoi, 5);
          dedup = {
            attempted: true,
            doi: effectiveDoi,
            hits: hits.length,
            existingItem: hits[0]
              ? { itemKey: hits[0].itemKey, title: hits[0].title }
              : null,
            skippedImport: hits.length > 0
          };
          if (hits.length > 0) {
            const skipResult = {
              pdfPath,
              importResult: null,
              sessionID: null,
              doiDetection: {
                expectedDoi: expectedDoi ?? null,
                detectedDoi,
                doiCandidates,
                effectiveDoi
              },
              dedup,
              confirmation: null,
              collectionAssignment: null,
              collectionResolution: null,
              note:
                `An item with DOI ${effectiveDoi} already exists in the library (itemKey=${hits[0].itemKey}). ` +
                "Import skipped to avoid duplicates. Pass force=true to import anyway, or use add_to_collection on the existing item if you only wanted to file it."
            };
            return { content: asJsonContent(skipResult), structuredContent: skipResult };
          }
        } catch (dedupErr) {
          debugLog("import_pdf", "dedup searchByDoi failed", { effectiveDoi, dedupErr });
          dedup = { attempted: true, doi: effectiveDoi, hits: 0, existingItem: null, skippedImport: false };
        }
      }

      const importResult = await connector.importStandalonePdf(pdfPath, { title });
      const sessionID = importResult.metadata.sessionID;
      const confirmQuery = effectiveDoi || expectedTitle || title;
      const effectiveWait =
        collectionKey && recognitionWaitSeconds === 0 ? 45 : recognitionWaitSeconds;

      // PRIMARY PATH: when a collectionKey is given, use /connector/updateSession to file
      // the saved session into the target collection. This is the official protocol and
      // it works EVEN IF Zotero fails to recognize the PDF — the standalone attachment
      // itself lands in the right place. Resolution: collectionKey (web-API style, e.g.
      // "CEPESSD5") → look up its name via local API → match against connector targets
      // (treeViewID, e.g. "C5") by name.
      let collectionAssignment: {
        requestedCollectionKey: string;
        path: "updateSession" | "addToCollection" | "skipped" | "failed";
        treeViewId?: string;
        assignedItemKey?: string | null;
        matchedCount?: number;
        changed?: boolean;
        reason: string;
      } | null = null;

      let updateSessionDone = false;
      let resolvedTreeId: string | null = null;
      let resolvedCollectionName: string | null = null;
      let nameMatchCount = 0;

      if (collectionKey) {
        try {
          const collections = await repo.listCollections();
          const targetCol = collections.find((c) => c.key === collectionKey);
          if (!targetCol) {
            collectionAssignment = {
              requestedCollectionKey: collectionKey,
              path: "failed",
              reason: `Collection key '${collectionKey}' not found via local API. Use list_collections to find the right key.`
            };
          } else {
            resolvedCollectionName = targetCol.name;
            const selected = await connector.getSelectedCollection();
            const candidates = selected.targets.filter(
              (t) => t.id.startsWith("C") && t.name === targetCol.name
            );
            nameMatchCount = candidates.length;
            if (candidates.length >= 1) {
              resolvedTreeId = candidates[0].id;
              try {
                await connector.updateSession(sessionID, { target: resolvedTreeId });
                updateSessionDone = true;
                collectionAssignment = {
                  requestedCollectionKey: collectionKey,
                  path: "updateSession",
                  treeViewId: resolvedTreeId,
                  matchedCount: nameMatchCount,
                  reason:
                    nameMatchCount > 1
                      ? `Multiple connector targets named '${targetCol.name}' (${nameMatchCount}); used first match. Verify the PDF landed in the intended folder.`
                      : `Filed via /connector/updateSession; works even if recognition fails.`
                };
              } catch (updateErr) {
                collectionAssignment = {
                  requestedCollectionKey: collectionKey,
                  path: "failed",
                  treeViewId: resolvedTreeId,
                  reason: `updateSession failed: ${
                    updateErr instanceof Error ? updateErr.message : String(updateErr)
                  }. Will try addToCollection fallback after recognition.`
                };
              }
            } else {
              collectionAssignment = {
                requestedCollectionKey: collectionKey,
                path: "failed",
                matchedCount: 0,
                reason: `No connector target matches collection name '${targetCol.name}'. Will try addToCollection fallback after recognition.`
              };
            }
          }
        } catch (resolveErr) {
          collectionAssignment = {
            requestedCollectionKey: collectionKey,
            path: "failed",
            reason: `Failed to resolve collectionKey: ${
              resolveErr instanceof Error ? resolveErr.message : String(resolveErr)
            }. Will try addToCollection fallback after recognition.`
          };
        }
      } else {
        collectionAssignment = null;
      }

      // Always poll for recognition so the caller knows what got imported.
      let recognized: SearchResultItem[] = [];
      if (confirmQuery && effectiveWait > 0) {
        const deadline = Date.now() + effectiveWait * 1000;
        while (Date.now() <= deadline) {
          recognized = (await repo.searchItemsSmart(confirmQuery, 10, 0, {})).filter(
            (item) => item.itemType !== "attachment"
          );
          if (recognized.length > 0) {
            break;
          }
          await sleep(5000);
        }
      }

      // FALLBACK PATH: updateSession did NOT happen and we got a recognized parent item.
      // Use the web-style addToCollection to file it manually.
      if (collectionKey && !updateSessionDone && recognized.length > 0) {
        const target = recognized[0];
        try {
          const moveResult = await writer.addToCollection(target.itemKey, collectionKey);
          collectionAssignment = {
            requestedCollectionKey: collectionKey,
            path: "addToCollection",
            assignedItemKey: moveResult.itemKey,
            changed: moveResult.changed,
            reason:
              (collectionAssignment?.reason ? collectionAssignment.reason + " " : "") +
              (moveResult.changed
                ? "Fell back to addToCollection — filed the recognized parent item."
                : "Recognized parent item was already in the collection.")
          };
        } catch (assignError) {
          collectionAssignment = {
            requestedCollectionKey: collectionKey,
            path: "failed",
            assignedItemKey: target.itemKey,
            reason:
              (collectionAssignment?.reason ? collectionAssignment.reason + " " : "") +
              `addToCollection also failed: ${
                assignError instanceof Error ? assignError.message : String(assignError)
              }`
          };
        }
      }

      // updateSession succeeded but recognition failed — PDF is in the collection as a
      // standalone attachment; just note it for the caller.
      if (collectionKey && updateSessionDone && recognized.length === 0) {
        collectionAssignment = {
          requestedCollectionKey: collectionKey,
          path: "updateSession",
          treeViewId: resolvedTreeId ?? undefined,
          reason:
            (collectionAssignment?.reason ? collectionAssignment.reason + " " : "") +
            "PDF is filed in the collection as a standalone attachment (recognition didn't complete in the wait window)."
        };
      }

      const result = {
        pdfPath,
        importResult,
        sessionID,
        doiDetection: {
          expectedDoi: expectedDoi ?? null,
          detectedDoi,
          doiCandidates,
          effectiveDoi
        },
        dedup,
        confirmation: {
          query: confirmQuery ?? null,
          waitSeconds: effectiveWait,
          recognizedCount: recognized.length,
          recognizedItems: recognized.slice(0, 5)
        },
        collectionAssignment,
        collectionResolution: collectionKey
          ? {
              requestedCollectionKey: collectionKey,
              resolvedCollectionName,
              resolvedTreeId,
              nameMatchCount
            }
          : null
      };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "import_pdf");
    }
  }
);

server.registerTool(
  "get_annotations",
  {
    description:
      "Get Zotero PDF annotations (highlights, notes, image regions, ink) for a parent item OR an attachment. If itemKey is a paper, the tool walks its PDF attachments and aggregates all annotations across them. Returns annotation type, text, comment, color, page label, and tags. Requires local API (annotation fields are local-only).",
    inputSchema: {
      itemKey: z.string().min(1).describe("Parent bibliographic item key OR a PDF attachment key.")
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey }) => {
    try {
      const annotations = await repo.listAnnotations(itemKey);
      const result = { itemKey, returned: annotations.length, annotations };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "get_annotations");
    }
  }
);

server.registerTool(
  "search_by_doi",
  {
    description:
      "Find existing Zotero items by exact DOI (filtered against the DOI field; prefixes like 'https://doi.org/' are stripped). Use before add_by_doi / import_pdf to avoid duplicates.",
    inputSchema: {
      doi: z.string().min(1).describe("DOI string, with or without the doi.org prefix."),
      limit: z.number().int().min(1).max(20).default(5)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ doi, limit }) => {
    try {
      const hits = await repo.searchByDoi(doi, limit);
      const result = { doi, returned: hits.length, hits };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "search_by_doi");
    }
  }
);

server.registerTool(
  "add_by_doi",
  {
    description:
      "Create a bibliographic item from a DOI: fetches Crossref metadata, maps to Zotero itemType, POSTs to the local API. Optionally files into a collection (collectionKey). Default behavior: skip if a library item already has this DOI (set force=true to bypass). Local API only — never touches api.zotero.org.",
    inputSchema: {
      doi: z.string().min(1).describe("DOI string, with or without the doi.org prefix."),
      collectionKey: z
        .string()
        .min(1)
        .optional()
        .describe("Optional Zotero collection key (e.g. 'CEPESSD5') to file the created item under."),
      force: z
        .boolean()
        .default(false)
        .describe("When false (default), abort with the existing item if the DOI is already in the library. Set true to create a duplicate anyway.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  async ({ doi, collectionKey, force }) => {
    try {
      let dedup: {
        attempted: boolean;
        hits: number;
        existingItem: { itemKey: string; title: string | null } | null;
        skipped: boolean;
      } = { attempted: false, hits: 0, existingItem: null, skipped: false };
      if (!force) {
        const hits = await repo.searchByDoi(doi, 5);
        dedup = {
          attempted: true,
          hits: hits.length,
          existingItem: hits[0] ? { itemKey: hits[0].itemKey, title: hits[0].title } : null,
          skipped: hits.length > 0
        };
        if (hits.length > 0) {
          const result = {
            doi,
            collectionKey: collectionKey ?? null,
            dedup,
            created: null,
            note: `An item with DOI ${doi} already exists (itemKey=${hits[0].itemKey}). Use force=true to create a duplicate.`
          };
          return { content: asJsonContent(result), structuredContent: result };
        }
      }
      const created = await writer.addByDoi(doi, collectionKey);
      const result = { doi, collectionKey: collectionKey ?? null, dedup, created };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "add_by_doi");
    }
  }
);

server.registerTool(
  "add_to_collection",
  {
    description:
      "Add an existing bibliographic item to a collection through an atomic local Zotero write. If the item is already in the collection, returns changed=false.",
    inputSchema: {
      itemKey: z.string().regex(/^[A-Z0-9]{8}$/).describe("Existing eight-character Zotero item key."),
      collectionKey: z.string().regex(/^[A-Z0-9]{8}$/).describe("Target eight-character collection key (from list_collections)."),
      libraryID: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional explicit Zotero library ID. Omit for the personal library; never inferred from the Zotero UI.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, collectionKey, libraryID }) => {
    try {
      const result = await writer.addToCollection(itemKey, collectionKey, libraryID);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "add_to_collection");
    }
  }
);

server.registerTool(
  "remove_from_collection",
  {
    description:
      "Remove an existing bibliographic item from a collection through an atomic local Zotero write. If the item is not in the collection, returns changed=false.",
    inputSchema: {
      itemKey: z.string().regex(/^[A-Z0-9]{8}$/).describe("Existing eight-character Zotero item key."),
      collectionKey: z.string().regex(/^[A-Z0-9]{8}$/).describe("Eight-character collection key to remove from."),
      libraryID: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional explicit Zotero library ID. Omit for the personal library; never inferred from the Zotero UI.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, collectionKey, libraryID }) => {
    try {
      const result = await writer.removeFromCollection(itemKey, collectionKey, libraryID);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "remove_from_collection");
    }
  }
);

server.registerTool(
  "create_collection",
  {
    description:
      "Create a new Zotero collection (folder). Pass parentCollection (a collection key) to create a nested sub-folder. Returns the new collection's key.",
    inputSchema: {
      name: z.string().min(1).describe("Collection name."),
      parentCollection: z
        .string()
        .min(1)
        .optional()
        .describe("Optional parent collection key for nesting.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ name, parentCollection }) => {
    try {
      const result = await writer.createCollection(name, parentCollection);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "create_collection");
    }
  }
);

server.registerTool(
  "update_item",
  {
    description:
      "PATCH arbitrary fields on a bibliographic item via the local API. Sends If-Unmodified-Since-Version to detect concurrent edits. Pass only the fields you want to change in `patch`.",
    inputSchema: {
      itemKey: z.string().min(1).describe("Existing bibliographic item key."),
      patch: z
        .record(z.string(), z.unknown())
        .describe("Object with fields to update (e.g. { title: '...', abstractNote: '...' }).")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, patch }) => {
    try {
      const result = await writer.updateItem(itemKey, patch);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "update_item");
    }
  }
);

server.registerTool(
  "delete_item",
  {
    description:
      "DELETE a Zotero item via the local API. Requires confirm=true as a safety lock — destructive, not reversible from this tool.",
    inputSchema: {
      itemKey: z.string().min(1).describe("Existing item key to delete."),
      confirm: z
        .boolean()
        .describe("Must be set to true to actually delete; safety lock against accidental deletion.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ itemKey, confirm }) => {
    try {
      if (!confirm) {
        const result = {
          itemKey,
          deleted: false,
          status: 0,
          note: "delete_item requires confirm=true. Aborted to prevent accidental deletion."
        };
        return { content: asJsonContent(result), structuredContent: result };
      }
      const result = await writer.deleteItem(itemKey);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "delete_item");
    }
  }
);

server.registerTool(
  "add_note_to_item",
  {
    description:
      "Create a child note attached to a bibliographic item. note is HTML (Zotero stores notes as HTML). Optionally add tags.",
    inputSchema: {
      parentItemKey: z.string().min(1).describe("Parent bibliographic item key."),
      noteHtml: z.string().min(1).describe("Note content as HTML (Zotero stores notes as HTML)."),
      tags: z.array(z.string().min(1)).optional().describe("Optional tags to attach to the note.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ parentItemKey, noteHtml, tags }) => {
    try {
      const result = await writer.addNoteToItem(parentItemKey, noteHtml, tags);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "add_note_to_item");
    }
  }
);

server.registerTool(
  "attach_url",
  {
    description:
      "Create a linked-URL child attachment on a bibliographic item (e.g. publisher page, supplemental site). Not a file upload — just a stored URL with a label.",
    inputSchema: {
      parentItemKey: z.string().min(1).describe("Parent bibliographic item key."),
      url: z.string().min(1).describe("URL to attach."),
      title: z.string().min(1).describe("Display title for the attachment."),
      accessDate: z
        .string()
        .min(1)
        .optional()
        .describe("Optional access date (ISO format, e.g. 2026-06-11).")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ parentItemKey, url, title, accessDate }) => {
    try {
      const result = await writer.attachUrl(parentItemKey, url, title, accessDate);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "attach_url");
    }
  }
);

server.registerTool(
  "attach_file",
  {
    description:
      "Attach an existing absolute local PDF to a bibliographic item through the local Zotero Write Endpoint. The client canonicalizes the path and verifies its SHA-256 before the write; omitting libraryID uses the personal library and never the current Zotero UI selection.",
    inputSchema: {
      parentItemKey: z
        .string()
        .regex(/^[A-Z0-9]{8}$/)
        .describe("Eight-character Zotero key of the bibliographic parent item."),
      filePath: z.string().min(1).describe("Absolute path to a local PDF file."),
      title: z.string().min(1).optional().describe("Optional attachment title."),
      expectedSha256: z
        .string()
        .regex(/^[a-fA-F0-9]{64}$/)
        .optional()
        .describe("Optional SHA-256 digest to verify against the local PDF before import."),
      libraryID: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional explicit Zotero library ID. Omit for the personal library; never inferred from the Zotero UI.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ parentItemKey, filePath, title, expectedSha256, libraryID }) => {
    try {
      const result = await writer.attachFile({ parentItemKey, filePath, title, expectedSha256, libraryID });
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "attach_file");
    }
  }
);

server.registerTool(
  "add_tag",
  {
    description: "Add a tag to a Zotero item (PATCH `tags` field). Returns changed=false if the tag is already present.",
    inputSchema: {
      itemKey: z.string().min(1).describe("Existing item key."),
      tag: z.string().min(1).describe("Tag string to add.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, tag }) => {
    try {
      const result = await writer.addTag(itemKey, tag);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "add_tag");
    }
  }
);

server.registerTool(
  "remove_tag",
  {
    description: "Remove a tag from a Zotero item (PATCH `tags` field). Returns changed=false if the tag isn't present.",
    inputSchema: {
      itemKey: z.string().min(1).describe("Existing item key."),
      tag: z.string().min(1).describe("Tag string to remove.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKey, tag }) => {
    try {
      const result = await writer.removeTag(itemKey, tag);
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "remove_tag");
    }
  }
);

server.registerTool(
  "add_item_manual",
  {
    description:
      "Create a bibliographic item from explicit field values (no Crossref / no DOI required). Use for Chinese papers, government docs, books without DOI, working papers, etc. Standard Zotero itemTypes: journalArticle, book, bookSection, conferencePaper, report, thesis, webpage, document, etc.",
    inputSchema: {
      itemType: z.string().min(1).describe("Zotero itemType (e.g. journalArticle, book, report)."),
      title: z.string().min(1),
      creators: z
        .array(
          z.object({
            creatorType: z.string().optional().describe("Default 'author'."),
            firstName: z.string().optional(),
            lastName: z.string().optional(),
            name: z.string().optional().describe("Single-field name (for institutions etc.)")
          })
        )
        .optional(),
      date: z.string().optional(),
      publicationTitle: z.string().optional(),
      journalAbbreviation: z.string().optional(),
      volume: z.string().optional(),
      issue: z.string().optional(),
      pages: z.string().optional(),
      publisher: z.string().optional(),
      place: z.string().optional(),
      DOI: z.string().optional(),
      url: z.string().optional(),
      ISSN: z.string().optional(),
      ISBN: z.string().optional(),
      abstractNote: z.string().optional(),
      language: z.string().optional(),
      series: z.string().optional(),
      edition: z.string().optional(),
      bookTitle: z.string().optional(),
      proceedingsTitle: z.string().optional(),
      conferenceName: z.string().optional(),
      institution: z.string().optional(),
      reportNumber: z.string().optional(),
      reportType: z.string().optional(),
      thesisType: z.string().optional(),
      university: z.string().optional(),
      extra: z.string().optional(),
      collectionKey: z.string().optional().describe("Optional collection to file the new item into."),
      tags: z.array(z.string().min(1)).optional(),
      extraFields: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Other Zotero fields not enumerated above.")
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async (input) => {
    try {
      const draft = manualInputToDraft(input);
      const writeResult = await writer.createItemRaw(draft);
      const created = writeResult.successful["0"];
      const result = {
        itemType: input.itemType,
        title: input.title,
        collectionKey: input.collectionKey ?? null,
        createdItemKey: created?.key ?? null,
        rawWriteResult: writeResult
      };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "add_item_manual");
    }
  }
);

server.registerTool(
  "list_collections",
  {
    description: "List Zotero collections (folders) with parent relationships.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const result = await repo.listCollections();
      return { content: asJsonContent(result), structuredContent: { collections: result } };
    } catch (error) {
      throw withActionableError(error, "list_collections");
    }
  }
);

server.registerTool(
  "list_items",
  {
    description: "List or count bibliographic items inside a collection. Set countOnly=true to get just the count without fetching item details.",
    inputSchema: {
      collectionKey: z.string().min(1).describe("Collection key from list_collections."),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
      countOnly: z.boolean().default(false).describe("If true, return only the item count (faster).")
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ collectionKey, limit, offset, countOnly }) => {
    try {
      if (countOnly) {
        const count = await repo.countItemsInCollection(collectionKey);
        const result = { collectionKey, countOnly: true, paperCount: count };
        return { content: asJsonContent(result), structuredContent: result };
      }
      const items = await repo.listItems(collectionKey, limit, offset);
      const result = { collectionKey, limit, offset, countOnly: false, returned: items.length, items };
      return {
        content: asJsonContent(result),
        structuredContent: result
      };
    } catch (error) {
      throw withActionableError(error, "list_items");
    }
  }
);

server.registerTool(
  "read_pdf_pages",
  {
    description: "Read page text directly from a local Zotero PDF attachment (no txt file output).",
    inputSchema: {
      attachmentKey: z.string().min(1).describe("Attachment item key (PDF)."),
      startPage: z.number().int().min(1).default(1),
      endPage: z.number().int().min(1).default(1),
      maxCharsPerPage: z.number().int().min(500).max(40000).default(8000)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ attachmentKey, startPage, endPage, maxCharsPerPage }) => {
    try {
      if (endPage < startPage) {
        throw new Error(`endPage (${endPage}) must be >= startPage (${startPage}).`);
      }

      const attachment = await repo.getPdfAttachmentByKey(attachmentKey);
      if (!attachment.isPdf) {
        throw new Error(`Attachment ${attachmentKey} is not a PDF.`);
      }
      if (!attachment.resolvedPath) {
        throw new Error(`Cannot resolve filesystem path for attachment ${attachmentKey}.`);
      }
      if (!attachment.fileExists) {
        throw new Error(`PDF file does not exist: ${attachment.resolvedPath}`);
      }

      const pdf = await readPdfPages(attachment.resolvedPath, startPage, endPage, maxCharsPerPage);
      const result = { attachment, pdf };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "read_pdf_pages");
    }
  }
);

server.registerTool(
  "export_citations",
  {
    description: "Batch export formatted citations (references) for given items or an entire collection. Supports APA and GB/T 7714 (gbt) styles. Use this when building a bibliography or reference list.",
    inputSchema: {
      itemKeys: z.array(z.string().min(1)).optional().describe("List of item keys to export citations for."),
      collectionKey: z.string().min(1).optional().describe("Export all items from this collection."),
      style: z.enum(["apa", "gbt"]).default("gbt").describe("Citation style: 'apa' or 'gbt' (GB/T 7714)."),
      limit: z.number().int().min(1).max(500).default(100).describe("Max items when using collectionKey.")
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ itemKeys, collectionKey, style, limit }) => {
    try {
      if (!itemKeys?.length && !collectionKey) {
        throw new Error("Provide either itemKeys or collectionKey. Both cannot be empty.");
      }

      let items: SearchResultItem[] = [];

      if (itemKeys?.length) {
        // Search for each item key individually and collect results
        for (const key of itemKeys) {
          const results = await repo.searchItemsSmart(key, 5, 0, {});
          const match = results.find((r) => r.itemKey === key);
          if (match) items.push(match);
        }
      }

      if (collectionKey) {
        // Get items from collection via search
        const collectionItems = await repo.listItems(collectionKey, limit, 0);
        // Convert ItemSummary to SearchResultItem by searching each
        for (const ci of collectionItems) {
          const results = await repo.searchItemsSmart(ci.title, 3, 0, {});
          const match = results.find((r) => r.itemKey === ci.itemKey);
          if (match && !items.some((i) => i.itemKey === match.itemKey)) {
            items.push(match);
          }
        }
      }

      // Deduplicate by itemKey
      const seen = new Set<string>();
      items = items.filter((item) => {
        if (seen.has(item.itemKey)) return false;
        seen.add(item.itemKey);
        return true;
      });

      const citations = items.map((item, index) => ({
        index: index + 1,
        itemKey: item.itemKey,
        citation: formatCitation(item, style as CitationStyle)
      }));

      const citationText = citations.map((c) => `[${c.index}] ${c.citation}`).join("\n");

      const result = {
        style,
        totalItems: citations.length,
        citations,
        formattedText: citationText
      };

      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "export_citations");
    }
  }
);

server.registerTool(
  "list_items_missing_pdf",
  {
    description:
      "Scan a Zotero collection and list top-level items that have NO PDF attachment. Use this to build a 'need PDF' / CRS document-request worklist.",
    inputSchema: {
      collectionKey: z.string().min(1).describe("Collection key from list_collections."),
      limit: z.number().int().min(1).max(2000).default(500).describe("Max items to scan."),
      concurrency: z.number().int().min(1).max(10).default(5)
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ collectionKey, limit, concurrency }) => {
    try {
      const items = await repo.listItems(collectionKey, limit, 0);
      const missing: Array<{
        itemKey: string;
        title: string;
        itemType: string;
        date: string | null;
        creators: string[];
      }> = [];
      let scanned = 0;
      await mapWithConcurrency(items, concurrency, async (item) => {
        scanned += 1;
        try {
          const pdfs = await repo.listPdfAttachments(item.itemKey);
          if (pdfs.length === 0) {
            missing.push({
              itemKey: item.itemKey,
              title: item.title,
              itemType: item.itemType,
              date: item.date,
              creators: item.creators
            });
          }
        } catch (error) {
          debugLog("list_items_missing_pdf", "child fetch failed", {
            itemKey: item.itemKey,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      });
      missing.sort((a, b) => (a.creators[0] || "").localeCompare(b.creators[0] || ""));
      const result = {
        collectionKey,
        scanned,
        totalInCollection: items.length,
        missingCount: missing.length,
        missing
      };
      return { content: asJsonContent(result), structuredContent: result };
    } catch (error) {
      throw withActionableError(error, "list_items_missing_pdf");
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  debugLog("startup", "fatal error", error);
  console.error("zotero-local-mcp failed to start:", error);
  process.exit(1);
});

