# zotero-local-mcp

A local-first MCP server for Zotero collections, PDF page reading, and safe PDF import through Zotero Connector.

## Versioning

- Changelog: `CHANGELOG.md`
- First release notes: `RELEASE_NOTES_v1.0.0.md`

## Features

- `health_check`: verify Zotero paths and DB readability
- `list_collections`: list folder/collection tree
- `list_items`: list bibliographic items in a collection
- `count_items_in_collection`: count papers in a collection with one call
- `search_items`: search items across your full Zotero library
- `ask_zotero_nl`: ask in natural language; auto-extract year filters and run search
- `search_by_tag`: search by include/exclude tags with optional collection filter
- `get_recent`: list recently modified top-level items
- `get_tags`: list available tags
- `get_item_children`: list child notes/attachments/annotations of one item
- `get_notes`: list notes globally or under one parent item
- `search_notes`: search note content
- `list_pdf_attachments`: list PDF attachments for an item
- `read_pdf_pages`: read text from specific pages directly from local PDF files (no `.txt` file output)
- `find_claim_evidence`: input a claim, get ranked papers with deduplicated page-level PDF evidence snippets and formatted citations
- `import_pdf`: import a local PDF into Zotero through the Connector write API and optionally wait for metadata recognition

## Prerequisites

- Node.js 20+
- Local Zotero data directory (default: `%USERPROFILE%\\Zotero`)

## Install

```bash
npm install
npm run check
npm run build
```

## Quick Start (for new users)

1. Clone and install:

```bash
git clone <your-repo-url>
cd zoteromcp
npm install
npm run build
```

2. Ensure project-level MCP config exists (`.mcp.json` is included in this repo).
3. Optional: copy `.env.example` to `.env` and set custom Zotero path if your data is not in default location.
4. In your MCP client, verify `zotero-local` is loaded.
5. Run `health_check` first; then run `list_collections` / `search_items`.

## Run (stdio MCP, manual)

```bash
npm start
```

## Environment variables

- `ZOTERO_DATA_DIR` (default: `%USERPROFILE%\\Zotero`)
- `ZOTERO_DB_PATH` (optional, default: `${ZOTERO_DATA_DIR}\\zotero.sqlite`)
- `ZOTERO_STORAGE_DIR` (optional, default: `${ZOTERO_DATA_DIR}\\storage`)
- `ZOTERO_API_BASE_URL` (optional, e.g. `http://127.0.0.1:23119/api`)
- `MCP_DEBUG` (optional: `1/true/on` to print fallback and API detection logs)
- `MCP_MAX_PDF_MB` (optional: max allowed PDF size for parsing, default `120`)

See `.env.example`.

## Project-level MCP config (`.mcp.json`)

This repo ships with (for local development inside this repo):

```json
{
  "mcpServers": {
    "zotero-local": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "."
    }
  }
}
```

If your Zotero path is non-default, set env vars in your MCP client or via `.env`.

For using this MCP from other projects, prefer an absolute-path client config to avoid `cwd` ambiguity.
See `mcp.client.example.json`.

## Example MCP client config (custom path)

```json
{
  "mcpServers": {
    "zotero-local": {
      "command": "node",
      "args": ["C:/path/to/zoteromcp/dist/index.js"],
      "env": {
        "ZOTERO_DATA_DIR": "C:/Users/yourname/Zotero"
      }
    }
  }
}
```

## Notes

- Read operations use Zotero's local `/api` endpoint or SQLite fallback.
- PDF import uses Zotero Connector's write endpoint `/connector/saveStandaloneAttachment`; it does not edit `zotero.sqlite` directly.
- API-first mode: the server auto-detects local Zotero API endpoint from common candidates:
  - `http://127.0.0.1:23119/api`
  - `http://localhost:23119/api`
- If API is unavailable, it falls back to SQLite read mode.
- `zotero-local` is tool-oriented MCP. `list_mcp_resources` can be empty while tools are fully usable.

## Verification checklist

- `health_check` returns either:
  - `api.available = true`, or
  - `readable.dbPath = true`
- `list_collections` returns non-empty collection list
- `search_items` returns results for a common keyword (e.g. `nitrogen`)

## Troubleshooting

- MCP appears loaded but no resources:
  - Expected for this project. Check tools (`health_check`) instead of resources.
- Slow calls:
  - Reduce `maxPdfCandidates`, `pagesPerPdf`, and `pdfConcurrency` in `find_claim_evidence`.
  - For very large attachments, increase `MCP_MAX_PDF_MB` only when necessary.
- PDF import not working:
  - Keep Zotero open.
  - In Zotero preferences, allow other applications on this computer to communicate with Zotero.
  - Confirm `http://127.0.0.1:23119/connector/ping` returns "Zotero is running".

## Recommended workflow for argument-to-paper retrieval

1. Call `find_claim_evidence` directly with your claim.
2. If results are sparse, call `search_items` with a shorter keyword query and then inspect PDFs via `read_pdf_pages`.

### Advanced filters

`search_items` and `find_claim_evidence` support:

- `yearFrom` / `yearTo`
- `authorIncludes`
- `collectionKey`

`find_claim_evidence` additionally supports:

- `citationStyle`: `apa` or `gbt`
- `maxPdfCandidates`: max number of candidates to parse PDF for evidence
- `pdfConcurrency`: parallel PDF parsing workers
- `perPdfTimeoutMs`: timeout per PDF parsing task

Citation notes:

- Current citation output is simplified (`citationIsSimplified: true`).

## Natural language retrieval

You can use `ask_zotero_nl` with a single sentence, for example:

- `找2024年发表的有关冠层光氮分布的文献`

Behavior:

- Automatically extracts year constraints from the sentence.
- Expands common Chinese domain terms to English search variants (useful when titles are mostly English).
