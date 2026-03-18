import test from "node:test";
import assert from "node:assert/strict";
import { parseNaturalLanguageIntent } from "../src/queryUtils.js";

test("parseNaturalLanguageIntent parses single year and strips boilerplate words", () => {
  const parsed = parseNaturalLanguageIntent("找2024年发表的有关冠层光氮分布的文献");
  assert.equal(parsed.yearFrom, 2024);
  assert.equal(parsed.yearTo, 2024);
  assert.ok(parsed.query.includes("冠层光氮分布"));
});

test("parseNaturalLanguageIntent parses year ranges", () => {
  const parsed = parseNaturalLanguageIntent("帮我检索2019到2023年水稻氮效率论文");
  assert.equal(parsed.yearFrom, 2019);
  assert.equal(parsed.yearTo, 2023);
  assert.ok(parsed.query.includes("水稻氮效率"));
});
