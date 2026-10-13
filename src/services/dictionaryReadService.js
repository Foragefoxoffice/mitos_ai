const prisma = require("../utils/prismaClient");

// Student-facing AI Dictionary reads, language-aware (2026-10-13). Same
// contract as before: never triggers generation; anything not generated
// yet is simply absent and the client falls back to English.

const EXPLANATION_FIELDS = ["meaning", "simpleExplanation", "eli5", "detailedExplanation", "mnemonic", "realLifeExample"];

// English (lang missing/"en"): [{id, term}] — unchanged shape.
// Other languages: [{id, term, match}] where `match` is the exact text the
// TRANSLATED question uses for that keyword (ai_dictionary_mapping_
// translation.surfaceText — an inflected form, spelling variant or the
// English-script term). Keywords not found in the translated text are left
// out: there's nothing in the Hindi text to highlight for them.
const getTermsForQuestion = async ({ questionId, source, lang }) => {
  const language = lang && lang !== "en" ? await prisma.ai_language.findUnique({ where: { code: lang } }) : null;

  if (!language) {
    const mappings = await prisma.ai_dictionary_mapping.findMany({
      where: { questionId, source, dictionary: { status: "completed" } },
      select: { dictionary: { select: { id: true, term: true } } },
    });
    return mappings.map((m) => m.dictionary);
  }

  const mappings = await prisma.ai_dictionary_mapping.findMany({
    where: { questionId, source, dictionary: { status: "completed" } },
    select: {
      dictionary: { select: { id: true, term: true } },
      translations: { where: { languageId: language.id, surfaceText: { not: null } }, select: { surfaceText: true } },
    },
  });
  return mappings
    .filter((m) => m.translations.length > 0)
    .map((m) => ({ id: m.dictionary.id, term: m.dictionary.term, match: m.translations[0].surfaceText }));
};

// One entry by dictionary id (exact — unlike the legacy by-term lookup,
// which can pick another subject's entry for shared words like
// "pressure"). With a language, translated fields replace the English ones
// when a completed translation exists; otherwise English is returned and
// `language` says "en" so the client can label it honestly.
const getExplanationById = async ({ id, lang }) => {
  const entry = await prisma.ai_dictionary.findFirst({ where: { id, status: "completed" } });
  if (!entry) return null;

  const english = {
    id: entry.id,
    term: entry.term,
    englishTerm: entry.term,
    language: "en",
    ...Object.fromEntries(EXPLANATION_FIELDS.map((f) => [f, entry[f]])),
  };
  if (!lang || lang === "en") return english;

  const translation = await prisma.ai_dictionary_translation.findFirst({
    where: { dictionaryId: id, status: "completed", language: { code: lang } },
  });
  if (!translation) return english;

  return {
    ...english,
    term: translation.term || entry.term,
    language: lang,
    // Per field, so one empty translated field can't blank out content.
    ...Object.fromEntries(EXPLANATION_FIELDS.map((f) => [f, translation[f] || entry[f]])),
  };
};

module.exports = { getTermsForQuestion, getExplanationById };
