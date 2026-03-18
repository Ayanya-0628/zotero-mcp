#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { readPdfPages } from "./pdf.js";
import { resolveZoteroPaths, ZoteroRepository, type SearchResultItem } from "./zotero.js";
import { parseNaturalLanguageIntent, normalizeForMatch, tokenizeClaim } from "./queryUtils.js";
import { debugLog } from "./logger.js";
import packageJson from "../package.json" with { type: "json" };

const server = new McpServer({
  name: "zotero-local-mcp",
  version: packageJson.version
});

const repo = new ZoteroRepository();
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

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  debugLog("startup", "fatal error", error);
  console.error("zotero-local-mcp failed to start:", error);
  process.exit(1);
});

