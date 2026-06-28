require("dotenv").config();

const cron = require("node-cron");
const express = require("express");

const app = express();
const PORT = process.env.PORT || 3000;

const MAX_JOB_IDS = 600;
const PAGE_SIZE = 35;
const FETCH_DELAY_MS = Number(process.env.INSTAHYRE_FETCH_DELAY_MS) || 1000;
const APPLY_DELAY_MS = Number(process.env.INSTAHYRE_APPLY_DELAY_MS) || 800;
const MAX_RETRIES = 5;

const INSTAHYRE_BASE_URL = "https://www.instahyre.com/api/v1/job_search";
const APPLY_URL =
  "https://www.instahyre.com/api/v1/candidate_opportunities/candidate_opportunity/apply";

const DEFAULT_SEARCH_PARAMS = {
  company_size: "0",
  job_categories: ["1"],
  job_functions: ["10", "76"],
  job_type: "0",
  skills: [
    "Java",
    "NestJS",
    "Spring Boot",
    "SQL",
    "AWS",
    "Node.js",
    "Microservices",
    "JavaScript",
    "Express.js",
    "React.js",
    "Algorithms",
    "Data Structures",
    "PostgreSQL",
    "AWS",
  "CI/CD",
  ],
  source: "opportunities",
  status: "0",
};

const SEARCH_YEARS = ["1", "2", "3","4"];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(response, attempt) {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds)) {
      return seconds * 1000;
    }
  }

  return Math.min(30000, 2000 * 2 ** attempt);
}

async function fetchWithRetry(url, options, label = "Request") {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await fetch(url, options);

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const waitMs = getRetryDelayMs(response, attempt);
      console.log(`${label} rate limited, retrying in ${waitMs}ms...`);
      await sleep(waitMs);
      continue;
    }

    return response;
  }
}

function buildJobSearchUrl(offset = 0, years = "1") {
  const params = new URLSearchParams();
  Object.entries(DEFAULT_SEARCH_PARAMS).forEach(([key, value]) => {
    if (Array.isArray(value)) {
      value.forEach((item) => params.append(key, item));
    } else {
      params.set(key, value);
    }
  });
  params.set("years", years);
  params.set("offset", String(offset));
  return `${INSTAHYRE_BASE_URL}?${params.toString()}`;
}

function getInstahyreHeaders({ json = false } = {}) {
  const csrfToken = process.env.INSTAHYRE_CSRF_TOKEN;
  const sessionId = process.env.INSTAHYRE_SESSION_ID;
  const fullCookie = process.env.INSTAHYRE_COOKIE;

  if (!csrfToken) {
    throw new Error("Missing INSTAHYRE_CSRF_TOKEN environment variable");
  }

  if (!fullCookie && !sessionId) {
    throw new Error(
      "Missing INSTAHYRE_SESSION_ID or INSTAHYRE_COOKIE environment variable"
    );
  }

  const headers = {
    accept: "application/json, text/plain, */*",
    origin: "https://www.instahyre.com",
    referer: "https://www.instahyre.com/candidate/opportunities/",
    "x-csrftoken": csrfToken,
    Cookie: fullCookie || `csrftoken=${csrfToken}; sessionid=${sessionId}`,
  };

  if (json) {
    headers["content-type"] = "application/json";
  }

  return headers;
}

async function fetchJobPage(offset, years) {
  const response = await fetchWithRetry(
    buildJobSearchUrl(offset, years),
    { headers: getInstahyreHeaders() },
    `Job search (${years}yr) offset ${offset}`
  );

  if (!response.ok) {
    throw new Error(`Instahyre API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const ids = (data.objects || []).map((job) => job.id);
  const limit = data.meta?.limit || PAGE_SIZE;

  return {
    ids,
    limit,
    hasMore: Boolean(data.meta?.next) && ids.length > 0,
  };
}

async function applyToJob(jobId) {
  const response = await fetchWithRetry(
    APPLY_URL,
    {
      method: "POST",
      headers: getInstahyreHeaders({ json: true }),
      body: JSON.stringify({
        id: null,
        is_interested: true,
        job_id: jobId,
        is_activity_page_job: false,
      }),
    },
    `Apply job ${jobId}`
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Apply failed for job ${jobId}: ${response.status} - ${data.message || response.statusText}`
    );
  }

  console.log(`Applied to job ${jobId}:`, data);
  return data;
}

async function fetchAndApplyJobs() {
  const results = [];
  const seenJobIds = new Set();
  let totalProcessed = 0;

  for (const years of SEARCH_YEARS) {
    if (totalProcessed >= MAX_JOB_IDS) {
      break;
    }

    console.log(`Searching jobs for ${years} year(s) experience...`);
    let offset = 0;

    while (totalProcessed < MAX_JOB_IDS) {
      const remaining = MAX_JOB_IDS - totalProcessed;
      const { ids, limit, hasMore } = await fetchJobPage(offset, years);
      const jobIds = ids.filter((id) => !seenJobIds.has(id)).slice(0, remaining);

      console.log(
        `${years}yr offset ${offset} - fetched ${jobIds.length} new jobs:`,
        jobIds
      );

      for (const jobId of jobIds) {
        seenJobIds.add(jobId);

        try {
          const data = await applyToJob(jobId);
          results.push({ job_id: jobId, years, success: true, ...data });
        } catch (error) {
          console.error(`Failed to apply to job ${jobId}:`, error.message);
          results.push({ job_id: jobId, years, success: false, error: error.message });
        }

        await sleep(APPLY_DELAY_MS);
      }

      totalProcessed += jobIds.length;

      if (!hasMore || jobIds.length === 0 || totalProcessed >= MAX_JOB_IDS) {
        break;
      }

      offset += limit;
      await sleep(FETCH_DELAY_MS);
    }
  }

  const applied = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;

  console.log(`Complete: ${applied} applied, ${failed} failed, ${totalProcessed} total`);

  return { applied, failed, total: totalProcessed, results };
}

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/apply", async (req, res) => {
  try {
    const summary = await fetchAndApplyJobs();
    res.json(summary);
  } catch (error) {
    console.error("Failed to fetch and apply:", error.message);
    res.status(500).json({ error: error.message });
  }
});

const CRON_TIMEZONE = process.env.CRON_TIMEZONE || "Asia/Kolkata";
const CRON_SCHEDULES = ["0 11 * * *", "0 16 * * *"];
let cronJobRunning = false;

async function runScheduledApply(label) {
  if (cronJobRunning) {
    console.log(`[cron ${label}] Skipping — previous run still in progress`);
    return;
  }

  cronJobRunning = true;
  console.log(`[cron ${label}] Starting scheduled job apply...`);

  try {
    const summary = await fetchAndApplyJobs();
    console.log(`[cron ${label}] Finished:`, summary);
  } catch (error) {
    console.error(`[cron ${label}] Failed:`, error.message);
  } finally {
    cronJobRunning = false;
  }
}

if (process.env.ENABLE_CRON !== "false") {
  CRON_SCHEDULES.forEach((schedule) => {
    cron.schedule(
      schedule,
      () => runScheduledApply(schedule),
      { timezone: CRON_TIMEZONE }
    );
  });
  console.log(
    `Cron scheduled at 11:00 AM and 4:00 PM (${CRON_TIMEZONE}). Set ENABLE_CRON=false to disable.`
  );
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
