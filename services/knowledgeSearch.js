const repo = require("../repositories/knowledgeRepo");

const CHUNK_LENGTH = 900;
const CHUNK_OVERLAP = 120;
const MAX_RESULTS = 4;
const WORD_PATTERN = /[a-z0-9]+(?:[.-][a-z0-9]+)*/g;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stopWords = new Set([
  "the", "and", "for", "about", "what", "when", "which", "with", "please", "compare",
  "请问", "请", "介绍", "回答", "知识库", "文件", "如何", "什么", "哪些", "告诉", "一下",
  "根据", "资料", "里的", "以及", "可以", "是否", "一个", "还有",
]);

function normalize(text) {
  return text.normalize("NFKC").toLowerCase();
}

function queryTerms(query) {
  const normalized = normalize(query.slice(0, 600));
  const terms = new Map();
  for (const word of normalized.match(WORD_PATTERN) || []) {
    if (word.length > 1 && !stopWords.has(word)) {
      terms.set(word, /[a-z]\d|\d[a-z]/.test(word) ? 5 : 2);
    }
  }
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (!isWordLike || stopWords.has(segment) || !/^\p{Script=Han}{2,}$/u.test(segment)) continue;
    terms.set(segment, 3);
    const characters = [...segment];
    for (let index = 0; index < characters.length - 1; index += 1) {
      const bigram = characters[index] + characters[index + 1];
      if (!terms.has(bigram) && !stopWords.has(bigram)) terms.set(bigram, 1);
    }
  }
  return [...terms]
    .sort(([, left], [, right]) => right - left)
    .slice(0, 32)
    .map(([value, weight]) => ({ value, weight, han: /\p{Script=Han}/u.test(value) }));
}

function splitText(text) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_LENGTH, text.length);
    if (end < text.length) {
      const paragraphEnd = text.lastIndexOf("\n", end - 1) + 1;
      if (paragraphEnd > start + CHUNK_LENGTH / 2) end = paragraphEnd;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= text.length) break;
    start = end - CHUNK_OVERLAP;
  }
  return chunks;
}

function rankSources(sources, query) {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const candidates = sources.flatMap(source => splitText(source.content).map((text, index) => {
    const normalized = normalize(text);
    const words = new Set(normalized.match(WORD_PATTERN));
    const matches = terms.filter(term => term.han ? normalized.includes(term.value) : words.has(term.value));
    return { source, text, index, matches };
  }));
  const frequencies = new Map();
  for (const { matches } of candidates) {
    for (const { value } of matches) frequencies.set(value, (frequencies.get(value) || 0) + 1);
  }
  const ranked = candidates
    .filter(({ matches }) => matches.reduce((total, term) => total + term.weight, 0) >= 2)
    .map(candidate => ({
      ...candidate,
      score: candidate.matches.reduce((score, { value, weight }) =>
        score + weight * Math.log1p((candidates.length + 1) / frequencies.get(value)), 0),
    }))
    .sort((left, right) => right.score - left.score);
  const results = [];
  for (const candidate of ranked) {
    if (candidate.score < ranked[0].score / 3) break;
    if (results.some(item => item.source.id === candidate.source.id &&
      Math.abs(item.index - candidate.index) <= 1 &&
      candidate.matches.every(term => item.matches.includes(term)))) continue;
    results.push(candidate);
    if (results.length === MAX_RESULTS) break;
  }
  return results;
}

async function retrieveContext(userId, query) {
  const sources = await repo.listForSearch(userId);
  const results = rankSources(sources, query);
  if (!results.length) {
    return { mode: "direct_chat", contextText: "", meta: { reason: sources.length ? "empty_context" : "empty_knowledge" } };
  }
  const citations = results.map(({ source }, index) => ({ number: index + 1, name: source.name, url: source.url }));
  return {
    mode: "local_rag",
    contextText: JSON.stringify(results.map(({ text }, index) => ({
      number: index + 1,
      source: citations[index].name,
      excerpt: text,
    }))),
    meta: { sources: citations },
  };
}

module.exports = { retrieveContext };
