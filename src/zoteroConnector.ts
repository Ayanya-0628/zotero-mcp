import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_CONNECTOR_CANDIDATES = ["http://127.0.0.1:23119", "http://localhost:23119"];
const REQUEST_TIMEOUT_MS = 15000;

type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ImportStandalonePdfOptions = {
  title?: string;
  sessionID?: string;
};

export type ImportStandalonePdfResult = {
  canRecognize: boolean;
  status: number;
  endpoint: string;
  metadata: {
    sessionID: string;
    url: string;
    title: string;
  };
};

export type ConnectorTarget = {
  id: string;
  name: string;
  level: number;
  filesEditable: boolean;
  recent?: boolean;
};

export type GetSelectedCollectionResponse = {
  libraryID: number;
  libraryName: string;
  libraryEditable: boolean;
  filesEditable: boolean;
  editable: boolean;
  id: number | string;
  name: string;
  targets: ConnectorTarget[];
};

export type UpdateSessionResult = {
  status: number;
  bodyText: string;
};

export class ZoteroConnectorClient {
  private readonly fetchImpl: FetchLike;
  private readonly candidates: string[];
  private detectedBaseUrl: string | null = null;

  constructor(options?: { fetchImpl?: FetchLike; candidates?: string[] }) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.candidates = options?.candidates ?? DEFAULT_CONNECTOR_CANDIDATES;
  }

  async getBaseUrl(): Promise<string | null> {
    if (this.detectedBaseUrl) {
      return this.detectedBaseUrl;
    }

    for (const candidate of this.candidates) {
      const base = candidate.replace(/\/+$/, "");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await this.fetchImpl(`${base}/connector/ping`, {
          signal: controller.signal,
          headers: { "User-Agent": "zotero-local-mcp" }
        });
        if (response.ok) {
          this.detectedBaseUrl = base;
          return base;
        }
      } catch {
        // Try next candidate.
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }

  async importStandalonePdf(pdfPath: string, options?: ImportStandalonePdfOptions): Promise<ImportStandalonePdfResult> {
    const data = await fs.readFile(pdfPath);
    if (data.length < 4 || data.subarray(0, 4).toString("ascii") !== "%PDF") {
      throw new Error(`File does not look like a PDF: ${pdfPath}`);
    }

    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero connector server is not available. Start Zotero and enable local connector access.");
    }

    const metadata = {
      sessionID: options?.sessionID ?? `zotero-local-mcp-${Date.now()}`,
      url: pathToFileURL(pdfPath).href,
      title: options?.title ?? pdfPath.split(/[\\/]/).pop() ?? "paper.pdf"
    };
    const endpoint = `${base}/connector/saveStandaloneAttachment`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "User-Agent": "zotero-local-mcp",
          "Content-Type": "application/pdf",
          "X-Metadata": JSON.stringify(metadata)
        },
        body: data
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(`Zotero PDF import failed with HTTP ${response.status}: ${await response.text()}`);
    }

    const payload = (await response.json()) as { canRecognize?: boolean };
    return {
      canRecognize: payload.canRecognize === true,
      status: response.status,
      endpoint,
      metadata
    };
  }

  async getSelectedCollection(switchToReadableLibrary = false): Promise<GetSelectedCollectionResponse> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero connector server is not available.");
    }
    const endpoint = `${base}/connector/getSelectedCollection`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "User-Agent": "zotero-local-mcp",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ switchToReadableLibrary })
      });
      if (!response.ok) {
        throw new Error(
          `Zotero connector getSelectedCollection failed with HTTP ${response.status}: ${await response.text()}`
        );
      }
      return (await response.json()) as GetSelectedCollectionResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  async updateSession(
    sessionID: string,
    options: { target?: string; tags?: string; note?: string } = {}
  ): Promise<UpdateSessionResult> {
    const base = await this.getBaseUrl();
    if (!base) {
      throw new Error("Zotero connector server is not available.");
    }
    const endpoint = `${base}/connector/updateSession`;
    const body: Record<string, unknown> = { sessionID };
    if (options.target) body.target = options.target;
    if (options.tags !== undefined) body.tags = options.tags;
    if (options.note !== undefined) body.note = options.note;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "User-Agent": "zotero-local-mcp",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      });
      const bodyText = await response.text().catch(() => "");
      if (!response.ok) {
        throw new Error(
          `Zotero connector updateSession failed with HTTP ${response.status}: ${bodyText}`
        );
      }
      return { status: response.status, bodyText };
    } finally {
      clearTimeout(timer);
    }
  }
}
