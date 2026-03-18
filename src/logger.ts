const DEBUG_ENABLED = /^(1|true|yes|on)$/i.test(process.env.MCP_DEBUG || "");

export function debugLog(scope: string, message: string, extra?: unknown): void {
  if (!DEBUG_ENABLED) return;
  if (extra === undefined) {
    console.error(`[zotero-local-mcp][${scope}] ${message}`);
    return;
  }
  console.error(`[zotero-local-mcp][${scope}] ${message}`, extra);
}

export function isDebugEnabled(): boolean {
  return DEBUG_ENABLED;
}
