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
## [Unreleased]

### Added

- `attach_file` imports a PDF under an explicit existing parent, verifies the
  stored SHA-256 and reuses identical managed attachments on concurrent retries.
- Companion 1.1.0 requires a generated per-installation token for every endpoint
  except `version`; clients pass `ZOTERO_WRITE_TOKEN`. Upgrade both components.
- `collection-membership` applies filing changes inside a Zotero transaction;
  companion writes share a queue across connected MCP processes.

### Fixed

- Concurrent `add_to_collection` calls no longer overwrite other memberships.
- Background item and collection saves pass `skipSelect`, avoiding automatic
  selection changes while a user or another agent is working.

### Previously added

- **Write tools** backed by the *Zotero Write Endpoint* companion plugin (in-process
  `item.saveTx()`, Zotero 7/8/9): `add_by_doi`, `add_item_manual`, `update_item`,
  `delete_item`, `add_to_collection`, `remove_from_collection`, `create_collection`,
  `add_tag`, `remove_tag`, `add_note_to_item`, `attach_url`.
- `import_pdf` — import local PDFs via Zotero Connector's write API.
- `export_citations`, `get_annotations`, `list_items_missing_pdf`, `search_by_doi`.
- Companion plugin source in `zotero-write-endpoint/`, published to the `plugin-latest`
  GitHub release with `update.json` for in-Zotero auto-update.
- `ZoteroConnectorClient` with PDF validation and connector availability detection.

### Changed

- Writes route through the plugin's `/zotero-write/*` endpoints instead of the official
  local API, which is read-only (`POST/PATCH/DELETE` → 405/501).
- Consolidated the note/PDF tool set; tools are now grouped as read/search + PDF/evidence
  + write (see README).
- Rewrote `README.md` to document the write architecture, full tool set, and plugin
  install / auto-update.
