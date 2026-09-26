const prisma = require("../utils/prismaClient");
const logger = require("../utils/logger");
const { createGenericTranslationJob } = require("./createTranslationBatchJob");
const { translateDictionaryEntry, DICTIONARY_FIELDS } = require("../services/dictionaryTranslator");

const JOB_TYPE = "dictionaryTranslation:hi";

// 1 = first version (2026-09-26). Bump when dictionaryTranslationPrompt.js
// output changes meaningfully, same as createTranslationBatchJob.js's
// PROMPT_VERSION for questions.
const PROMPT_VERSION = 1;

// Only English entries that actually have content — "failed"/"pending"
// ones have nothing to translate yet.
const fetchDictionaryBatch = ({ afterId, limit }) =>
  prisma.ai_dictionary.findMany({
    where: { id: { gt: afterId }, status: "completed" },
    orderBy: { id: "asc" },
    take: limit,
  });

const processEntry = async (entry, language) => {
  const where = { dictionaryId_languageId: { dictionaryId: entry.id, languageId: language.id } };

  // Never overwrite a human correction — same rule as ai_dictionary itself.
  const existing = await prisma.ai_dictionary_translation.findUnique({ where, select: { manuallyEdited: true } });
  if (existing?.manuallyEdited) return { failed: false };

  try {
    const result = await translateDictionaryEntry({ language, entry });
    if (result.attempts > 1) {
      logger.info(`[${JOB_TYPE}] dictionary ${entry.id}: passed math validation on attempt ${result.attempts}`);
    }

    const data = {
      ...Object.fromEntries(DICTIONARY_FIELDS.map((key) => [key, result[key]])),
      status: "completed",
      failureReason: null,
      generatedByProvider: result.provider,
      generatedByModel: result.model,
      sourceHash: result.sourceHash,
      promptVersion: PROMPT_VERSION,
    };
    await prisma.ai_dictionary_translation.upsert({
      where,
      update: data,
      create: { dictionaryId: entry.id, languageId: language.id, ...data },
    });
    return { failed: false };
  } catch (error) {
    logger.warn(`[${JOB_TYPE}] translation failed for dictionary ${entry.id}: ${error.message}`);
    await prisma.ai_dictionary_translation
      .upsert({
        where,
        update: { status: "failed", failureReason: error.message },
        create: { dictionaryId: entry.id, languageId: language.id, status: "failed", failureReason: error.message },
      })
      .catch(() => {});
    return { failed: true, nonBlocking: !!error.nonBlocking };
  }
};

module.exports = createGenericTranslationJob({
  jobType: JOB_TYPE,
  languageId: 1,
  fetchBatch: fetchDictionaryBatch,
  processItem: processEntry,
  itemNoun: "dictionary term",
});
