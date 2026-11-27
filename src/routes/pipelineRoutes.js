const express = require("express");
const pipeline = require("../jobs/newQuestionsPipeline");

// One-click "process new questions" — see jobs/newQuestionsPipeline.js.
const router = express.Router();

router.post("/start", (req, res) => {
  const result = pipeline.start(req.body?.source, { offpeakOnly: req.body?.offpeakOnly });
  res.status(result.started ? 202 : 409).json(result);
});

router.post("/stop", (req, res) => {
  res.json(pipeline.stop());
});

router.get("/status", async (req, res) => {
  try {
    res.json(await pipeline.getStatus());
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
