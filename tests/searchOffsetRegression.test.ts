import test from "node:test";
import assert from "node:assert/strict";
import { ZoteroRepository } from "../src/zotero.js";

function makeFakeApi(total: number) {
  const items = Array.from({ length: total }, (_, i) => {
    const rank = total - i;
    return {
      itemKey: `item-${rank}`,
      itemType: "journalArticle",
      title: `Nitrogen dynamics ${rank}`,
      date: String(2000 + rank),
      abstractNote: "nitrogen canopy matching",
      publicationTitle: "Field Crops Research",
      creators: ["Yuan, Manman"],
      tags: ["nitrogen"]
    };
  });

  return {
    isAvailable: async () => true,
    getBaseUrl: async () => "http://127.0.0.1:23119/api",
    listCollections: async () => [],
    listItems: async () => [],
    countItemsInCollection: async () => 0,
    searchItems: async (_query: string, limit: number, _collectionKey?: string, offset = 0) =>
      items.slice(offset, offset + limit),
    listRecent: async () => [],
    listTags: async () => [],
    listItemChildren: async () => [],
    searchNotes: async () => [],
    listPdfAttachments: async () => [],
    getAttachmentByKey: async () => {
      throw new Error("not implemented");
    }
  };
}

test("searchItems respects offset/limit with API source", async () => {
  const repo = new ZoteroRepository({ apiClient: makeFakeApi(120) });
  const result = await repo.searchItems("nitrogen", 5, 10);
  assert.equal(result.length, 5);
  assert.equal(result[0]?.itemKey, "item-110");
  assert.equal(result[4]?.itemKey, "item-106");
});
