import fs from "node:fs/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const DEFAULT_MAX_PDF_MB = 120;

function resolveMaxPdfBytes(): number {
  const raw = process.env.MCP_MAX_PDF_MB;
  const parsed = raw ? Number(raw) : DEFAULT_MAX_PDF_MB;
  const safe = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PDF_MB;
  return Math.floor(safe * 1024 * 1024);
}

export type PdfPageText = {
  page: number;
  text: string;
  truncated: boolean;
};

export type PdfReadResult = {
  totalPages: number;
  startPage: number;
  endPage: number;
  pages: PdfPageText[];
};

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export async function readPdfPages(
  filePath: string,
  startPage: number,
  endPage: number,
  maxCharsPerPage: number
): Promise<PdfReadResult> {
  const stat = await fs.stat(filePath);
  const maxBytes = resolveMaxPdfBytes();
  if (stat.size > maxBytes) {
    throw new Error(
      `PDF too large to parse safely (${stat.size} bytes > ${maxBytes} bytes). ` +
        `Set MCP_MAX_PDF_MB to a higher value if needed.`
    );
  }

  const raw = await fs.readFile(filePath);
  const data = new Uint8Array(raw);
  const loadingTask = getDocument({ data });
  try {
    const doc = await loadingTask.promise;

    const clampedStart = Math.max(1, startPage);
    const clampedEnd = Math.min(doc.numPages, endPage);
    if (clampedStart > clampedEnd) {
      throw new Error(`Requested page range ${startPage}-${endPage} is outside the document (1-${doc.numPages}).`);
    }

    const pages: PdfPageText[] = [];
    for (let pageNum = clampedStart; pageNum <= clampedEnd; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const joined = cleanText(
        textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
      );

      const truncated = joined.length > maxCharsPerPage;
      pages.push({
        page: pageNum,
        text: truncated ? joined.slice(0, maxCharsPerPage) : joined,
        truncated
      });
    }

    return {
      totalPages: doc.numPages,
      startPage: clampedStart,
      endPage: clampedEnd,
      pages
    };
  } finally {
    await loadingTask.destroy();
  }
}
