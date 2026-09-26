const crypto = require("crypto");
const { buildDictionaryTranslationPrompt } = require("../prompts/dictionaryTranslationPrompt");
const { matchTerminology } = require("./hindiReferenceMatcher");
const { translateFields } = require("./fieldTranslator");

const DICTIONARY_FIELDS = ["term", "meaning", "simpleExplanation", "eli5", "detailedExplanation", "mnemonic", "realLifeExample"];

// Same staleness mechanism as questionTranslator.js's computeSourceHash
// (ai_dictionary_translation.sourceHash), over the English entry's fields
// in a fixed order.
const computeDictionarySourceHash = (entry) => {
  const concatenated = DICTIONARY_FIELDS.map((key) => entry[key] ?? "").join("\u0000");
  return crypto.createHash("sha256").update(concatenated, "utf8").digest("hex");
};

// ~1,800 English characters across 7 fields on average; Devanagari output
// costs noticeably more tokens than the English input, so this is set well
// above the question translator's 2000.
const MAX_TOKENS = 6000;

const translateDictionaryEntry = async ({ language, entry }) => {
  const fields = Object.fromEntries(DICTIONARY_FIELDS.map((key) => [key, entry[key] ?? null]));
  const isHindi = language.code === "hi";
  const matchedTerms = isHindi ? matchTerminology(DICTIONARY_FIELDS.map((k) => fields[k] ?? "").join(" ")) : [];

  const { translated, attempts, provider, model } = await translateFields({
    fields,
    fieldKeys: DICTIONARY_FIELDS,
    maxTokens: MAX_TOKENS,
    buildPrompt: ({ protectedFields, tokensByField }) =>
      buildDictionaryTranslationPrompt({ language, subject: entry.subject, fields: protectedFields, matchedTerms, tokensByField }),
  });

  return { ...translated, sourceHash: computeDictionarySourceHash(entry), attempts, provider, model };
};

module.exports = { translateDictionaryEntry, computeDictionarySourceHash, DICTIONARY_FIELDS };
