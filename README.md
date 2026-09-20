# zotero-local-mcp

A local-first MCP server for Zotero: search and read your library, read PDF text and
gather page-level evidence, and **write** to your library (add/update/delete items,
manage collections/tags/notes) — all against the running Zotero desktop app on
`127.0.0.1:23119`, never the cloud API.

Reads use Zotero's local `/api` (with a SQLite read fallback). **Writes** run through a
small companion plugin, **Zotero Write Endpoint** (in [`zotero-write-endpoint/`](zotero-write-endpoint/)),
because Zotero 7–9's official local API is read-only (`POST/PATCH/DELETE` → 405/501). The
plugin performs every write in-process via Zotero's own `item.saveTx()` — safe, no direct
SQLite writes, and works while Zotero is open.

## Versioning

- Changelog: `CHANGELOG.md`
- First release notes: `RELEASE_NOTES_v1.0.0.md`

## Tools

### Search & read

- `health_check`: verify Zotero paths, local API availability, DB readability
- `list_collections`: list the folder/collection tree
- `list_items`: list bibliographic items in a collection
- `search_items`: search across the full library (filters: `yearFrom`/`yearTo`, `authorIncludes`, `collectionKey`)
- `search_by_doi`: find items by exact DOI (use before `add_by_doi` to avoid duplicates)
- `search_by_tag`: search by include/exclude tags with optional collection filter
- `ask_zotero_nl`: natural-language query; auto-extracts year filters and expands CN→EN terms
- `get_recent`: recently modified top-level items
- `get_tags`: list available tags
- `get_item_children`: child notes/attachments/annotations of an item
- `get_annotations`: annotations of an item
- `notes`: list/search notes globally or under a parent
- `export_citations`: formatted citations for items
- `list_items_missing_pdf`: items without a PDF attachment

### PDF & evidence

- `read_pdf_pages`: read text from specific pages of local PDFs (no `.txt` output)
- `find_claim_evidence`: input a claim → ranked papers with deduplicated page-level PDF
  evidence snippets and formatted citations
- `import_pdf`: import a local PDF via the Zotero **Connector** write API (auto-recognises
  metadata, optional collection filing). Uses `/connector/*`, not the write plugin.

### Write — requires the *Zotero Write Endpoint* plugin (see below)

- `add_by_doi`: add an item by DOI (metadata fetched via CrossRef)
- `add_item_manual`: create an item from explicit fields
- `update_item`: update fields/creators/tags of an existing item
- `delete_item`: delete an item
- `add_to_collection` / `remove_from_collection`: file/unfile an item
- `create_collection`: create a collection (optionally nested)
- `add_tag` / `remove_tag`: manage an item's tags
- `add_note_to_item`: attach a child note
- `attach_url`: attach a linked URL
- `attach_file`: import a local PDF beneath an explicit existing parent, verify
  its stored SHA-256, and reuse an identical managed child on retry

Without the plugin installed, the write tools return a clear error explaining that the
official local API is read-only and the plugin is required.

## Prerequisites

- Node.js 20+
- The Zotero desktop app running, with "Allow other applications on this computer to
  communicate with Zotero" enabled (Settings → Advanced)
- Local Zotero data directory (default: `%USERPROFILE%\Zotero`)

## Install (server)

```bash
npm install
npm run build
```

## Write support — install the companion plugin

The write tools need the **Zotero Write Endpoint** plugin, which registers
`/zotero-write/*` on Zotero's built-in server. Compatible with Zotero 7 / 8 / 9.

1. Download the latest `zotero-write-endpoint.xpi` from the
   [`plugin-latest` release](../../releases/tag/plugin-latest)
   (or build it from [`zotero-write-endpoint/`](zotero-write-endpoint/)).
2. Zotero → **Tools → Plugins → ⚙ → Install Plugin From File…** → pick the `.xpi` → restart Zotero.
3. Verify: `curl http://127.0.0.1:23119/zotero-write/version`.
4. In Zotero's Config Editor (Settings → Advanced), copy the generated value of
   `extensions.zotero.zoteroWriteEndpoint.token`. Set `ZOTERO_WRITE_TOKEN` in your
   MCP client's environment and restart that MCP connection. Keep the token out
   of shared configuration and source control.

**Upgrade from companion 1.0.5:** update both the server and companion plugin.
All companion endpoints except `version` now require the token. There is no
unauthenticated write fallback. Read tools and Connector `import_pdf` are separate.

For concurrent agents, prefer `attach_file` with a parent key and
`add_to_collection` / `remove_from_collection` with collection keys. These use
explicit destinations, atomic membership changes and background saves that do
not select new collections or items. See the companion's
[concurrency guarantees and limits](zotero-write-endpoint/README.md#concurrent-agents).

The plugin **auto-updates** from the `plugin-latest` release (its `update_url` points there),
so once installed you get future versions through Zotero's normal update prompt. See
[`zotero-write-endpoint/README.md`](zotero-write-endpoint/README.md) for the endpoint list
and the release/build steps.

> Zotero 9 note: a plugin's `manifest.json` **must** include
> `applications.zotero.update_url`, or installation fails with a misleading
> "not compatible with this version" error.

## Quick start

```bash
git clone https://github.com/Ayanya-0628/zotero-mcp.git
cd zoteromcp
npm install
npm run build
```

1. `.mcp.json` (project-level) is included for local development.
2. Optional: copy `.env.example` → `.env` and set a custom Zotero path.
3. In your MCP client, confirm `zotero-local` is loaded.
4. Run `health_check`, then `list_collections` / `search_items`.
5. For writes, install the companion plugin (above).

## Run (stdio MCP, manual)

```bash
npm start
```

## Environment variables

- `ZOTERO_DATA_DIR` (default: `%USERPROFILE%\Zotero`)
- `ZOTERO_DB_PATH` (default: `${ZOTERO_DATA_DIR}\zotero.sqlite`)
- `ZOTERO_STORAGE_DIR` (default: `${ZOTERO_DATA_DIR}\storage`)
- `ZOTERO_API_BASE_URL` (e.g. `http://127.0.0.1:23119/api`)
- `ZOTERO_WRITE_TOKEN` (required for companion writes; generated by the plugin)
- `MCP_DEBUG` (`1/true/on` to print API-detection and fallback logs)
- `MCP_MAX_PDF_MB` (max PDF size for parsing, default `120`)

See `.env.example`.

## MCP client config

Project-level (`.mcp.json`, shipped in this repo):

```json
{
  "mcpServers": {
    "zotero-local": { "command": "node", "args": ["dist/index.js"], "cwd": "." }
  }
}
```

Absolute-path config for use from other projects (avoids `cwd` ambiguity):

```json
{
  "mcpServers": {
    "zotero-local": {
      "command": "node",
      "args": ["C:/path/to/zoteromcp/dist/index.js"],
      "env": {
        "ZOTERO_DATA_DIR": "C:/Users/yourname/Zotero",
        "ZOTERO_WRITE_TOKEN": "<copy from Zotero; do not commit>"
      }
    }
  }
}
```

## Architecture notes

- **Reads**: Zotero local `/api` (auto-detected among `127.0.0.1:23119` / `localhost:23119`),
  with a SQLite read fallback.
- **Writes**: routed to the *Zotero Write Endpoint* plugin's `/zotero-write/*` endpoints,
  which call `item.saveTx()` in-process. The server never edits `zotero.sqlite` directly.
- **`import_pdf`**: uses the Zotero Connector write API (`/connector/*`), independent of the plugin.
- `zotero-local` is tool-oriented; `list_mcp_resources` may be empty while tools work fully.

## Troubleshooting

- **Write tools fail / "local API is read-only"**: install the companion plugin and restart
  Zotero; confirm `http://127.0.0.1:23119/zotero-write/version` responds.
- **MCP loaded but no resources**: expected — check tools (`health_check`) instead.
- **PDF import not working**: keep Zotero open; allow other apps to communicate with Zotero;
  confirm `http://127.0.0.1:23119/connector/ping` returns "Zotero is running".
- **Slow `find_claim_evidence`**: lower `maxPdfCandidates` / `pdfConcurrency`; raise
  `MCP_MAX_PDF_MB` only when needed.

## Natural-language retrieval

`ask_zotero_nl` accepts a single sentence, e.g. `找2024年发表的有关冠层光氮分布的文献` — it
extracts year constraints and expands common Chinese domain terms to English search variants.
