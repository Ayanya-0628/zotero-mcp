# Zotero Local MCP 项目文档

> 本文件是**架构与设计说明**。工具的完整清单、参数与安装步骤见 `README.md`，本文不再逐条重复以免漂移。

## 1. 项目目标

`zotero-local-mcp` 是一个**本地优先**的 Zotero MCP 服务，针对正在运行的 Zotero 桌面端（`127.0.0.1:23119`，绝不走云端 `api.zotero.org`），提供：

- **读**：collection/条目元数据检索、标签/注释/笔记、自然语言检索、按论点找 PDF 证据
- **PDF**：直接读取本地 PDF 页文本（不落地 `.txt`）、本地 PDF 导入
- **写**：新增/更新/删除条目、管理 collection/标签/笔记/链接附件

设计原则：

- 读优先走本地 `/api`，不可用时回退 SQLite 只读查询
- **写不直改 `zotero.sqlite`**，而是走配套插件在 Zotero 进程内 `item.saveTx()`（安全、Zotero 开着即可用）
- 删除等破坏性工具带确认锁（`delete_item` 需 `confirm=true`）

## 2. 能力概览

工具分三组（详见 `README.md` 的 Tools 一节）：

- **搜索 / 读取**：`health_check`、`list_collections`、`list_items`、`search_items`、`search_by_doi`、`search_by_tag`、`ask_zotero_nl`、`get_recent`、`get_tags`、`get_item_children`、`get_annotations`、`notes`、`export_citations`、`list_items_missing_pdf`
- **PDF / 证据**：`read_pdf_pages`、`find_claim_evidence`、`import_pdf`（走 Connector 写 API）
- **写（需配套插件）**：`add_by_doi`、`add_item_manual`、`update_item`、`delete_item`、`add_to_collection`、`remove_from_collection`、`create_collection`、`add_tag`、`remove_tag`、`add_note_to_item`、`attach_url`

## 3. 架构说明

### 3.1 MCP 服务（`src/`）

- `src/index.ts`：MCP server 启动与工具注册、`zod` 参数校验、自然语言解析、引用格式化、证据片段去重
- `src/zoteroApi.ts`：Zotero Local API 客户端（地址自动探测、超时、重试窗口）
- `src/zotero.ts`：仓库层（Repository），API-first + SQLite fallback 的核心（检索、过滤、附件路径解析）
- `src/pdf.ts`：`pdfjs-dist` 读取 PDF 页文本
- `src/zoteroConnector.ts`：Zotero **Connector** 客户端，供 `import_pdf` 用（`/connector/*`：`saveStandaloneAttachment` + `updateSession` 归档，走官方保存协议，独立于写插件）
- `src/zoteroWrite.ts`：写客户端。**5 个写原语**（`createItem`/`createItemRaw`/`patchItem`/`deleteItem`/`createCollection`）转发到写插件的 `/zotero-write/*` 端点；含 Crossref → Zotero itemType 映射、abstract JATS 清理等

### 3.2 写后端：配套插件 `zotero-write-endpoint/`

Zotero 官方本地 API **只读**（`POST/PATCH/DELETE` → 405/501），所以写能力由一个轻量 bootstrap 插件提供：它在 Zotero 内置服务器上注册 `/zotero-write/*`，每次写都走 Zotero 自己的 `item.saveTx()`。兼容 Zotero 7/8/9，纯 JS 无需构建。

- 端点：`version` / `search` / `item-update` / `create-items`（含 note、linked-url attachment）/ `add-by-identifier` / `delete-items` / `create-collection`
- MCP 的写工具 → `zoteroWrite.ts` 原语 → 插件端点 → `saveTx()`
- **自动更新**：插件 `update_url` 指向本仓库 `plugin-latest` release 的 `update.json`；发新版只需改版本号、重打包、`gh release upload plugin-latest … --clobber`，Zotero 会自动提示更新
- 插件源码与发版/构建说明见 `zotero-write-endpoint/README.md`

> Zotero 9 坑：插件 `manifest.json` 必须含 `applications.zotero.update_url`，否则装时报泛化的"不兼容"（真实原因是 `update_url not provided`）。

## 4. 运行与配置

```bash
npm install
npm run build   # 编译到 dist/
npm start       # stdio MCP
```

环境变量：`ZOTERO_DATA_DIR`、`ZOTERO_DB_PATH`、`ZOTERO_STORAGE_DIR`、`ZOTERO_API_BASE_URL`、`MCP_DEBUG`、`MCP_MAX_PDF_MB`（详见 `README.md` 与 `.env.example`）。

写工具生效需**先装配套插件**（见 `README.md` 的 "Write support"）。

## 5. 典型使用

- **自然语言检索**：`ask_zotero_nl("找2024年发表的有关冠层光氮分布的文献")` — 自动抽年份 + 关键词检索
- **论点找证据**：`find_claim_evidence(claim, yearFrom?/yearTo?/authorIncludes?/collectionKey?, citationStyle=apa|gbt)`
- **按 DOI 补文献**：`search_by_doi` 去重 → `add_by_doi`（Crossref 抓元数据，`force=false` 默认前置去重）→ `add_to_collection` 归类
- **导入本地 PDF**：`import_pdf(pdfPath, collectionKey?)` — Connector 保存 + `updateSession` 归档，`autoDetectDoi` 扫前 2 页提 DOI 提升识别，`force=false` 前置去重

## 6. 已知限制

- 官方本地 API 写入只读（`POST/PATCH/DELETE` → 405/501）——本项目已用配套插件绕过；**未装插件时写工具会明确报错提示装插件**
- `import_pdf` 依赖 Zotero Connector，需保持 Zotero 打开且允许本机应用通信
- `search_items` 本质是检索，不等于严格全库统计
- 引文输出为实用化格式，非完整 CSL 引擎结果

## 7. 故障排查

- **写工具报"local API is read-only"**：装配套插件并重启 Zotero；确认 `http://127.0.0.1:23119/zotero-write/version` 有响应
- **检索为空**：先 `health_check`；API 不可用会自动回退 SQLite；放宽查询词
- **`import_pdf` 无效**：保持 Zotero 打开、允许本机应用通信、确认 `http://127.0.0.1:23119/connector/ping` 返回 "Zotero is running"
- **`find_claim_evidence` 慢**：调小 `maxPdfCandidates`/`pdfConcurrency`，必要时才调大 `MCP_MAX_PDF_MB`

## 8. 后续建议

- 补自动化测试（尤其 API/SQLite 双路径一致性、写工具经插件的往返）
- 写插件增删 endpoint 时同步更新 `zotero-write-endpoint/README.md` 与本文 3.2
- 增"去重视图"工具（按 DOI/title 合并重复条目）
