const { runTask } = require("../router/aiRouter");
const { parseJsonResponse } = require("../utils/parseJson");
const { protectLatex, restoreLatex, hasLeftoverToken } = require("../utils/protectLatex");

// Shared protect -> translate -> validate -> retry loop for any set of text
// fields (question + options + hint, or a dictionary term's explanation
// fields). Extracted from questionTranslator.js (2026-09-26) when AI
// Dictionary term translation needed the exact same math safety — see that
// file's history for the live incidents each check below exists for.

// Whole-call attempts before giving up on an item. The model is
// non-deterministic about token handling, so a fresh attempt (told exactly
// what went wrong last time) usually fixes it.
const MAX_ATTEMPTS = Number(process.env.TRANSLATION_MAX_ATTEMPTS) || 3;

// Thrown when every attempt produced output with broken math. `nonBlocking`
// tells createTranslationBatchJob.js this is a content problem specific to
// this one item (retrying the batch won't help), not a transient
// network/provider failure — so the row is saved as "failed" (students get
// the English fallback, never broken math) and the cursor moves on instead
// of re-hitting the same item forever.
class TranslationValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "TranslationValidationError";
    this.nonBlocking = true;
  }
}

const countOf = (text, pattern) => ((text || "").match(pattern) || []).length;

// Checked on the math-FREE text only (the model's raw output before
// restoreLatex vs. the protected English it was given) — every legitimate
// math region is a §MATHn§ token there, so any LaTeX syntax the output has
// beyond what the English prose already had is the model retyping math as
// raw text (found live 2026-09-25: "13.6 × 10^3 kg/m^3" with the \frac and
// its delimiters gone, rendering as a raw caret) or inventing it. Only
// ADDITIONS fail: some English sources carry a stray unbalanced "}\)" in
// prose that the model rightly drops.
const RAW_MATH_PATTERNS = {
  "a raw \\( or \\) delimiter": /\\[()]/g,
  "a raw \\[ or \\] delimiter": /\\[[\]]/g,
  "a raw $ delimiter": /\$/g,
  "a raw LaTeX command like \\frac": /\\[a-zA-Z]{2,}/g,
  "a raw ^ exponent": /\^[\d{(\-−]/g,
};

// Returns a list of human-readable problems (empty = valid). The messages
// are fed back into the retry prompt, so they're phrased for the model.
const validateField = ({ key, english, englishProtected, raw, restored }) => {
  const problems = [];
  const hasEnglish = english != null && String(english).trim() !== "";

  if (hasEnglish && (raw == null || String(raw).trim() === "")) {
    problems.push(`"${key}" was missing or empty in your output`);
    return problems;
  }
  if (!hasEnglish) return problems;

  if (restored.restoredCount !== restored.expectedCount) {
    problems.push(`"${key}" dropped ${restored.expectedCount - restored.restoredCount} of its §MATHn§ tokens`);
  }
  if (restored.duplicatedCount > 0) {
    problems.push(`"${key}" repeated a §MATHn§ token more than once`);
  }
  if (hasLeftoverToken(restored.text)) {
    problems.push(`"${key}" contains a §MATHn§ token that does not belong to that field (or a malformed one)`);
  }
  for (const [label, pattern] of Object.entries(RAW_MATH_PATTERNS)) {
    if (countOf(raw, pattern) > countOf(englishProtected, pattern)) {
      problems.push(`"${key}" contains ${label} outside the §MATHn§ tokens`);
    }
  }
  return problems;
};

// Translates `fields[fieldKeys...]` in one AI call per attempt.
// `buildPrompt({ protectedFields, tokensByField })` returns {system, prompt}
// for the caller's content type. Resolves to {translated, attempts,
// provider, model}; throws TranslationValidationError if every attempt
// broke the math.
const translateFields = async ({ fields, fieldKeys, buildPrompt, maxTokens }) => {
  // Numbered globally across fields (see protectLatex.js) so a token can
  // only ever be restored into the one field it came from.
  const protectedFields = {};
  const mathRegionsByField = {};
  const tokenStartByField = {};
  let nextTokenIndex = 0;
  for (const key of fieldKeys) {
    const { protectedText, mathRegions } = protectLatex(fields[key] ?? null, nextTokenIndex);
    // Some sources have literal tab/newline characters in their HTML
    // (whitespace when rendered). The model echoes them back as JSON "\t",
    // which parseJson.js deliberately keeps as a literal backslash-t (it
    // can't tell it from LaTeX's \theta) — students then saw "\tवेग\tयदि".
    // Math is already swapped out for tokens here, so this only touches prose.
    protectedFields[key] = protectedText == null ? protectedText : protectedText.replace(/[\t\r\n]+/g, " ");
    mathRegionsByField[key] = mathRegions;
    tokenStartByField[key] = nextTokenIndex;
    nextTokenIndex += mathRegions.length;
  }

  const tokensByField = Object.fromEntries(
    fieldKeys.map((key) => [key, mathRegionsByField[key].map((_, i) => `§MATH${tokenStartByField[key] + i}§`)])
  );
  const { system, prompt } = buildPrompt({ protectedFields, tokensByField });

  let lastProblems = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const retryNote = lastProblems.length
      ? `\n\nYour previous attempt was rejected because: ${lastProblems.join("; ")}. Every §MATHn§ token must appear exactly once, in the same field it was given in, copied character-for-character — never rewrite the math as plain text.`
      : "";

    const result = await runTask("translateContent", {
      system,
      prompt: prompt + retryNote,
      maxTokens,
      jsonMode: true,
      // Last attempt switches model family — see modelConfig.js translateContent.
      complexity: attempt === MAX_ATTEMPTS ? "complex" : "simple",
    });

    let parsed;
    try {
      parsed = parseJsonResponse(result.text);
    } catch (error) {
      lastProblems = ["your output was not valid JSON"];
      continue;
    }

    const translated = {};
    const problems = [];
    for (const key of fieldKeys) {
      const raw = parsed[key] == null ? null : String(parsed[key]);
      const restored = restoreLatex(raw, mathRegionsByField[key], tokenStartByField[key]);
      translated[key] = restored.text;
      problems.push(...validateField({ key, english: fields[key], englishProtected: protectedFields[key], raw, restored }));
    }

    if (problems.length === 0) {
      return { translated, attempts: attempt, provider: result.provider, model: result.model };
    }
    lastProblems = problems;
  }

  throw new TranslationValidationError(`math validation failed after ${MAX_ATTEMPTS} attempts: ${lastProblems.join("; ")}`);
};

module.exports = { translateFields, validateField, TranslationValidationError };
