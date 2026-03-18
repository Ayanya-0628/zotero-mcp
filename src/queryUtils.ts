export type ParsedNlIntent = {
  query: string;
  yearFrom?: number;
  yearTo?: number;
};

export function normalizeForMatch(input: string): string {
  return input.toLowerCase().replace(/\s+/g, " ").trim();
}

export function tokenizeClaim(claim: string): string[] {
  const parts = normalizeForMatch(claim)
    .split(/[^a-z0-9\u4e00-\u9fff]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return Array.from(new Set(parts)).slice(0, 12);
}

export function parseNaturalLanguageIntent(question: string): ParsedNlIntent {
  const text = question.trim();
  const years = Array.from(text.matchAll(/\b(19\d{2}|20\d{2}|21\d{2})\b/g)).map((m) => Number(m[1]));
  let yearFrom: number | undefined;
  let yearTo: number | undefined;
  if (years.length === 1) {
    yearFrom = years[0];
    yearTo = years[0];
  } else if (years.length >= 2) {
    yearFrom = Math.min(...years);
    yearTo = Math.max(...years);
  }

  const stripped = text
    .replace(/\b(19\d{2}|20\d{2}|21\d{2})\b/g, " ")
    .replace(/有关|相关|发表|文献|论文|查找|检索|帮我|一个|的/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const hasUsefulChars = /[a-z0-9\u4e00-\u9fff]{2,}/i.test(stripped) && !/^\?+$/.test(stripped);
  const query = hasUsefulChars ? stripped : text;

  return {
    query: query || text,
    yearFrom,
    yearTo
  };
}
