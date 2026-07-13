import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZoteroConnectorClient } from "../src/zoteroConnector.js";

test("importStandalonePdf posts PDF bytes to Zotero connector", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-connector-"));
  const pdfPath = path.join(dir, "paper.pdf");
  await fs.writeFile(pdfPath, Buffer.from("%PDF-1.7\nbody"));

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const textUrl = typeof url === "string" ? url : url.toString();
    calls.push({ url: textUrl, init });
    if (textUrl.endsWith("/connector/ping")) {
      return new Response("<html>Zotero is running</html>", { status: 200 });
    }
    if (textUrl.endsWith("/connector/saveStandaloneAttachment")) {
      return new Response(JSON.stringify({ canRecognize: true }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  };

  const client = new ZoteroConnectorClient({ fetchImpl, candidates: ["http://zotero.local"] });
  const result = await client.importStandalonePdf(pdfPath, { title: "paper.pdf", sessionID: "test-session" });

  assert.equal(result.canRecognize, true);
  const saveCall = calls.find((c) => c.url === "http://zotero.local/connector/saveStandaloneAttachment");
  assert.ok(saveCall);
  assert.equal(saveCall.init?.method, "POST");
  assert.equal((saveCall.init?.headers as Record<string, string>)["Content-Type"], "application/pdf");
  const metadata = JSON.parse((saveCall.init?.headers as Record<string, string>)["X-Metadata"]);
  assert.equal(metadata.sessionID, "test-session");
  assert.equal(metadata.title, "paper.pdf");
  assert.match(metadata.url, /^file:\/\//);
  assert.ok(saveCall.init?.body instanceof Uint8Array);
});

test("importStandalonePdf rejects files that are not PDFs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zotero-connector-"));
  const txtPath = path.join(dir, "paper.txt");
  await fs.writeFile(txtPath, "not a pdf");

  const client = new ZoteroConnectorClient({
    fetchImpl: async () => new Response("should not be called", { status: 500 }),
    candidates: ["http://zotero.local"]
  });

  await assert.rejects(
    () => client.importStandalonePdf(txtPath),
    /does not look like a PDF/
  );
});
