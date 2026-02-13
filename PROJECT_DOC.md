# Zotero Local MCP 项目文档

## 1. 项目目标

`zotero-local-mcp` 是一个本地只读优先的 Zotero MCP 服务，用于：

- 读取 Zotero collection（文件夹）与条目元数据
- 直接读取本地 PDF 页面文本（不落地 `.txt`）
- 用自然语言在库内检索文献
- 根据论点提取候选文献与证据片段

设计原则：

- 优先走本地 Zotero API（`http://127.0.0.1:23119/api` / `http://localhost:23119/api`）
- API 不可用时自动回退 SQLite 只读查询
- 工具默认为只读（删除等写操作不通过 MCP 常规工具开放）

## 2. 当前能力

主要 MCP 工具：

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

## 3. 架构说明

- `src/index.ts`
  - MCP server 启动与工具注册
  - 参数校验（`zod`）
  - 自然语言解析、引用格式化、证据片段去重逻辑
- `src/zoteroApi.ts`
  - Zotero Local API 客户端
  - API 地址自动探测、超时控制、重试窗口
- `src/zotero.ts`
  - 仓库层（Repository）
  - API-first + SQLite fallback 的核心实现
  - 检索、过滤、附件路径解析等
- `src/pdf.ts`
  - `pdfjs-dist` 读取 PDF 页文本

## 4. 运行与配置

### 4.1 环境要求

- Node.js >= 20
- 本地 Zotero 数据目录（默认 `%USERPROFILE%\\Zotero`）

### 4.2 安装与构建

```bash
npm install
npm run check
npm run build
```

### 4.3 启动

```bash
npm start
```

### 4.4 环境变量

- `ZOTERO_DATA_DIR`
- `ZOTERO_DB_PATH`（可选）
- `ZOTERO_STORAGE_DIR`（可选）
- `ZOTERO_API_BASE_URL`（可选，默认自动探测）

## 5. 典型使用方式

### 5.1 自然语言检索

示例：

- `找2024年发表的有关冠层光氮分布的文献`

说明：

- 自动抽取年份区间
- 结合关键词做库内检索

### 5.2 论点找证据

用 `find_claim_evidence`：

- 输入 `claim`
- 可带 `yearFrom/yearTo/authorIncludes/collectionKey`
- 可选 `citationStyle`（`apa` / `gbt`）
- 返回排序后的候选文献与 PDF 证据片段

### 5.3 文件夹内计数

先 `list_collections` 获取 `collectionKey`，再调用：

- `count_items_in_collection`

## 6. 已修复的关键问题（本轮）

- 修复 API 模式下 `collectionKey` 过滤失效
- 增加 API 请求超时（避免长时间卡住）
- API 探测由“一次失败永久失效”改为周期重试
- 修正 PDF 误判逻辑（避免把非 PDF 当 PDF）
- PDF 读取后释放任务资源

## 7. 已知限制

- 本地 API 在部分环境不支持写删除（`DELETE` 可能返回 `501`）
- Zotero 打开时，直接写 SQLite 可能 `SQLITE_BUSY`
- `search_items` 本质是检索，不等于严格全库统计
- 引文格式目前是实用化输出，非完整 CSL 引擎结果

## 8. 故障排查

### 8.1 检索结果异常少/为空

- 先执行 `health_check`
- 确认 API 是否可用；若不可用将自动回退 SQLite
- 放宽查询词（先英文关键词，再加过滤）

### 8.2 速度慢

- 减小 `find_claim_evidence` 的 `maxPdfCandidates`
- 降低 `pagesPerPdf`
- 调整 `pdfConcurrency`

### 8.3 统计结果不一致

- 区分“检索结果数”和“严格计数”
- 严格计数优先使用集合计数接口或专门统计脚本

## 9. 后续建议

- 增加自动化测试（尤其 API/SQLite 双路径一致性）
- 为自然语言解析增加 `collectionKey` 语义识别
- 增加“去重视图”工具（按 DOI/title 合并重复条目）
