// AI Dictionary term translation (2026-09-26) — one AI call translates a
// term's display name plus all six explanation fields, mirroring
// translationPrompt.js for questions. Math is swapped for §MATHn§ tokens
// before this prompt is built and validated/restored afterwards
// (fieldTranslator.js), so this prompt only has to say "leave the tokens
// alone".
//
// `matchedTerms`: the subset of the real-NEET-paper Hindi glossary
// (hindiReferenceMatcher.js) that appears in this entry — the same
// glossary the question translations use, so a keyword's Hindi name
// matches the word students see in the translated question (e.g.
// "pressure" -> "दाब" in both places).
const buildDictionaryTranslationPrompt = ({ language, subject, fields, matchedTerms, tokensByField }) => {
  const fieldLines = Object.entries(fields)
    .filter(([, value]) => value != null)
    .map(([key, value]) => `"${key}": ${JSON.stringify(value)}`);

  const termLines = (matchedTerms || [])
    .map((t) => `"${t.english}" -> "${t.hindi}"${t.alternates?.length ? ` (also acceptable: ${t.alternates.join(", ")})` : ""}`)
    .join("\n");

  const tokenEntries = Object.entries(tokensByField || {}).filter(([, tokens]) => tokens.length > 0);
  const tokenManifest =
    tokenEntries.length > 0
      ? `\n\nPlaceholder tokens each field must contain (each exactly once, no others; fields not listed must contain none):\n${tokenEntries.map(([key, tokens]) => `${key}: ${tokens.join(" ")}`).join("\n")}`
      : "\n\nThis entry has no §MATHn§ tokens — your output must not contain any.";

  return {
    system: [
      `You translate entries of an AI study dictionary for NEET (Indian medical entrance exam) students from English into ${language.name} (${language.nativeName}). Each entry explains one ${subject && subject !== "general" ? subject : "science"} keyword at several levels.`,
      `"term" is the keyword's display name: give the standard ${language.name} term used in NCERT textbooks and real NEET ${language.name} papers (a word or short phrase, no explanation, no English in brackets). If a standard ${language.name} term doesn't exist and students use the English/scientific name (e.g. a chemical name or symbol), write that name in the form a ${language.name} NEET paper would.`,
      `"meaning" and "detailedExplanation": precise scientific register, the way an NCERT ${language.name} textbook would say it. "simpleExplanation": clear everyday ${language.name}. "eli5": very simple, friendly conversational ${language.name} a child would follow. "realLifeExample": natural ${language.name}, adapting the example to an Indian setting only if the original wouldn't make sense otherwise.`,
      `"mnemonic": English memory tricks (alliteration, acronyms, rhymes) don't survive literal translation — write a natural ${language.name} memory aid that carries the same idea; keep an English acronym only if it spells standard scientific terms students must remember in English anyway.`,
      `Some text is replaced with placeholder tokens like §MATH0§, §MATH1§ — they stand for formulas and equations. NEVER translate, alter, remove, reorder or duplicate them: copy each one verbatim, exactly once, in the same field, at the natural position in the ${language.name} sentence. Never create a new token yourself; plain numbers, units, element symbols and chemical formulas that are not tokens are copied as normal text.`,
      termLines
        ? `These terms have an established translation in real NEET ${language.name} papers — use them for consistency with the exam and the translated questions:\n${termLines}`
        : null,
      "Return ONLY a JSON object — no markdown, no commentary — with exactly the keys you were given.",
    ]
      .filter(Boolean)
      .join(" "),
    prompt: `Translate this dictionary entry:\n{\n  ${fieldLines.join(",\n  ")}\n}${tokenManifest}`,
  };
};

module.exports = { buildDictionaryTranslationPrompt };
