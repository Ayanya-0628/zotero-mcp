# Zotero Write Endpoint (companion plugin)

A tiny bootstrapped Zotero plugin that adds **write** HTTP endpoints to Zotero's
built-in server (port 23119). Zotero 7–9's official local API is read-only
(`POST/PATCH/DELETE` → 405/501), so `zotero-mcp`'s write tools route through this
plugin instead. All writes run in-process via Zotero's own `item.saveTx()` — safe,
no direct SQLite access, works while Zotero is open.

Compatible with **Zotero 7 / 8 / 9** (bootstrapped `manifest.json` + `bootstrap.js`).

## Endpoints (`http://127.0.0.1:23119/zotero-write/…`, JSON POST)

| Endpoint | Body | Action |
|---|---|---|
| `GET version` | — | Health check; lists registered endpoints |
| `search` | `{doi\|title\|query, libraryID?, limit?}` | Find items |
| `item-update` | `{items:[{key, DOI?, creators?, tags?, collections?, <field>…}]}` | Update existing items |
| `create-items` | `{items:[Zotero-JSON]\|"importable text", collections?}` | Create items (incl. note / linked-url attachment) |
| `add-by-identifier` | `{identifiers:["10.x/…"], collections?}` | Add by DOI/ISBN/PMID/arXiv (fetches metadata) |
| `delete-items` | `{keys:[…]}` | Erase items |
| `create-collection` | `{name, parentCollection?}` | Create a collection |
| `collection-membership` | `{itemKey, collectionKey, action:"add"\|"remove", libraryID?}` | Apply one membership change atomically |
| `attach-file` | `{parentItemKey, filePath, expectedSha256, title?, libraryID?}` | Import a local PDF beneath an existing parent; verify and reuse by content |

`libraryID` defaults to the user library.

## Authentication

On first startup, the plugin generates a 256-bit token in the Zotero preference
`extensions.zotero.zoteroWriteEndpoint.token`. Copy it using Zotero's Config Editor
(Settings → Advanced) and set `ZOTERO_WRITE_TOKEN` in the MCP process environment.
Every endpoint except `version` requires the `X-Zotero-Write-Token` HTTP header.
Missing or incorrect credentials return HTTP 401 before accessing the library.
The token is never included in health-check responses or plugin logs. Browser
requests are not enabled. Possession of the token grants this plugin's local
library-write and PDF-file-read capabilities; keep it private.

This replaces the unauthenticated 1.0.5 contract. Upgrade the MCP server and plugin
together. To rotate the token, replace that preference with a fresh random secret
and update clients; requests use the current preference. Deleting the preference
disables writes until startup generates a new token.

## Existing-parent PDF import

`attach_file` accepts an absolute local path on the computer running Zotero and
the parent item's key. The MCP client computes SHA-256; an optional supplied
`expectedSha256` also checks the caller's known source. The plugin independently
checks the hash, PDF header, 120 MiB limit, writable library and live bibliographic
parent. It copies via `Zotero.Attachments.importFromFile`, then verifies the
stored bytes and child-parent relationship before returning:

```json
{"libraryID":1,"parentItemKey":"ABCD1234","attachmentKey":"EFGH5678","sha256":"<64 hex digits>","status":"created"}
```

An existing, non-trashed managed PDF with identical bytes under that parent
returns `status:"reused"` without renaming it. A linked file or unavailable local
copy does not satisfy this request. A failed verification removes only the new
child; failed cleanup reports its key. No URL downloads, arbitrary JavaScript or
automatic retries are involved. A timeout can leave a completed operation; retry
the same parent and hash to discover/reuse the result.

## Concurrent agents

The companion serializes its mutations in the Zotero process, so independent MCP
processes share the same queue. Duplicate attachment detection and import run in
one queued operation. Membership additions/removals read and change the item in
a Zotero database transaction, preserving unrelated collections. Pass explicit
library/item/collection keys. An omitted library means the personal library,
never the currently selected library or collection.

Background saves use Zotero's `skipSelect` option, including new collections,
items, notes and attachments. The user's active selection is neither a destination
nor something to restore after writing. Ordinary Zotero notifications still update
the displayed library.

This queue does not govern the UI, other plugins, sync or Connector imports.
`import_pdf` still uses the Connector's selection-sensitive standalone import;
prefer `attach_file` when the parent is known. Full `update_item` replacements
remain last-writer operations: use membership tools for additive filing. Parent
creation and named collection creation are not deduplicated transactions, and a
series of tool calls is not one atomic batch. Coordinate ownership when agents
might create the same bibliographic record or collection.

## Validation

From the repository root run `npm test`, `npm run check` and `npm run build`.
The endpoint tests execute this actual bootstrap in a VM with Zotero API doubles,
covering authentication, explicit targets, concurrent membership/import requests,
stored-byte verification, compensation and `skipSelect`. These are regression
checks, not a substitute for a live Zotero plugin smoke test.

Live smoke test on 2026-09-20: Windows, Zotero 9.0.6, Node 24.21.0, two independent
MCP stdio processes. Each process filed the same new parent into a different
collection and submitted the same local PDF. Both memberships survived; each
paper had one created and one reused attachment response. Independent local API
and filesystem checks verified both parent links and stored hashes. The selected
collection was unchanged before/after, and existing parents/memberships were
preserved. The full regression suite passed 23 tests; TypeScript check and build
passed. Zotero 7/8 live tests remain unperformed.

## Install

Zotero → **Tools → Plugins → ⚙ → Install Plugin From File…** → pick the `.xpi`
→ restart Zotero.

## Build

```
# from this folder — zip manifest.json + bootstrap.js at the archive root
python -c "import zipfile; z=zipfile.ZipFile('zotero-write-endpoint.xpi','w',zipfile.ZIP_DEFLATED); [z.write(f,f) for f in ('manifest.json','bootstrap.js')]; z.close()"
```

> Note for Zotero 9: `manifest.json` **must** contain `applications.zotero.update_url`
> or install fails with a misleading "not compatible with this version" error.

## Auto-update

`update_url` points to `update.json` published on this repo's `plugin-latest`
release. Bump `version` in both `manifest.json` and `update.json`, rebuild the
`.xpi`, and re-upload all three assets to the `plugin-latest` release
(`gh release upload plugin-latest … --clobber`). Zotero then offers the update
automatically.
