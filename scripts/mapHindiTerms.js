// Step 1 of Hindi keyword mapping: for every translated question, find
// each linked keyword in the Hindi text with hindiTermMatcher.js (no AI)
// and store the result in ai_dictionary_mapping_translation.
//
// Safe to re-run any time (idempotent): keywords with no Hindi name yet are
// skipped (no row), so re-running after more of the AI Dictionary gets
// translated fills them in. Never overwrites a step-2 AI result ("ai" /
// "absent") unless the Hindi question itself changed since.
//
// Uses its own direct MySQL connections (bulk upserts; 925k mappings would
// be far too slow row-by-row through the HTTP API) and always closes them —
// see the 2026-08-30 zombie-connection incident in project notes. Doesn't
// touch ai_job, so it can't race a running batch job.
//
// Usage: node scripts/mapHindiTerms.js [practice|test_series|all]
require("dotenv").config();
const crypto = require("crypto");
const mysql = require("mysql2/promise");
const terminology = require("../src/data/hindiTerminology.json");
const { matchTermInFields, englishFormsOf } = require("../src/services/hindiTermMatcher");

const LANGUAGE_ID = 1;
const PAGE_SIZE = 500;
const FIELDS = ["question", "optionA", "optionB", "optionC", "optionD", "hint"];
const KEEP_IF_UNCHANGED = new Set(["ai", "absent"]);

const glossary = new Map(terminology.map((t) => [t.english.toLowerCase(), [t.hindi, ...(t.alternates || [])]]));

const hashQuestion = (row) =>
  crypto.createHash("sha256").update(FIELDS.map((f) => row[f] ?? "").join("\u0000"), "utf8").digest("hex");

const CORE_TABLE = { practice: "question", test_series: "testseriesquestionbank" };

const runSource = async (db, core, source) => {
  const stats = { questions: 0, mappings: 0, skippedNoHindiTerm: 0, keptAiResult: 0 };
  let afterId = 0;

  while (true) {
    const [questions] = await db.query(
      `SELECT questionId, ${FIELDS.join(", ")} FROM ai_question_translation
       WHERE languageId = ? AND source = ? AND status = 'completed' AND questionId > ?
       ORDER BY questionId LIMIT ?`,
      [LANGUAGE_ID, source, afterId, PAGE_SIZE]
    );
    if (questions.length === 0) break;
    afterId = questions[questions.length - 1].questionId;

    const ids = questions.map((q) => q.questionId);
    const [mappings] = await db.query(
      `SELECT m.id, m.questionId, d.term AS englishTerm, t.term AS hindiTerm, mt.matchMethod AS existingMethod, mt.questionHash AS existingHash
       FROM ai_dictionary_mapping m
       JOIN ai_dictionary d ON d.id = m.dictionaryId AND d.status = 'completed'
       LEFT JOIN ai_dictionary_translation t ON t.dictionaryId = d.id AND t.languageId = ? AND t.status = 'completed'
       LEFT JOIN ai_dictionary_mapping_translation mt ON mt.mappingId = m.id AND mt.languageId = ?
       WHERE m.source = ? AND m.questionId IN (?)`,
      [LANGUAGE_ID, LANGUAGE_ID, source, ids]
    );

    // English text (read-only core DB) — only for the exact casing of
    // keywords that stay in Latin script (see hindiTermMatcher.js pass 4).
    const [englishRows] = await core.query(`SELECT id, ${FIELDS.join(", ")} FROM ${CORE_TABLE[source]} WHERE id IN (?)`, [ids]);
    const english = new Map(englishRows.map((e) => [e.id, FIELDS.map((f) => e[f])]));

    const byQuestion = new Map(questions.map((q) => [q.questionId, { row: q, hash: hashQuestion(q) }]));
    const now = new Date();
    const values = [];

    for (const m of mappings) {
      const { row, hash } = byQuestion.get(m.questionId);
      const candidates = [m.hindiTerm, ...(glossary.get(m.englishTerm.toLowerCase()) || [])].filter(Boolean);
      const englishForms = englishFormsOf(english.get(m.questionId) || [], m.englishTerm);
      const result = matchTermInFields({ fields: FIELDS.map((f) => row[f]), candidates, englishForms });

      if (!result.surfaceText && candidates.length === 0) {
        stats.skippedNoHindiTerm++;
        continue;
      }
      if (!result.surfaceText && KEEP_IF_UNCHANGED.has(m.existingMethod) && m.existingHash === hash) {
        stats.keptAiResult++;
        continue;
      }
      stats[result.matchMethod] = (stats[result.matchMethod] || 0) + 1;
      values.push([m.id, LANGUAGE_ID, result.surfaceText, result.matchMethod, hash, now, now]);
    }

    if (values.length > 0) {
      await db.query(
        `INSERT INTO ai_dictionary_mapping_translation (mappingId, languageId, surfaceText, matchMethod, questionHash, createdAt, updatedAt)
         VALUES ?
         ON DUPLICATE KEY UPDATE surfaceText = VALUES(surfaceText), matchMethod = VALUES(matchMethod),
           questionHash = VALUES(questionHash), updatedAt = VALUES(updatedAt)`,
        [values]
      );
    }
    stats.questions += questions.length;
    stats.mappings += mappings.length;
    process.stdout.write(`\r[${source}] questions ${stats.questions} (up to id ${afterId})`);
  }
  process.stdout.write("\n");
  return stats;
};

(async () => {
  const which = process.argv[2] || "all";
  const sources = which === "all" ? ["practice", "test_series"] : [which];
  const db = await mysql.createConnection(process.env.DATABASE_URL.split("?")[0]);
  const core = await mysql.createConnection(process.env.CORE_DB_READONLY_URL);
  try {
    for (const source of sources) {
      console.log(source, await runSource(db, core, source));
    }
  } finally {
    await db.end();
    await core.end();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
