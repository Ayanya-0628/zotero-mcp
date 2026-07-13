# Zotero Write Endpoint (companion plugin)

A tiny bootstrapped Zotero plugin that adds **write** HTTP endpoints to Zotero's
built-in server (port 23119). The official local API is read-only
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

`libraryID` defaults to the user library.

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
