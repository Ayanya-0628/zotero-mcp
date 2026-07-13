# Changelog

All notable changes to this project will be documented in this file.

The format is inspired by Keep a Changelog and follows semantic versioning where possible.

## [1.0.0] - 2026-02-13

### Added

- Initial public release of `zotero-local-mcp`.
- MCP tools for Zotero metadata and PDF reading:
  - `health_check`
  - `list_collections`
  - `list_items`
  - `count_items_in_collection`
  - `search_items`
  - `ask_zotero_nl`
  - `search_by_tag`
  - `get_recent`
  - `get_tags`
  - `get_item_children`
  - `get_notes`
  - `search_notes`
  - `list_pdf_attachments`
  - `read_pdf_pages`
  - `find_claim_evidence`
- API-first architecture with SQLite fallback.
- Natural-language retrieval with year extraction.
- Evidence snippet extraction with deduplication and citation formatting (`apa`/`gbt`).
- Project-level MCP config file (`.mcp.json`) for easier onboarding.
- Project documentation (`PROJECT_DOC.md`) and setup guidance in `README.md`.

### Changed

- Improved README with quick start, verification checklist, and troubleshooting.
- Added `.env` and temporary folder ignore rules in `.gitignore`.

### Fixed

- `collectionKey` filter now effective in API search path.
- Local API detection now retries after failure window (instead of one-shot fail state).
- Added request timeout handling for local API calls.
- Tightened PDF attachment detection logic to reduce false positives.
- PDF loading task cleanup to reduce resource pressure in repeated calls.
# Unreleased

- Added `import_pdf` MCP tool for importing local PDFs through Zotero Connector's `/connector/saveStandaloneAttachment` endpoint.
- Added `ZoteroConnectorClient` with PDF validation and connector availability detection.
