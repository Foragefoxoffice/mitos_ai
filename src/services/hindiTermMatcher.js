// Step 1 of Hindi keyword mapping (2026-09-26): find where a keyword
// appears in a translated question's visible text WITHOUT any AI call.
// Returns the exact original substring so the app can highlight it
// verbatim. Step 2 (AI) only sees what this can't find.
//
// Measured before building (4,000 random question-keyword pairs): exact
// whole-word 75.9%, inflected 2.8%, not found 20.7% — mostly spelling
// variants (पारितन्त्र vs पारितंत्र) and rephrasings, which is what the
// normalized pass and step 2 are for.

// Math spans — same 4 delimiter forms as protectLatex.js / the app's
// highlightTerms.js. Text inside them must never be highlighted (a span
// injected into TeX source breaks MathJax rendering).
const MATH_SPAN_PATTERN = /(\$\$[\s\S]*?\$\$|\$[^$\n]*?\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])/g;

// Devanagari letters/marks (excluding the danda punctuation U+0964/5) plus
// ASCII word characters. JS \b only understands [A-Za-z0-9_], so it treats
// every Devanagari letter as a boundary and can't be used here.
const WORD_CHAR = /[ऀ-ॣ०-ॿ\w]/;

const isBoundary = (text, index) => index < 0 || index >= text.length || !WORD_CHAR.test(text[index]);

// Visible text runs of an HTML field: outside tags and outside math.
// A highlight must fit inside one run, so matching is done per run.
const visibleRuns = (html) => {
  if (!html) return [];
  const runs = [];
  for (const part of String(html).split(/(<[^>]+>)/g)) {
    if (part.startsWith("<")) continue;
    part.split(MATH_SPAN_PATTERN).forEach((segment, i) => {
      if (i % 2 === 0 && segment.trim()) runs.push(segment.replace(/&nbsp;/g, " "));
    });
  }
  return runs;
};

// Spelling normalization, keeping a map back to original positions:
// - nukta (़) dropped, chandrabindu (ँ) -> anusvara (ं)
// - nasal consonant + virama before a consonant -> anusvara
//   (पारितन्त्र -> पारितंत्र, सम्बन्ध -> संबंध)
// - ZWJ/ZWNJ dropped
const normalizeWithMap = (text) => {
  let out = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "़" || ch === "‌" || ch === "‍") continue;
    if (ch === "ँ") {
      out += "ं";
      map.push(i);
      continue;
    }
    if ("ङञणनम".includes(ch) && text[i + 1] === "्" && /[क-ह]/.test(text[i + 2] || "")) {
      out += "ं";
      map.push(i);
      i++; // skip the virama; the following consonant is emitted normally
      continue;
    }
    out += ch;
    map.push(i);
  }
  return { text: out, map };
};
const normalize = (text) => normalizeWithMap(text).text;

// Common Hindi plural/oblique endings, plus the English-loanword plural
// ("टेरिडोफाइट्स"). Deliberately a fixed list — open-ended suffix matching
// would turn "आवेश" (charge) into "आवेशित" (charged) and similar.
const inflections = (term) => {
  const words = term.split(" ");
  const last = words[words.length - 1];
  const head = words.slice(0, -1).join(" ");
  const forms = new Set();
  const add = (w) => forms.add(head ? `${head} ${w}` : w);

  ["ों", "ओं", "ें", "एँ", "ए", "े", "्स", "स"].forEach((suffix) => add(last + suffix));
  if (last.endsWith("ी")) {
    const stem = last.slice(0, -1);
    ["ियों", "ियाँ", "िया"].forEach((suffix) => add(stem + suffix));
  }
  if (last.endsWith("ा")) {
    const stem = last.slice(0, -1);
    ["े", "ों", "ाओं", "ाएँ"].forEach((suffix) => add(stem + suffix));
  }
  if (last.endsWith("ि")) add(`${last.slice(0, -1)}ियों`);
  forms.delete(term);
  return [...forms];
};

// First whole-word occurrence of `needle` in `haystack`, or -1.
const findWholeWord = (haystack, needle, { caseInsensitive = false } = {}) => {
  if (!needle) return -1;
  const h = caseInsensitive ? haystack.toLowerCase() : haystack;
  const n = caseInsensitive ? needle.toLowerCase() : needle;
  let from = 0;
  while (from <= h.length) {
    const index = h.indexOf(n, from);
    if (index === -1) return -1;
    if (isBoundary(h, index - 1) && isBoundary(h, index + n.length)) return index;
    from = index + 1;
  }
  return -1;
};

// Whole-word match after spelling normalization of both sides; returns the
// ORIGINAL (un-normalized) span of `run`, or null.
const findNormalized = (run, needle) => {
  const { text: normRun, map } = normalizeWithMap(run);
  const normNeedle = normalize(needle);
  const i = findWholeWord(normRun, normNeedle);
  if (i === -1) return null;
  const lastNorm = i + normNeedle.length - 1;
  // Original span runs up to (not including) the next normalized char's
  // original index — this also swallows any dropped nukta/ZWJ at the end.
  const end = lastNorm + 1 < map.length ? map[lastNorm + 1] : run.length;
  return run.slice(map[i], end).trim() || null;
};

// candidates: Hindi strings to look for, most preferred first (the
// dictionary's translated term, then real-paper glossary term/alternates).
// englishForms: the keyword exactly as cased in the question's ENGLISH text
// (see englishFormsOf) — some stay in English/Latin script in Hindi text.
// Returns { surfaceText, matchMethod } or { surfaceText: null, matchMethod: "unmatched" }.
const matchTermInFields = ({ fields, candidates, englishForms = [] }) => {
  const runs = fields.flatMap(visibleRuns);
  const uniqueCandidates = [...new Set(candidates.map((c) => (c || "").trim()).filter(Boolean))];

  const passes = [
    // 1. exact whole word
    (run) => {
      for (const c of uniqueCandidates) {
        const i = findWholeWord(run, c);
        if (i !== -1) return { surfaceText: run.slice(i, i + c.length), matchMethod: "exact" };
      }
      return null;
    },
    // 2. spelling-normalized whole word, mapped back to the original text
    (run) => {
      for (const c of uniqueCandidates) {
        const surfaceText = findNormalized(run, c);
        if (surfaceText) return { surfaceText, matchMethod: "normalized" };
      }
      return null;
    },
    // 3. fixed-list inflected forms (exact, then spelling-normalized)
    (run) => {
      for (const c of uniqueCandidates) {
        for (const form of inflections(c)) {
          const i = findWholeWord(run, form);
          if (i !== -1) return { surfaceText: run.slice(i, i + form.length), matchMethod: "inflected" };
          const surfaceText = findNormalized(run, form);
          if (surfaceText) return { surfaceText, matchMethod: "inflected" };
        }
      }
      return null;
    },
    // 4. keyword left in English/Latin script (ATP, DNA, pH ...). Case-
    // SENSITIVE, using the exact casing the keyword has in this question's
    // English text: a case-insensitive pass matched "nm" (nanometre) to
    // "Nm" (newton-metre) in the first run.
    (run) => {
      for (const form of englishForms) {
        const i = findWholeWord(run, form);
        if (i !== -1) return { surfaceText: run.slice(i, i + form.length), matchMethod: "english" };
      }
      return null;
    },
  ];

  for (const pass of passes) {
    for (const run of runs) {
      const hit = pass(run);
      if (hit && hit.surfaceText) return hit;
    }
  }
  return { surfaceText: null, matchMethod: "unmatched" };
};

// Every distinct casing of `term` as a whole word in the English fields'
// visible text ("DNA", "pH", "Nm") — empty if it only occurs in math or not
// at all.
const englishFormsOf = (englishFields, term) => {
  const forms = new Set();
  for (const run of englishFields.flatMap(visibleRuns)) {
    const lower = run.toLowerCase();
    const needle = term.toLowerCase();
    let from = 0;
    while (from <= lower.length) {
      const index = lower.indexOf(needle, from);
      if (index === -1) break;
      if (isBoundary(lower, index - 1) && isBoundary(lower, index + needle.length)) forms.add(run.slice(index, index + needle.length));
      from = index + 1;
    }
  }
  return [...forms];
};

module.exports = { matchTermInFields, englishFormsOf, visibleRuns, normalize, inflections, findWholeWord };
