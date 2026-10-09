const prisma = require("../utils/prismaClient");
const logger = require("../utils/logger");
const { createGenericTranslationJob } = require("./createTranslationBatchJob");
const { translateDictionaryEntry, DICTIONARY_FIELDS } = require("../services/dictionaryTranslator");

const JOB_TYPE = "dictionaryTranslation:hi";

// 1 = first version (2026-09-26). Bump when dictionaryTranslationPrompt.js
// output changes meaningfully, same as createTranslationBatchJob.js's
// PROMPT_VERSION for questions.
const PROMPT_VERSION = 1;

// Most-used keywords first (2026-10-09, limited credit): always the
// untranslated entries linked to the most questions, so every dollar
// covers the most in-text highlights and the run can stop anywhere —
// 2,656 keywords alone cover 60% of all question links. `afterId` is
// ignored: "not yet translated" is the progress marker, so the job
// cursor is informational only. Skips rows that already failed math
// validation 3× (retrying would fail again; students get English).
// Only English entries that actually have content are candidates.
const fetchDictionaryBatch = async ({ limit }) => {
  const ranked = await prisma.$queryRaw`
    SELECT d.id
    FROM ai_dictionary d
    LEFT JOIN ai_dictionary_mapping m ON m.dictionaryId = d.id
    WHERE d.status = 'completed'
      AND NOT EXISTS (
        SELECT 1 FROM ai_dictionary_translation t
        WHERE t.dictionaryId = d.id AND t.languageId = 1
          AND (t.status = 'completed' OR t.failureReason LIKE 'math validation%')
      )
    GROUP BY d.id
    ORDER BY COUNT(m.id) DESC, d.id ASC
    LIMIT ${limit}`;
  if (ranked.length === 0) return [];

  const ids = ranked.map((r) => r.id);
  const entries = await prisma.ai_dictionary.findMany({ where: { id: { in: ids } } });
  const byId = new Map(entries.map((e) => [e.id, e]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
};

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
