// Drives one translation source (practice | test_series) batch after batch
// until the whole bank is translated. HTTP calls to the already-running
// ai-service only — no DB connection of its own — the structural fix
// adopted after the 2026-08-30 lock-timeout incident (see
// rerunHindiTranslations.js). Survives ai-service restarts/network blips:
// every failure just waits and retries.
//
// Usage: node scripts/runTranslationToEnd.js practice
//        node scripts/runTranslationToEnd.js test_series
//        node scripts/runTranslationToEnd.js dictionary   (AI Dictionary terms)
//
// Spend controls (2026-10-09 — credit ran out mid-run once, causing a storm
// of 402 failures):
//   SPEND_LIMIT_USD=13     stop once this much DeepSeek credit is used
//   BALANCE_FLOOR_USD=1    stop before the balance drops below this
//   OFFPEAK_ONLY=true      pause during DeepSeek full-price hours
//   MAX_ITEMS=24000        stop after this many items completed this run —
//                          a backstop for the spend checks, because
//                          DeepSeek's balance endpoint lags real usage
//                          (unchanged after 240 keywords, 2026-10-09)
require("dotenv").config();

const BASE_URL = process.env.AI_SERVICE_URL || "http://localhost:4001";
const KEY = process.env.INTERNAL_SERVICE_KEY;
const SOURCE = ["practice", "test_series", "dictionary"].includes(process.argv[2]) ? process.argv[2] : "practice";
const BATCH_SIZE = Number(process.env.TRANSLATION_DRIVER_BATCH_SIZE) || 30;

const SPEND_LIMIT_USD = process.env.SPEND_LIMIT_USD ? Number(process.env.SPEND_LIMIT_USD) : null;
const BALANCE_FLOOR_USD = Number(process.env.BALANCE_FLOOR_USD) || 1;
const OFFPEAK_ONLY = process.env.OFFPEAK_ONLY === "true";
const MAX_ITEMS = process.env.MAX_ITEMS ? Number(process.env.MAX_ITEMS) : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`${new Date().toISOString()} [${SOURCE}] ${msg}`);

const call = async (method, path, body) => {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-internal-key": KEY },
    body: body ? JSON.stringify(body) : undefined,
    // Without this a request in flight when the Mac sleeps can hang forever
    // (seen 2026-09-26: test_series driver froze 3h after a sleep).
    signal: AbortSignal.timeout(30000),
  });
  return { status: res.status, body: await res.json() };
};

const getState = async () => (await call("GET", "/internal/ai/translation/progress")).body[SOURCE];

// Live account balance (USD) — the only exact spend figure available;
// translation calls don't record their token usage anywhere.
const getDeepseekBalance = async () => {
  const res = await fetch("https://api.deepseek.com/user/balance", {
    headers: { Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json();
  const usd = (body.balance_infos || []).find((b) => b.currency === "USD");
  if (!usd) throw new Error(`no USD balance in response: ${JSON.stringify(body)}`);
  return Number(usd.total_balance);
};

// DeepSeek full-price windows (pricing page, 2026-10): Mon-Fri 01:00-04:00
// and 06:00-10:00 UTC. Everything else, including weekends, is half price.
const isPeak = (date = new Date()) => {
  const day = date.getUTCDay();
  const hour = date.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
};

(async () => {
  if (!KEY) throw new Error("INTERNAL_SERVICE_KEY not set");

  const spendTracked = SPEND_LIMIT_USD !== null || process.env.BALANCE_FLOOR_USD;
  const startBalance = spendTracked ? await getDeepseekBalance() : null;
  if (spendTracked) log(`start balance $${startBalance.toFixed(2)}, spend limit ${SPEND_LIMIT_USD ?? "none"}, floor $${BALANCE_FLOOR_USD}, offpeak only: ${OFFPEAK_ONLY}`);
  let pausedForPeak = false;
  const startCreated = (await getState()).job?.totalCreated ?? 0;

  while (true) {
    try {
      if (OFFPEAK_ONLY && isPeak()) {
        if (!pausedForPeak) log("DeepSeek full-price hours — pausing until half price");
        pausedForPeak = true;
        await sleep(60000);
        continue;
      }
      if (pausedForPeak) log("half-price hours — resuming");
      pausedForPeak = false;

      let balanceBefore = null;
      if (spendTracked) {
        balanceBefore = await getDeepseekBalance();
        const spent = startBalance - balanceBefore;
        if (balanceBefore < BALANCE_FLOOR_USD || (SPEND_LIMIT_USD !== null && spent >= SPEND_LIMIT_USD)) {
          log(`stopping: spent $${spent.toFixed(2)} of $${SPEND_LIMIT_USD ?? "-"} limit, balance $${balanceBefore.toFixed(2)} (floor $${BALANCE_FLOOR_USD})`);
          break;
        }
      }

      const before = await getState();
      const createdThisRun = (before.job?.totalCreated ?? 0) - startCreated;
      if (MAX_ITEMS !== null && createdThisRun >= MAX_ITEMS) {
        log(`stopping: ${createdThisRun} items completed this run (MAX_ITEMS ${MAX_ITEMS})`);
        break;
      }
      if (before.isProcessing) {
        await sleep(5000);
        continue;
      }

      const { status, body } = await call("POST", "/internal/ai/translation/generate-batch", { source: SOURCE, batchSize: BATCH_SIZE });
      if (status === 409) {
        await sleep(5000);
        continue;
      }
      if (status !== 202) {
        log(`unexpected batch-start response ${status}: ${JSON.stringify(body)}`);
        await sleep(15000);
        continue;
      }

      await sleep(2000);
      let state = await getState();
      while (state.isProcessing) {
        await sleep(5000);
        state = await getState();
      }

      const { job } = state;
      log(`cursor ${before.job?.cursor ?? 0} -> ${job.cursor} | totalProcessed=${job.totalProcessed} totalFailed=${job.totalFailed} status=${job.status}`);
      if (spendTracked) {
        const balanceAfter = await getDeepseekBalance();
        const created = job.totalCreated - (before.job?.totalCreated ?? 0);
        const batchCost = balanceBefore - balanceAfter;
        log(
          `spend: batch $${batchCost.toFixed(4)} for ${created} done` +
            (created > 0 ? ` ($${(batchCost / created).toFixed(5)} each)` : "") +
            ` | total $${(startBalance - balanceAfter).toFixed(2)}, balance $${balanceAfter.toFixed(2)}`
        );
      }

      // "idle" is only set when a batch found no questions past the cursor.
      if (job.status === "idle") {
        log("no questions left — done");
        break;
      }
      // Cursor stuck = transient failure on the first question of the
      // batch (network/provider) — back off before retrying it.
      // before.job is null on a brand-new job's very first batch.
      if (job.cursor === (before.job?.cursor ?? 0)) {
        log(`cursor did not move (lastError: ${job.lastError}) — backing off 60s`);
        await sleep(60000);
      }
    } catch (error) {
      log(`driver error: ${error.message} — retrying in 30s`);
      await sleep(30000);
    }
  }
})();
