# Release Notes - v1.0.0

Release date: 2026-02-13

## Summary

`zotero-local-mcp` v1.0.0 is the first public release of a local-first Zotero MCP server focused on reliable retrieval workflows:

- Read local Zotero collections and metadata
- Read PDF pages directly from local storage
- Retrieve papers via natural language
- Support argument-to-evidence workflows with citation-friendly output

## Highlights

- API-first with SQLite fallback:
  - Prefer Zotero local API (`127.0.0.1:23119/api` / `localhost:23119/api`)
  - Automatically fallback to read-only SQLite when API is unavailable
- Rich toolset for retrieval:
  - Search by keyword, tag, year range, author, and collection scope
  - Query recent items, tags, item children, and notes
- Evidence workflow:
  - `find_claim_evidence` returns ranked papers plus deduplicated evidence snippets
  - Citation formatting options: `apa`, `gbt`
- Better onboarding:
  - Project-level `.mcp.json` included
  - Expanded README with quick start and troubleshooting

## Stability updates included in this release

- Fixed `collectionKey` filtering inconsistency in API path
- Added local API timeouts
- Added API endpoint re-detection window after failures
- Improved PDF attachment classification and PDF task cleanup

## Upgrade / install

```bash
npm install
npm run check
npm run build
```

Then ensure your MCP client loads project `.mcp.json` or equivalent user config.

## Verification after install

1. Call `health_check`
2. Call `list_collections`
3. Call `search_items` with a common keyword (e.g. `nitrogen`)

If `list_mcp_resources` is empty, that can still be normal for this project because it is tool-oriented MCP.
