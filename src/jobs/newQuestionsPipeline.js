const path = require("path");
const { spawn } = require("child_process");
const prisma = require("../utils/prismaClient");
const logger = require("../utils/logger");
const { sleep } = require("../utils/sleep");

const practiceDictionary = require("./dictionaryBatchRunner");
const testSeriesDictionary = require("./testSeriesDictionaryBatchRunner");
const dictionaryTranslation = require("./dictionaryTranslationBatchRunner");
const practiceTranslation = require("./translationBatchRunner");
const testSeriesTranslation = require("./testSeriesTranslationBatchRunner");
const { countQuestionsAfter: countPracticeAfter } = require("../services/questionSource");
const { countQuestionsAfter: countTestSeriesAfter } = require("../services/testSeriesQuestionSource");

// One-click "process new questions" (2026-11-23). Chains the four existing,
// already-proven resumable jobs for ONE source, in the order the Hindi
// features depend on each other:
//   1. extract      — AI keywords for questions past the extraction cursor
//   2. translateTerms — Hindi for any keyword that has none yet (shared
//                       across sources, most-used first)
//   3. translateQuestions — Hindi question/options/hint past the cursor
//   4. linkHindi    — scripts/mapHindiTerms.js (no AI): finds each
//                     keyword inside the Hindi text so it highlights
// Nothing new is computed here — each step just drives an existing job
// batch after batch until it reports "idle" (nothing left), exactly like
// scripts/runTranslationToEnd.js does over HTTP, but in-process. Every step
// is resumable on its own, so Stop / a crash / a restart loses nothing:
// clicking Run again carries on from each job's cursor.
//
// Status lives in memory (ai-service is one process). After a restart the
// card just shows "not running" — the underlying jobs' rows still hold
// all real progress.

const SOURCES = {
  practice: {
    dictionary: practiceDictionary,
    translation: practiceTranslation,
    countAfter: countPracticeAfter,
  },
  test_series: {
    dictionary: testSeriesDictionary,
    translation: testSeriesTranslation,
    countAfter: countTestSeriesAfter,
  },
};

const STEP_LABELS = {
  extract: "Extracting keywords",
  translateTerms: "Translating new keywords to Hindi",
  translateQuestions: "Translating questions to Hindi",
  linkHindi: "Linking Hindi keywords to questions",
};
const STEP_ORDER = Object.keys(STEP_LABELS);

const EXTRACT_BATCH = Number(process.env.PIPELINE_EXTRACT_BATCH) || 30;
const TRANSLATE_BATCH = Number(process.env.PIPELINE_TRANSLATE_BATCH) || 60;
// Every step runs on DeepSeek (modelConfig.js). Stop before the account
// runs dry rather than collecting a storm of 402 failures (2026-09-26).
const BALANCE_FLOOR_USD = Number(process.env.PIPELINE_BALANCE_FLOOR_USD) || 1;
// Batches in a row that make no progress before a step gives up — a
// provider outage shouldn't spin forever, but one blip shouldn't stop it.
const MAX_STALLED_BATCHES = 15; // x ~60s+batch ≈ 20-30 min of no progress
const STALL_BACKOFF_MS = 60000;

// DeepSeek full-price windows (pricing page, 2026-10; same as
// scripts/runTranslationToEnd.js): Mon-Fri 01:00-04:00 and 06:00-10:00 UTC.
// Everything else, weekends included, is half price.
const isPeak = (date = new Date()) => {
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
};

class StopRequested extends Error {}

// Network/DB blips (the remote MySQL dropped for a few minutes on
// 2026-11-23 and killed a multi-hour run) — wait and retry, don't fail.
const isTransient = (message = "") =>
  /Can't reach database|Connection|ECONNRESET|ETIMEDOUT|EPIPE|timed out|Lock wait timeout|Deadlock|1205|1213|P1001|P1017|P2024|P2034/i.test(message);
const MAX_TRANSIENT_RETRIES = 30; // x 60s = ~30 min of outage tolerated
const TRANSIENT_BACKOFF_MS = 60000;

const state = {
  running: false,
  source: null,
  step: null,
  stopRequested: false,
  offpeakOnly: true,
  waitingForOffpeak: false,
  startedAt: null,
  finishedAt: null,
  outcome: null, // "completed" | "stopped" | "failed"
  error: null,
  startBalance: null,
  balance: null,
  log: [],
};

const note = (message) => {
  const line = `${new Date().toISOString()} ${message}`;
  state.log.push(line);
  if (state.log.length > 40) state.log.shift();
  logger.info(`[newQuestionsPipeline] ${message}`);
};

const getDeepseekBalance = async () => {
  if (!process.env.DEEPSEEK_API_KEY) return null;
  try {
    const res = await fetch("https://api.deepseek.com/user/balance", {
      headers: { Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json();
    const usd = (body.balance_infos || []).find((b) => b.currency === "USD");
    return usd ? Number(usd.total_balance) : null;
  } catch {
    return null; // balance check is a guard, not a dependency
  }
};

const checkpoint = async () => {
  if (state.stopRequested) throw new StopRequested();
  if (state.offpeakOnly && isPeak()) {
    note("DeepSeek full-price hours — waiting for half price");
    state.waitingForOffpeak = true;
    while (isPeak()) {
      if (state.stopRequested) throw new StopRequested();
      await sleep(30000);
    }
    state.waitingForOffpeak = false;
    note("half-price hours — continuing");
  }
  const balance = await getDeepseekBalance();
  if (balance !== null) {
    state.balance = balance;
    if (balance < BALANCE_FLOOR_USD) {
      throw new Error(`DeepSeek balance $${balance.toFixed(2)} is below the $${BALANCE_FLOOR_USD} floor — top up, then run again`);
    }
  }
};

// Drives one job until it reports idle. `start()` kicks a fire-and-forget
// batch (the runners' own start* functions — so their in-process isRunning
// guard still blocks a simultaneous manual click from the other admin
// pages); `progressOf(job)` is the number that must move for a batch to
// count as progress.
const drainJob = async (opts) => {
  let transient = 0;
  for (;;) {
    try {
      return await drainJobOnce(opts, () => {
        transient = 0;
      });
    } catch (error) {
      if (error instanceof StopRequested || !isTransient(error.message)) throw error;
      transient++;
      if (transient > MAX_TRANSIENT_RETRIES) throw error;
      note(`database/network unreachable — retrying in 60s (${transient}/${MAX_TRANSIENT_RETRIES})`);
      await sleep(TRANSIENT_BACKOFF_MS);
    }
  }
};

const drainJobOnce = async ({ runner, start, progressOf }, onProgress) => {
  let stalled = 0;
  for (;;) {
    await checkpoint();
    if (runner.getIsRunning()) {
      await sleep(5000); // a manual batch from another page is in flight
      continue;
    }

    const before = await prisma.ai_job.findUnique({ where: { type: runner.JOB_TYPE } });
    const result = start();
    if (!result.started) {
      await sleep(5000);
      continue;
    }
    await sleep(1000);
    while (runner.getIsRunning()) await sleep(3000);

    const after = await prisma.ai_job.findUnique({ where: { type: runner.JOB_TYPE } });
    if (after?.status === "idle") return;
    if (after?.status === "failed") {
      throw new Error(after.lastError || `${runner.JOB_TYPE} batch failed`);
    }

    if (progressOf(after) === progressOf(before)) {
      stalled++;
      note(`no progress this batch (${stalled}/${MAX_STALLED_BATCHES}) — retrying shortly`);
      if (stalled >= MAX_STALLED_BATCHES) {
        throw new Error(`${STEP_LABELS[state.step]} stopped making progress — likely an AI provider problem, try again later`);
      }
      await sleep(STALL_BACKOFF_MS);
    } else {
      stalled = 0;
      onProgress();
    }
  }
};

const runLinkHindi = (source) =>
  new Promise((resolve, reject) => {
    const script = path.join(__dirname, "../../scripts/mapHindiTerms.js");
    const child = spawn(process.execPath, [script, source], { cwd: path.join(__dirname, "../.."), env: process.env });
    let tail = "";
    const keep = (chunk) => {
      tail = (tail + chunk.toString()).slice(-2000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`linking script exited with code ${code}: ${tail.slice(-300)}`));
    });
  });

const STEPS = {
  extract: (source) => {
    const runner = SOURCES[source].dictionary;
    return drainJob({
      runner,
      start: () => runner.startDictionaryBatch({ batchSize: EXTRACT_BATCH }),
      progressOf: (job) => job?.cursor ?? 0,
    });
  },
  translateTerms: () =>
    drainJob({
      runner: dictionaryTranslation,
      start: () => dictionaryTranslation.startTranslationBatch({ batchSize: TRANSLATE_BATCH }),
      // cursor is informational for this job (most-used-first ordering) —
      // completed + failed counts are what actually move
      progressOf: (job) => (job?.totalCreated ?? 0) + (job?.totalFailed ?? 0),
    }),
  translateQuestions: (source) => {
    const runner = SOURCES[source].translation;
    return drainJob({
      runner,
      start: () => runner.startTranslationBatch({ batchSize: TRANSLATE_BATCH }),
      progressOf: (job) => job?.cursor ?? 0,
    });
  },
  linkHindi: (source) => runLinkHindi(source),
};

const runPipeline = async (source) => {
  try {
    state.startBalance = await getDeepseekBalance();
    state.balance = state.startBalance;
    for (const step of STEP_ORDER) {
      state.step = step;
      note(`${STEP_LABELS[step]}…`);
      await STEPS[step](source);
      note(`${STEP_LABELS[step]} — done`);
    }
    state.outcome = "completed";
    note("all steps complete");
  } catch (error) {
    if (error instanceof StopRequested) {
      state.outcome = "stopped";
      note("stopped by admin — run again to continue where it left off");
    } else {
      state.outcome = "failed";
      state.error = error.message;
      note(`failed: ${error.message}`);
      logger.error(`[newQuestionsPipeline] ${source} failed at ${state.step}: ${error.message}`);
    }
  } finally {
    state.balance = (await getDeepseekBalance()) ?? state.balance;
    state.running = false;
    state.finishedAt = new Date().toISOString();
  }
};

// One pipeline at a time across BOTH sources: step 2 (keyword translation)
// is a single shared job, so two pipelines would just queue on each other.
const start = (source, { offpeakOnly = true } = {}) => {
  if (!SOURCES[source]) return { started: false, message: "source must be practice or test_series" };
  if (state.running) {
    return { started: false, message: `Already processing ${state.source === "test_series" ? "Test Series" : "Practice"} questions` };
  }
  Object.assign(state, {
    running: true,
    source,
    step: null,
    stopRequested: false,
    offpeakOnly: offpeakOnly !== false,
    waitingForOffpeak: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    outcome: null,
    error: null,
    log: [],
  });
  runPipeline(source);
  return { started: true, message: "Started" };
};

const stop = () => {
  if (!state.running) return { stopping: false, message: "Nothing is running" };
  state.stopRequested = true;
  return { stopping: true, message: "Stopping after the current batch" };
};

// Pending work per source, for the admin card. Keyword translation is
// shared, so the same number shows on both cards.
const pendingFor = async (source) => {
  const { dictionary, translation, countAfter } = SOURCES[source];
  const [extractJob, translateJob] = await Promise.all([
    prisma.ai_job.findUnique({ where: { type: dictionary.JOB_TYPE } }),
    prisma.ai_job.findUnique({ where: { type: translation.JOB_TYPE } }),
  ]);
  const [needKeywords, needTranslation] = await Promise.all([
    countAfter(extractJob?.cursor ?? 0),
    countAfter(translateJob?.cursor ?? 0),
  ]);
  return { needKeywords, needTranslation };
};

const countUntranslatedTerms = async () => {
  const [row] = await prisma.$queryRaw`
    SELECT COUNT(*) AS n FROM ai_dictionary d
    WHERE d.status = 'completed'
      AND NOT EXISTS (
        SELECT 1 FROM ai_dictionary_translation t
        WHERE t.dictionaryId = d.id AND t.languageId = 1
          AND (t.status = 'completed' OR t.failureReason LIKE 'math validation%')
      )`;
  return Number(row.n);
};

const getStatus = async () => {
  const [practice, testSeries, termsNeedHindi] = await Promise.all([
    pendingFor("practice"),
    pendingFor("test_series"),
    countUntranslatedTerms(),
  ]);
  return {
    pipeline: { ...state, isPeakNow: isPeak(), stepLabel: state.step ? STEP_LABELS[state.step] : null, steps: STEP_ORDER.map((key) => ({ key, label: STEP_LABELS[key] })) },
    pending: { practice, test_series: testSeries, termsNeedHindi },
  };
};

module.exports = { start, stop, getStatus };
