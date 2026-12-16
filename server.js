const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const crypto = require("crypto");
const { Pool } = require("pg");
const { auth } = require("express-oauth2-jwt-bearer");

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "15mb" }));
app.use((err, req, res, next) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      message: "Upload zu gross. Bitte kleinere Datei hochladen oder JSON_BODY_LIMIT im Backend erhoehen."
    });
  }
  return next(err);
});

const PORT = process.env.PORT || 3000;

const N8N_SCAN_WEBHOOK_URL = process.env.N8N_SCAN_WEBHOOK_URL || "";
const N8N_BASE = process.env.N8N_BASE_URL || "https://automatisierung.automatisierungen-ki.de/webhook";
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || "";
const RESET_SECRET = process.env.RESET_SECRET || "";

const N8N_K1_WF01_IMPORT_WEBHOOK_URL = process.env.N8N_K1_WF01_IMPORT_WEBHOOK_URL || `${N8N_BASE}/k1-hubspot-contacts-import`;
const N8N_K1_WF02_SELECTED_WEBHOOK_URL = process.env.N8N_K1_WF02_SELECTED_WEBHOOK_URL || process.env.N8N_K1_WF02_WEBHOOK_URL || `${N8N_BASE}/k1-selected-leads`;
const N8N_B4S_WF02_SELECTED_WEBHOOK_URL = process.env.N8N_B4S_WF02_SELECTED_WEBHOOK_URL || "";
const N8N_C4_WF02_SELECTED_WEBHOOK_URL = process.env.N8N_C4_WF02_SELECTED_WEBHOOK_URL || "";
const N8N_RC360_SCAN_WEBHOOK_URL = process.env.N8N_RC360_SCAN_WEBHOOK_URL || "";
const N8N_RC360_WF02_SELECTED_WEBHOOK_URL = process.env.N8N_RC360_WF02_SELECTED_WEBHOOK_URL || "";
const N8N_RC360_DIALFIRE_PREPARE_WEBHOOK_URL = process.env.N8N_RC360_DIALFIRE_PREPARE_WEBHOOK_URL || `${N8N_BASE}/rc360-dialfire-prepare-call`;
const N8N_INTERNAL_TOKEN = process.env.N8N_INTERNAL_TOKEN || "";

// Gezielter Wiederholungsversand ohne Pitchlane/WF02-Neustart.
const INSTANTLY_API_BASE_URL = (process.env.INSTANTLY_API_BASE_URL || "https://api.instantly.ai/api/v2").replace(/\/+$/, "");
const INSTANTLY_API_KEY = process.env.INSTANTLY_API_KEY || "";
const INSTANTLY_VF_RESEND_SUBSEQUENCE_ID = process.env.INSTANTLY_VF_RESEND_SUBSEQUENCE_ID || "";
const INSTANTLY_K1_CAMPAIGN_ID = process.env.INSTANTLY_K1_CAMPAIGN_ID || "a1c7c772-c306-402b-b795-c6df0663ed41";
const INSTANTLY_K1_RESEND_SUBSEQUENCE_ID = process.env.INSTANTLY_K1_RESEND_SUBSEQUENCE_ID || "2d62e8f0-9c8b-487a-8614-8563b86b9366";
const INSTANTLY_RC360_CAMPAIGN_ID = process.env.INSTANTLY_RC360_CAMPAIGN_ID || "159d925c-44a0-48f9-a9df-cb7be8872bfd";
const INSTANTLY_RC360_RESEND_SUBSEQUENCE_ID = process.env.INSTANTLY_RC360_RESEND_SUBSEQUENCE_ID || "f7cfcb85-e9fb-4e0b-9f77-2034fa0ce8a1";

const AUTH0_DOMAIN = process.env.AUTH0_DOMAIN || "login.automatisierungen-ki.de";
const AUTH0_AUDIENCE = process.env.AUTH0_AUDIENCE || "https://api.automatisierungen-ki.de";
const NAMESPACE = "https://api.automatisierungen-ki.de";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const safeFetch = (...args) => {
  if (typeof fetch === "function") return fetch(...args);
  return import("node-fetch").then(({ default: fetchFn }) => fetchFn(...args));
};

async function instantlyRequest(path, options = {}) {
  const token = String(INSTANTLY_API_KEY).replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    const error = new Error("INSTANTLY_API_KEY fehlt im Backend.");
    error.statusCode = 500;
    throw error;
  }

  const response = await safeFetch(`${INSTANTLY_API_BASE_URL}${path}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });

  const responseText = await response.text();
  let payload = null;
  try {
    payload = responseText ? JSON.parse(responseText) : null;
  } catch (_) {
    payload = responseText || null;
  }

  if (!response.ok) {
    const details = typeof payload === "string"
      ? payload
      : payload?.message || payload?.error || JSON.stringify(payload || {});
    const error = new Error(`Instantly API ${response.status}: ${details}`);
    error.statusCode = response.status;
    error.payload = payload;
    throw error;
  }

  return payload;
}

function cleanString(value) {
  return String(value ?? "").trim();
}

function normalizeEmail(value) {
  const email = cleanString(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

function splitPersonName(value) {
  const parts = cleanString(value).split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || "",
    lastName: parts.slice(1).join(" ")
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = cleanString(value);
    if (text) return text;
  }
  return "";
}

function buildInstantlyLeadPayload(lead, overrides = {}) {
  const contactPerson = firstNonEmpty(
    overrides.contact_person,
    lead.contact_person,
    lead.managing_director,
    [lead.inhaber_vorname, lead.inhaber_nachname].filter(Boolean).join(" ")
  );
  const fallbackName = splitPersonName(contactPerson);
  const firstName = firstNonEmpty(overrides.first_name, lead.inhaber_vorname, fallbackName.firstName);
  const lastName = firstNonEmpty(overrides.last_name, lead.inhaber_nachname, fallbackName.lastName);
  const email = normalizeEmail(firstNonEmpty(overrides.email, lead.email, lead.final_email, lead.findymail_email));
  const companyName = firstNonEmpty(overrides.lead_name, lead.lead_name, lead.company_name);
  const website = firstNonEmpty(lead.website, lead.website_url, lead._website_url, lead.domain ? `https://${lead.domain}` : "");
  const videoUrl = firstNonEmpty(lead.video_url, lead.pitchlane_video_url);
  const thumbnailUrl = firstNonEmpty(lead.thumbnail_url, lead.pitchlane_thumbnail_url, lead.pitchlane_thumbnail_gif_url, lead.pitchlane_thumbnail_png_url);
  const thumbnailEmbed = firstNonEmpty(lead.thumbnail_embed, lead.pitchlane_thumbnail_embed);
  const language = firstNonEmpty(lead.sprache, "de");
  const salutation = contactPerson
    ? (language === "en" ? `Hello ${contactPerson}` : `Guten Tag ${contactPerson}`)
    : (language === "en" ? "Hello" : "Guten Tag");

  return {
    campaign: firstNonEmpty(overrides.campaign_id, lead.instantly_campaign_id, INSTANTLY_K1_CAMPAIGN_ID),
    email,
    first_name: firstName,
    last_name: lastName,
    company_name: companyName,
    website,
    phone: firstNonEmpty(overrides.phone, lead.phone),
    personalization: firstNonEmpty(lead.sales_hook, lead.compliment, lead.personalization_summary),
    custom_variables: {
      contact_person: contactPerson,
      salutation,
      city: firstNonEmpty(lead.city),
      region: firstNonEmpty(lead.region),
      land: firstNonEmpty(lead.country, lead.land, "DE"),
      sprache: language,
      industry: firstNonEmpty(lead.industry),
      priority: firstNonEmpty(lead.priority),
      opportunity_score: lead.opportunity_score ?? null,
      video_url: videoUrl,
      thumbnail_url: thumbnailUrl,
      thumbnail_embed: thumbnailEmbed,
      pitchlane_thumbnail_embed: thumbnailEmbed,
      sales_hook: firstNonEmpty(lead.sales_hook, lead.final_sales_hook),
      marketing_analysis: firstNonEmpty(lead.marketing_analysis, lead.personalization_summary),
      personalization_summary: firstNonEmpty(lead.personalization_summary),
      recruiting_signal: firstNonEmpty(lead.recruiting_signal),
      personalization_confidence: firstNonEmpty(lead.personalization_confidence),
      job_title: firstNonEmpty(lead.job_title),
      video_hook: firstNonEmpty(lead.video_hook, lead.final_sales_hook),
      company_summary: firstNonEmpty(lead.company_summary),
      sales_process_signal: firstNonEmpty(lead.sales_process_signal),
      likely_use_case: firstNonEmpty(lead.likely_use_case),
      demo_reason: firstNonEmpty(lead.demo_reason)
    }
  };
}

const checkJwt = auth({
  audience: AUTH0_AUDIENCE,
  issuerBaseURL: `https://${AUTH0_DOMAIN}/`,
  tokenSigningAlg: "RS256"
});

function secureStringEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function requireN8nInternalToken(req, res, next) {
  if (!N8N_INTERNAL_TOKEN) {
    return res.status(503).json({ success: false, message: "N8N_INTERNAL_TOKEN fehlt im Backend." });
  }

  const providedToken = req.get("x-internal-token");
  if (!secureStringEqual(providedToken, N8N_INTERNAL_TOKEN)) {
    return res.status(401).json({ success: false, message: "Ungültiger interner Token." });
  }

  return next();
}

function getCompanyId(req) {
  const payload = req.auth?.payload;
  if (!payload) return null;

  const fromClaim = payload[`${NAMESPACE}/company_id`];
  if (fromClaim) return parseInt(fromClaim, 10);

  if (req.query.company_id) return parseInt(req.query.company_id, 10);

  return null;
}

function getUserEmail(req) {
  const payload = req.auth?.payload || {};
  return payload.email || payload[`${NAMESPACE}/email`] || null;
}

function parsePositiveInt(value, fallback, max = null) {
  const parsed = parseInt(value, 10);
  const safe = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  return max ? Math.min(safe, max) : safe;
}

function chunkArray(values, size) {
  const chunks = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

function getSelectedLeadSplit(policy, leadIds) {
  if (policy.key !== "company4_recruiting") {
    return {
      videoLeadIds: leadIds,
      emailOnlyLeadIds: [],
      creditsToUse: leadIds.length
    };
  }

  const videoLimit = policy.videoLimit || 250;
  const emailOnlyLimit = policy.emailOnlyLimit || 500;
  const videoLeadIds = leadIds.slice(0, videoLimit);
  const emailOnlyLeadIds = leadIds.slice(videoLimit, videoLimit + emailOnlyLimit);

  return {
    videoLeadIds,
    emailOnlyLeadIds,
    creditsToUse: videoLeadIds.length
  };
}

/*
 * Tenant-spezifische Regeln für die Auswahl-Analyse.
 * Company 2 (Brand4Social) und Company 3 (Viralityfilms)
 * nutzen dieselbe UI-Funktion, aber getrennte Prozesse.
 */
const COMPANY_IDS = Object.freeze({
  KOPIETZ_KI: 1,
  BRAND4SOCIAL: 2,
  VIRALITYFILMS: 3,
  COMPANY4_RECRUITING: 4,
  RC360: 6,
  ISY_MARKETING: 7
});

const SALES_CRM_COMPANY_IDS = Object.freeze([
  COMPANY_IDS.KOPIETZ_KI,
  COMPANY_IDS.VIRALITYFILMS,
  COMPANY_IDS.COMPANY4_RECRUITING,
  COMPANY_IDS.RC360,
  COMPANY_IDS.ISY_MARKETING
]);

const ARCHIVED_LEAD_STATUSES = Object.freeze([
  "archived",
  "completed",
  "done",
  "closed",
  "outreach_completed"
]);

function getArchiveMode(value) {
  const mode = String(value || "active").toLowerCase();
  if (["true", "1", "archived", "archive"].includes(mode)) return "archived";
  if (["all", "any"].includes(mode)) return "all";
  return "active";
}

function getSelectedAnalysisPolicy(companyId) {
  const id = Number(companyId);

  if (id === COMPANY_IDS.KOPIETZ_KI) {
    return {
      key: "kopietz_ki_solution",
      enabled: true,
      maxLeads: 50,
      requiresCallApproval: false,
      allowedStatuses: ["hubspot_imported", "new", "no_email", "ready", "enriched", "contact_confirmed", "ready_for_analysis", "called", "approved"],
      webhookUrl: N8N_K1_WF02_SELECTED_WEBHOOK_URL
    };
  }

  if (id === COMPANY_IDS.BRAND4SOCIAL) {
    return {
      key: "brand4social",
      enabled: true,
      maxLeads: 20,
      requiresCallApproval: false,
      allowedStatuses: ["hubspot_imported", "new", "no_email", "ready", "contact_confirmed"],
      webhookUrl: N8N_B4S_WF02_SELECTED_WEBHOOK_URL
    };
  }

  if (id === COMPANY_IDS.VIRALITYFILMS) {
    return {
      key: "viralityfilms",
      enabled: true,
      maxLeads: 50,
      requiresCallApproval: true,
      allowedStatuses: ["new", "no_email", "contact_confirmed", "ready_for_analysis", "called", "approved", "ready"],
      webhookUrl: process.env.N8N_VF_WF02_ANALYSIS_WEBHOOK_URL || process.env.N8N_VF_WF02_WEBHOOK_URL || ""
    };
  }

  if (id === COMPANY_IDS.COMPANY4_RECRUITING) {
    return {
      key: "company4_recruiting",
      enabled: true,
      maxLeads: 750,
      videoLimit: 250,
      emailOnlyLimit: 500,
      requiresCallApproval: false,
      creditsMode: "video_only",
      allowedStatuses: ["new", "no_email", "ready", "enriched", "contact_confirmed"],
      webhookUrl: N8N_C4_WF02_SELECTED_WEBHOOK_URL
    };
  }

  if (id === COMPANY_IDS.RC360) {
    return {
      key: "rc360",
      enabled: true,
      maxLeads: 50,
      requiresCallApproval: false,
      allowedStatuses: [
        "hubspot_imported",
        "new",
        "no_email",
        "ready",
        "outreach_failed",
        "contact_confirmed",
        "ready_for_analysis",
        "called",
        "approved",
        "enriched"
      ],
      webhookUrl: N8N_RC360_WF02_SELECTED_WEBHOOK_URL || `${N8N_BASE}/rc360-run-selected-outreach`
    };
  }

  if (id === COMPANY_IDS.ISY_MARKETING) {
    return {
      key: "isy_marketing",
      enabled: true,
      maxLeads: 50,
      webhookChunkSize: 50,
      requiresCallApproval: false,
      allowedStatuses: ["new", "no_email", "ready", "enriched", "contact_confirmed", "ready_for_analysis"],
      webhookUrl: process.env.N8N_ISY_WF02_SELECTED_WEBHOOK_URL || `${N8N_BASE}/isy-run-selected-analysis`
    };
  }

  return {
    key: "unsupported",
    enabled: false,
    maxLeads: 0,
    requiresCallApproval: false,
    allowedStatuses: [],
    webhookUrl: ""
  };
}

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "client-acquisition-api" });
});

app.get("/health", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW()");
    res.json({ healthy: true, database: true, time: result.rows[0].now });
  } catch (error) {
    res.status(500).json({ healthy: false, database: false, error: error.message });
  }
});

app.get("/companies", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);

    if (!companyId) {
      return res.status(400).json({ error: "Keine company_id im Token gefunden." });
    }

    const result = await pool.query(
      `SELECT id, company_name, plan, plan_credits,
              credits_total, credits_used,
              (credits_total - credits_used) AS credits_remaining,
              next_reset, status, primary_color, secondary_color,
              logo_url, favicon_url, prompt_profile, created_at,
              COALESCE(features, '{}'::jsonb) AS features
       FROM companies
       WHERE id = $1`,
      [companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Company nicht gefunden." });
    }

    res.json(result.rows);
  } catch (error) {
    console.error("[companies]", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/credits/check", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ error: "company_id fehlt" });
    }

    const result = await pool.query(
      `SELECT credits_total, credits_used,
              (credits_total - credits_used) AS credits_remaining,
              plan, plan_credits, next_reset
       FROM companies WHERE id = $1`,
      [companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Company nicht gefunden" });
    }

    const row = result.rows[0];
    return res.json({
      credits_total: row.credits_total,
      credits_used: row.credits_used,
      credits_remaining: row.credits_remaining,
      plan: row.plan,
      plan_credits: row.plan_credits,
      next_reset: row.next_reset,
      can_scan: row.credits_remaining > 0
    });
  } catch (err) {
    console.error("[credits/check]", err.message);
    return res.status(500).json({ error: "Interner Fehler" });
  }
});

app.post("/credits/use", async (req, res) => {
  const internalKey = req.headers["x-internal-key"];
  if (!internalKey || internalKey !== INTERNAL_API_KEY) {
    return res.status(401).json({ error: "Nicht autorisiert" });
  }

  try {
    const { company_id, scan_id, lead_id } = req.body;
    if (!company_id) {
      return res.status(400).json({ error: "company_id fehlt" });
    }

    const check = await pool.query(
      "SELECT credits_total, credits_used FROM companies WHERE id = $1",
      [company_id]
    );

    if (check.rows.length === 0) {
      return res.status(404).json({ error: "Company nicht gefunden" });
    }

    const { credits_total, credits_used } = check.rows[0];
    const remaining = credits_total - credits_used;

    if (remaining <= 0) {
      return res.status(402).json({
        error: "Keine Credits mehr verfügbar",
        credits_remaining: 0
      });
    }

    await pool.query(
      "UPDATE companies SET credits_used = credits_used + 1 WHERE id = $1",
      [company_id]
    );

    await pool.query(
      `INSERT INTO credit_logs (company_id, action, amount, scan_id, lead_id, note)
       VALUES ($1, 'used', 1, $2, $3, 'Automatisch durch n8n Workflow')`,
      [company_id, scan_id || null, lead_id || null]
    );

    return res.json({ success: true, credits_remaining: remaining - 1 });
  } catch (err) {
    console.error("[credits/use]", err.message);
    return res.status(500).json({ error: "Interner Fehler" });
  }
});

app.post("/credits/add", async (req, res) => {
  const internalKey = req.headers["x-internal-key"];
  if (!internalKey || internalKey !== INTERNAL_API_KEY) {
    return res.status(401).json({ error: "Nicht autorisiert" });
  }

  try {
    const { company_id, amount, note } = req.body;
    if (!company_id || !amount || amount <= 0) {
      return res.status(400).json({ error: "company_id und amount (>0) erforderlich" });
    }

    await pool.query(
      "UPDATE companies SET credits_total = credits_total + $1 WHERE id = $2",
      [amount, company_id]
    );

    await pool.query(
      "INSERT INTO credit_logs (company_id, action, amount, note) VALUES ($1, 'added', $2, $3)",
      [company_id, amount, note || "Manuell hinzugefügt"]
    );

    const updated = await pool.query(
      "SELECT credits_total, credits_used FROM companies WHERE id = $1",
      [company_id]
    );

    return res.json({
      success: true,
      credits_total: updated.rows[0].credits_total,
      credits_remaining: updated.rows[0].credits_total - updated.rows[0].credits_used
    });
  } catch (err) {
    console.error("[credits/add]", err.message);
    return res.status(500).json({ error: "Interner Fehler" });
  }
});

app.get("/credits/log", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const limit = parsePositiveInt(req.query.limit, 50, 200);

    if (!companyId) {
      return res.status(400).json({ error: "company_id fehlt" });
    }

    const result = await pool.query(
      `SELECT cl.id, cl.action, cl.amount, cl.scan_id, cl.lead_id,
              cl.note, cl.created_at, l.lead_name
       FROM credit_logs cl
       LEFT JOIN leads l ON l.id = cl.lead_id
       WHERE cl.company_id = $1
       ORDER BY cl.created_at DESC
       LIMIT $2`,
      [companyId, limit]
    );

    return res.json({ logs: result.rows, total: result.rows.length });
  } catch (err) {
    console.error("[credits/log]", err.message);
    return res.status(500).json({ error: "Interner Fehler" });
  }
});

app.post("/credits/reset-all", async (req, res) => {
  const secret = req.headers["x-reset-secret"];
  if (!secret || secret !== RESET_SECRET) {
    return res.status(401).json({ error: "Nicht autorisiert" });
  }

  try {
    await pool.query(`
      UPDATE companies
      SET credits_used = 0,
          credits_total = plan_credits,
          next_reset = NOW() + INTERVAL '1 month'
    `);

    await pool.query(`
      INSERT INTO credit_logs (company_id, action, amount, note)
      SELECT id, 'reset', plan_credits, 'Monatlicher Reset'
      FROM companies
    `);

    return res.json({ success: true, message: "Alle Credits zurückgesetzt" });
  } catch (err) {
    console.error("[credits/reset-all]", err.message);
    return res.status(500).json({ error: "Interner Fehler" });
  }
});

app.get("/scans", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const limit = parsePositiveInt(req.query.limit, 50, 200);

    let query = `
      SELECT id, company_id, industry, region, lead_limit, status,
             total_found, total_processed, total_inserted, total_failed,
             error_message, started_at, finished_at, created_at
      FROM scans
    `;
    const params = [];

    if (companyId) {
      query += " WHERE company_id = $1";
      params.push(companyId);
    }

    query += ` ORDER BY id DESC LIMIT $${params.length + 1}`;
    params.push(limit);

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error("[scans]", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/scans/:id", checkJwt, async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = getCompanyId(req);

    const result = await pool.query(
      `SELECT id, company_id, industry, region, lead_limit, status,
              total_found, total_processed, total_inserted, total_failed,
              error_message, started_at, finished_at, created_at
       FROM scans
       WHERE id = $1 AND company_id = $2`,
      [id, companyId]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: "Scan not found" });
    res.json(result.rows[0]);
  } catch (error) {
    console.error("[scans/:id]", error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/scans", checkJwt, async (req, res) => {
  let scanStage = "request_validation";
  let createdScanId = null;

  try {
    const companyId = getCompanyId(req);
    const { industry, region, lead_limit, county } = req.body;

    if (!companyId || !industry || !region || !lead_limit) {
      return res.status(400).json({
        error: "industry, region und lead_limit sind erforderlich"
      });
    }

    if (companyId === COMPANY_IDS.ISY_MARKETING && !String(county || "").trim()) {
      return res.status(400).json({ error: "Für Company 7 muss ein Landkreis ausgewählt werden." });
    }

    scanStage = "credit_check";
    const creditCheck = await pool.query(
      "SELECT credits_total, credits_used, (credits_total - credits_used) AS credits_remaining FROM companies WHERE id = $1",
      [companyId]
    );

    if (creditCheck.rows.length === 0) {
      return res.status(404).json({ error: "Company nicht gefunden" });
    }

    const { credits_remaining } = creditCheck.rows[0];

    if (credits_remaining <= 0) {
      return res.status(402).json({
        error: "Keine Credits verfügbar. Bitte warte bis zum nächsten Reset.",
        credits_remaining: 0,
        can_scan: false
      });
    }

    const effectiveLimit = Math.min(parseInt(lead_limit, 10), parseInt(credits_remaining, 10));

    scanStage = "create_scan";
    const scanInsertSql = `
      INSERT INTO scans (company_id, industry, region, county, lead_limit, status, created_at)
      VALUES ($1, $2, $3, $4, $5, 'queued', NOW())
      RETURNING *
    `;
    const scanInsertValues = [companyId, industry, region, companyId === COMPANY_IDS.ISY_MARKETING ? (String(county || '').trim() || null) : null, effectiveLimit];
    let insertResult;

    try {
      insertResult = await pool.query(scanInsertSql, scanInsertValues);
    } catch (insertError) {
      const isScanPrimaryKeyConflict =
        insertError.code === "23505" &&
        insertError.constraint === "scans_pkey";

      if (!isScanPrimaryKeyConflict) throw insertError;

      scanStage = "repair_scan_id_sequence";
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("LOCK TABLE scans IN SHARE ROW EXCLUSIVE MODE");
        await client.query(
          `SELECT setval(
             pg_get_serial_sequence('scans', 'id'),
             COALESCE((SELECT MAX(id) FROM scans), 0) + 1,
             false
           )`
        );
        insertResult = await client.query(scanInsertSql, scanInsertValues);
        await client.query("COMMIT");
      } catch (repairError) {
        await client.query("ROLLBACK").catch(() => {});
        throw repairError;
      } finally {
        client.release();
      }
    }

    const newScan = insertResult.rows[0];
    createdScanId = newScan.id;

    let webhookResult = { sent: false };
    const isVFScan = Number(companyId) === COMPANY_IDS.VIRALITYFILMS;
    const isRC360Scan = Number(companyId) === COMPANY_IDS.RC360;
    const isISYScan = Number(companyId) === COMPANY_IDS.ISY_MARKETING;

    if (isVFScan || isRC360Scan || isISYScan) {
      const minEmployees = isVFScan
        ? parsePositiveInt(req.body.min_employees, 51, 100000)
        : parsePositiveInt(req.body.min_employees, 1, 100000);
      const maxEmployees = isVFScan
        ? parsePositiveInt(req.body.max_employees, 200, 100000)
        : parsePositiveInt(req.body.max_employees, 100000, 100000);
      const cityOverride = String(req.body.city || "").trim();
      const countyOverride = String(req.body.county || "").trim();
      const source = String(req.body.source || (isVFScan ? "apollo_outscraper" : "implisense_serper")).trim();
      const canonicalScanUrl = `${N8N_BASE}/${isVFScan ? "vf-maps-scraper" : isISYScan ? "isy-dashboard-scan" : "rc360-dashboard-scan"}`;
      const scanUrls = [...new Set([
        isVFScan ? process.env.N8N_VF_SCAN_WEBHOOK_URL : isISYScan ? process.env.N8N_ISY_SCAN_WEBHOOK_URL : N8N_RC360_SCAN_WEBHOOK_URL,
        canonicalScanUrl
      ].filter(Boolean))];

      if (minEmployees > maxEmployees) {
        await pool.query(
          "UPDATE scans SET status = 'failed', error_message = $1 WHERE id = $2 AND company_id = $3",
          ["min_employees darf nicht größer als max_employees sein", newScan.id, companyId]
        ).catch(() => {});
        return res.status(400).json({
          error: "Mitarbeiter (von) darf nicht größer als Mitarbeiter (bis) sein."
        });
      }

      if (isISYScan) {
        await pool.query(
          "UPDATE scans SET city = $1, min_employees = $2, max_employees = $3 WHERE id = $4 AND company_id = $5",
          [cityOverride || null, minEmployees, maxEmployees, newScan.id, companyId]
        );
      }

      const payload = {
        scan_id: newScan.id,
        company_id: companyId,
        industry: newScan.industry,
        region: newScan.region,
        county: countyOverride || null,
        city: cityOverride || null,
        lead_limit: newScan.lead_limit,
        min_employees: minEmployees,
        max_employees: maxEmployees,
        source
      };

      scanStage = isVFScan ? "start_company3_workflow" : isISYScan ? "start_company7_workflow" : "start_company6_workflow";
      const workflowAttempts = [];

      for (const scanUrl of scanUrls) {
        try {
          const webhookResponse = await safeFetch(scanUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
              ? AbortSignal.timeout(20000)
              : undefined
          });
          const responseText = await webhookResponse.text();

          workflowAttempts.push({
            url: scanUrl,
            status: webhookResponse.status,
            details: responseText.slice(0, 500)
          });

          if (webhookResponse.ok) {
            webhookResult = {
              sent: true,
              status: webhookResponse.status,
              mode: isVFScan ? "vf-maps-scraper" : isISYScan ? "isy-dashboard-scan" : "rc360-dashboard-scan",
              url: scanUrl
            };
            break;
          }
        } catch (webhookError) {
          workflowAttempts.push({
            url: scanUrl,
            error: webhookError.message
          });
        }
      }

      if (!webhookResult.sent) {
        await pool.query(
          "UPDATE scans SET status = 'failed', error_message = $1 WHERE id = $2 AND company_id = $3",
          [JSON.stringify(workflowAttempts).slice(0, 4000), newScan.id, companyId]
        ).catch(() => {});

        return res.status(502).json({
          error: isVFScan
            ? "Company-3-Workflow konnte nicht gestartet werden."
            : isISYScan
              ? "Company-7-WF01 konnte nicht gestartet werden."
              : "Company-6-Workflow konnte nicht gestartet werden.",
          stage: scanStage,
          attempts: workflowAttempts
        });
      }
    } else {
      const webhookUrl = N8N_SCAN_WEBHOOK_URL || `${N8N_BASE}/scan-start`;
      if (webhookUrl) {
        try {
          const webhookResponse = await safeFetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              scan_id: newScan.id,
              company_id: newScan.company_id,
              industry: newScan.industry,
              region: newScan.region,
              lead_limit: newScan.lead_limit
            })
          });
          webhookResult = { sent: true, status: webhookResponse.status };
        } catch (webhookError) {
          webhookResult = { sent: false, error: webhookError.message };
        }
      }
    }

    res.status(201).json({
      scan: newScan,
      webhook: webhookResult,
      credits_remaining
    });
  } catch (error) {
    console.error("[scans post]", {
      stage: scanStage,
      scan_id: createdScanId,
      message: error.message,
      stack: error.stack
    });

    if (createdScanId) {
      await pool.query(
        "UPDATE scans SET status = 'failed', error_message = $1 WHERE id = $2",
        [`${scanStage}: ${error.message}`.slice(0, 4000), createdScanId]
      ).catch(() => {});
    }

    res.status(500).json({
      error: error.message,
      stage: scanStage,
      scan_id: createdScanId
    });
  }
});

app.post("/scan/start", checkJwt, async (req, res) => {
  req.url = "/scans";
  app._router.handle(req, res, () => {});
});

app.post("/contacts/import", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (Number(companyId) === COMPANY_IDS.ISY_MARKETING) {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const csv = typeof req.body?.csv === "string" ? req.body.csv : "";
      const parsed = rows.length ? rows : csv.split(/\r?\n/).filter(Boolean).map(line => {
        const values = line.split(",").map(value => value.trim().replace(/^"|"$/g, ""));
        return { lead_name: values[0], website: values[1], status: values[2] };
      });
      const input = parsed.filter(row => String(row.lead_name || row.company_name || "").trim() && String(row.website || row.website_url || "").trim() && String(row.lead_name || "").toLowerCase() !== "lead_name");
      if (!input.length) return res.status(400).json({ success: false, message: "Mindestens lead_name und website werden benötigt." });
      let inserted = 0;
      for (const row of input) {
        const name = String(row.lead_name || row.company_name).trim();
        const website = String(row.website || row.website_url).trim();
        const result = await pool.query(`INSERT INTO leads (company_id, lead_name, website, status, source_pipeline, call_approved, created_at, updated_at)
          SELECT $1,$2,$3,COALESCE(NULLIF($4,''),'ready_for_analysis'),'manual_csv',FALSE,NOW(),NOW()
          WHERE NOT EXISTS (SELECT 1 FROM leads WHERE company_id=$1 AND lower(regexp_replace(website,'^https?://(www\\.)?','','i'))=lower(regexp_replace($3,'^https?://(www\\.)?','','i')))
          RETURNING id`, [COMPANY_IDS.ISY_MARKETING, name, website, String(row.status || "ready_for_analysis")]);
        if (result.rowCount) inserted += 1;
      }
      return res.json({ success: true, inserted, updated: 0, valid_contacts: input.length, analysis_started: false });
    }
    if (Number(companyId) !== COMPANY_IDS.KOPIETZ_KI) {
      return res.status(403).json({ success: false, message: "CSV-Import ist nur für Company 1 aktiviert." });
    }
    const csv = typeof req.body?.csv === "string" ? req.body.csv : "";
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    const importListName = String(req.body?.list_name || req.body?.import_list_name || req.body?.filename || "HubSpot CSV Import").trim();
    const importListKey = `k1_import_${importListName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 54) || "hubspot_csv"}`;
    if (!csv && !rows) {
      return res.status(400).json({ success: false, message: "CSV-Text oder rows-Array fehlt." });
    }
    const webhookRes = await safeFetch(N8N_K1_WF01_IMPORT_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-token": N8N_INTERNAL_TOKEN
      },
      body: JSON.stringify({
        company_id: COMPANY_IDS.KOPIETZ_KI,
        filename: req.body?.filename || null,
        list_name: importListName,
        list_key: importListKey,
        csv,
        rows
      })
    });
    const text = await webhookRes.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : {}; } catch (_) { payload = { raw: text }; }
    if (!webhookRes.ok) {
      return res.status(500).json({ success: false, message: "WF01 Import konnte nicht gestartet werden.", details: payload });
    }
    return res.json({ success: true, ...(payload || {}) });
  } catch (error) {
    console.error("[contacts/import]", error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

app.post("/analysis/start-selected", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: "Keine company_id im Token gefunden."
      });
    }

    const { lead_ids, requested_by, campaign_name, campaign_segment, campaign_offer } = req.body;
    const analysisOnly = Number(companyId) === COMPANY_IDS.ISY_MARKETING && req.body.analysis_only === true;

    if (!Array.isArray(lead_ids) || lead_ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Keine Leads ausgewählt."
      });
    }

    const uniqueLeadIds = [...new Set(lead_ids.map(Number).filter(Boolean))];

    if (uniqueLeadIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Keine gültigen Lead-IDs übergeben."
      });
    }

    const companyResult = await pool.query(
      `SELECT id, company_name, credits_total, credits_used,
              (credits_total - credits_used) AS credits_remaining,
              COALESCE(features, '{}'::jsonb) AS features
       FROM companies
       WHERE id = $1`,
      [companyId]
    );

    if (companyResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Company nicht gefunden."
      });
    }

    const company = companyResult.rows[0];
    const policy = getSelectedAnalysisPolicy(companyId);
    if (Number(companyId) === COMPANY_IDS.ISY_MARKETING && !analysisOnly && process.env.ISY_OUTREACH_ENABLED !== "true") {
      return res.status(409).json({
        success: false,
        message: "Company-7-Outreach ist noch nicht konfiguriert. Bitte zunächst 'Nur Analyse testen' auswählen."
      });
    }
    if (!policy.enabled) {
      return res.status(403).json({
        success: false,
        message: "Ausgewählte Analyse ist für diese Company nicht aktiviert."
      });
    }

    if (uniqueLeadIds.length > policy.maxLeads) {
      return res.status(400).json({
        success: false,
        message: `Bitte maximal ${policy.maxLeads} Leads pro Analyse-Run auswählen.`
      });
    }

    const selectedSplit = getSelectedLeadSplit(policy, uniqueLeadIds);
    const creditsToUse = selectedSplit.creditsToUse;

    if (Number(company.credits_remaining) < creditsToUse) {
      return res.status(400).json({
        success: false,
        message: `Nicht genug Credits. Verfügbar: ${company.credits_remaining}, benötigt: ${creditsToUse}.`
      });
    }

    const leadsResult = await pool.query(
      `SELECT id, status, call_approved, email, final_email, findymail_email
       FROM leads
       WHERE company_id = $1
         AND id = ANY($2::int[])`,
      [companyId, uniqueLeadIds]
    );

    const foundIds = leadsResult.rows.map(row => Number(row.id));
    const missingIds = uniqueLeadIds.filter(id => !foundIds.includes(id));

    if (missingIds.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Einige Leads wurden nicht gefunden oder gehören nicht zu dieser Company.",
        missing_ids: missingIds
      });
    }

    // Ausschließlich Company 3 / Viralityfilms:
    // telefonische Freigabe + E-Mail sind zwingend erforderlich.
    if (policy.requiresCallApproval) {
      const notApproved = leadsResult.rows.filter(row =>
        row.call_approved !== true || !(row.email || row.final_email || row.findymail_email)
      );
      if (notApproved.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Einige Leads haben keine Anruf-Freigabe oder fehlende E-Mail. Bitte erst freigeben.",
          not_approved_ids: notApproved.map(r => r.id)
        });
      }
    }

    const invalidLeads = leadsResult.rows.filter(row => !policy.allowedStatuses.includes(row.status));

    if (invalidLeads.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Einige Leads können nicht analysiert werden, weil sie bereits verarbeitet werden oder abgeschlossen sind.",
        invalid_leads: invalidLeads
      });
    }

    // Kein Fallback zwischen Kunden-Workflows:
    // Jeder Tenant verwendet ausschließlich seinen eigenen Webhook.
    const selectedWebhookUrl = policy.webhookUrl;

    if (!selectedWebhookUrl) {
      return res.status(500).json({
        success: false,
        message: "Webhook-URL fehlt im Backend."
      });
    }

    const requestedByValue = requested_by || getUserEmail(req) || "dashboard";
    const requests = [];
    const chunkSize = policy.webhookChunkSize || 50;

    if (policy.key === "company4_recruiting") {
      const selectionBatchId = `c4_dashboard_${Date.now()}`;

      for (const leadIds of chunkArray(selectedSplit.videoLeadIds, chunkSize)) {
        requests.push({
          company_id: companyId,
          lead_ids: leadIds,
          lead_typ: "video",
          skip_credits: false,
          requested_by: requestedByValue,
          selection_batch_id: selectionBatchId
        });
      }

      for (const leadIds of chunkArray(selectedSplit.emailOnlyLeadIds, chunkSize)) {
        requests.push({
          company_id: companyId,
          lead_ids: leadIds,
          lead_typ: "email_only",
          skip_credits: true,
          requested_by: requestedByValue,
          selection_batch_id: selectionBatchId
        });
      }
    } else {
      const k1CampaignName = Number(companyId) === COMPANY_IDS.KOPIETZ_KI
        ? String(campaign_name || "").trim()
        : "";
      const k1CampaignSegment = Number(companyId) === COMPANY_IDS.KOPIETZ_KI
        ? String(campaign_segment || "").trim()
        : "";
      const k1CampaignOffer = Number(companyId) === COMPANY_IDS.KOPIETZ_KI
        ? String(campaign_offer || "").trim()
        : "";
      for (const leadIds of chunkArray(uniqueLeadIds, chunkSize)) {
        requests.push({
          company_id: companyId,
          lead_ids: leadIds,
          requested_by: requestedByValue,
          analysis_only: analysisOnly,
          outreach_enabled: Number(companyId) === COMPANY_IDS.ISY_MARKETING && !analysisOnly && process.env.ISY_OUTREACH_ENABLED === "true",
          selection_batch_id: k1CampaignName
            ? `k1_${Date.now()}_${k1CampaignName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40)}`
            : undefined,
          campaign_name: k1CampaignName || undefined,
          campaign_segment: k1CampaignSegment || undefined,
          campaign_offer: k1CampaignOffer || undefined
        });
      }
    }

    const startedRuns = [];

    for (const payload of requests) {
      const webhookRes = await safeFetch(selectedWebhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-internal-token": N8N_INTERNAL_TOKEN
        },
        body: JSON.stringify(payload)
      });

      if (!webhookRes.ok) {
        const text = await webhookRes.text();

        return res.status(500).json({
          success: false,
          message: "WF02 konnte nicht gestartet werden.",
          failed_payload: payload,
          details: text
        });
      }

      startedRuns.push({
        lead_typ: payload.lead_typ || policy.key,
        count: payload.lead_ids.length,
        status: webhookRes.status
      });
    }

    return res.json({
      success: true,
      queued_count: uniqueLeadIds.length,
      lead_ids: uniqueLeadIds,
      video_count: selectedSplit.videoLeadIds.length,
      email_only_count: selectedSplit.emailOnlyLeadIds.length,
      credits_to_use: creditsToUse,
      runs_started: startedRuns,
      analysis_profile: policy.key,
      analysis_only: analysisOnly
    });
  } catch (error) {
    console.error("analysis/start-selected error:", error);

    return res.status(500).json({
      success: false,
      message: "Interner Fehler beim Starten der Analyse.",
      error: error.message
    });
  }
});

// Ausschließlich Company 2: bis zu 700 aktive Leads in einer DB-Operation
// archivieren. Die company_id kommt nur aus dem verifizierten JWT-Kontext.
app.post("/leads/archive-selected", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (Number(companyId) !== COMPANY_IDS.BRAND4SOCIAL) {
      return res.status(403).json({
        success: false,
        message: "Sammelarchivierung ist ausschließlich für Company 2 aktiviert."
      });
    }

    const leadIds = [...new Set(
      (Array.isArray(req.body?.lead_ids) ? req.body.lead_ids : [])
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0)
    )];

    if (leadIds.length === 0) {
      return res.status(400).json({ success: false, message: "Keine gültigen Lead-IDs übergeben." });
    }
    if (leadIds.length > 700) {
      return res.status(400).json({
        success: false,
        message: "Für Company 2 können maximal 700 Leads gleichzeitig archiviert werden."
      });
    }

    const result = await pool.query(
      `UPDATE leads
       SET status = 'archived',
           updated_at = NOW()
       WHERE company_id = $1
         AND id = ANY($2::int[])
         AND NOT (
           COALESCE(status, '') = ANY($3::text[])
           OR COALESCE(crm_status, '') = ANY($3::text[])
         )
       RETURNING id`,
      [COMPANY_IDS.BRAND4SOCIAL, leadIds, ARCHIVED_LEAD_STATUSES]
    );

    return res.json({
      success: true,
      requested_count: leadIds.length,
      archived_count: result.rows.length,
      lead_ids: result.rows.map(row => Number(row.id))
    });
  } catch (error) {
    console.error("[leads/archive-selected]", error);
    return res.status(500).json({ success: false, message: "Sammelarchivierung fehlgeschlagen.", error: error.message });
  }
});

app.get("/leads", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const isKopietzCompany = Number(companyId) === COMPANY_IDS.KOPIETZ_KI;
    const isBrand4SocialCompany = Number(companyId) === COMPANY_IDS.BRAND4SOCIAL;
    const defaultLeadLimit = isKopietzCompany ? 8000 : isBrand4SocialCompany ? 700 : 500;
    const maxLeadLimit = isKopietzCompany ? 8000 : isBrand4SocialCompany ? 700 : 1000;
    const limit = parsePositiveInt(req.query.limit, defaultLeadLimit, maxLeadLimit);
    const page = parsePositiveInt(req.query.page, 1);
    const offset = (page - 1) * limit;
    const scan_id = req.query.scan_id;
    const archiveMode = getArchiveMode(req.query.archived);

    let where = [];
    let params = [];

    if (companyId) {
      where.push(`company_id = $${params.length + 1}`);
      params.push(companyId);
    }

    if (scan_id) {
      where.push(`scan_id = $${params.length + 1}`);
      params.push(scan_id);
    }

    const archiveParamIndex = params.length + 1;
    if (archiveMode === "archived") {
      where.push(`(COALESCE(status, '') = ANY($${archiveParamIndex}::text[]) OR COALESCE(crm_status, '') = ANY($${archiveParamIndex}::text[]))`);
      params.push(ARCHIVED_LEAD_STATUSES);
    } else if (archiveMode === "active") {
      where.push(`NOT (COALESCE(status, '') = ANY($${archiveParamIndex}::text[]) OR COALESCE(crm_status, '') = ANY($${archiveParamIndex}::text[]))`);
      params.push(ARCHIVED_LEAD_STATUSES);
    }

    const whereStr = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const result = await pool.query(
      `SELECT l.*
       FROM leads l
       ${whereStr}
       ORDER BY opportunity_score DESC NULLS LAST, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Leads error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/leads/stats", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const where = companyId ? "WHERE company_id = $1" : "";
    const params = companyId ? [companyId] : [];
    const activeCondition = `NOT (COALESCE(status, '') = ANY($${params.length + 1}::text[]) OR COALESCE(crm_status, '') = ANY($${params.length + 1}::text[]))`;
    const archivedCondition = `(COALESCE(status, '') = ANY($${params.length + 1}::text[]) OR COALESCE(crm_status, '') = ANY($${params.length + 1}::text[]))`;
    const statsParams = [...params, ARCHIVED_LEAD_STATUSES];

    const result = await pool.query(
      `SELECT
        COUNT(CASE WHEN ${activeCondition} THEN 1 END) AS total,
        COUNT(CASE WHEN ${activeCondition} AND (contact_person IS NOT NULL OR managing_director IS NOT NULL) THEN 1 END) AS asp_found,
        COUNT(CASE WHEN ${activeCondition} AND (findymail_email IS NOT NULL OR email IS NOT NULL OR final_email IS NOT NULL) THEN 1 END) AS email_found,
        COUNT(CASE WHEN ${activeCondition} AND priority = 'A' THEN 1 END) AS a_leads,
        ROUND(AVG(CASE WHEN ${activeCondition} THEN opportunity_score END)) AS avg_score,
        COUNT(CASE WHEN ${activeCondition} AND (video_status IN ('completed', 'ready') OR video_url IS NOT NULL) THEN 1 END) AS videos,
        COUNT(CASE WHEN ${activeCondition} AND (outreach_status IN ('sent', 'active', 'email_sent', 'email_opened', 'email_clicked', 'replied') OR status = 'outreach_active') THEN 1 END) AS outreach_sent,
        COUNT(CASE WHEN ${archivedCondition} THEN 1 END) AS archived
       FROM leads ${where}`,
      statsParams
    );

    const row = result.rows[0];
    res.json({
      total: parseInt(row.total, 10) || 0,
      asp_found: parseInt(row.asp_found, 10) || 0,
      email_found: parseInt(row.email_found, 10) || 0,
      a_leads: parseInt(row.a_leads, 10) || 0,
      avg_score: parseInt(row.avg_score, 10) || 0,
      videos: parseInt(row.videos, 10) || 0,
      outreach_sent: parseInt(row.outreach_sent, 10) || 0,
      archived: parseInt(row.archived, 10) || 0
    });
  } catch (error) {
    console.error("[leads/stats]", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/leads/reminders/due", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (!SALES_CRM_COMPANY_IDS.includes(Number(companyId))) {
      return res.json([]);
    }

    const result = await pool.query(
      `SELECT id, lead_name,
              crm_next_step AS next_step,
              crm_follow_up AS follow_up
       FROM leads
       WHERE company_id = $1
         AND crm_follow_up IS NOT NULL
         AND crm_follow_up <= NOW()
         AND crm_reminded_at IS NULL
         AND (crm_snoozed_until IS NULL OR crm_snoozed_until <= NOW())
       ORDER BY crm_follow_up ASC
       LIMIT 10`,
      [companyId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error("[leads/reminders/due]", error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/leads/:id/reminder-ack", checkJwt, async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = getCompanyId(req);
    const action = String(req.body?.action || "done");
    if (!["done", "open", "snooze"].includes(action)) {
      return res.status(400).json({ error: "Ungültige Erinnerungsaktion." });
    }

    const result = await pool.query(
      `UPDATE leads
       SET crm_reminded_at = CASE WHEN $3 = 'snooze' THEN NULL ELSE NOW() END,
           crm_snoozed_until = CASE
             WHEN $3 = 'snooze' THEN NOW() + INTERVAL '15 minutes'
             ELSE NULL
           END,
           updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING id, crm_follow_up AS follow_up,
                 crm_reminded_at, crm_snoozed_until`,
      [id, companyId, action]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Lead not found" });
    res.json(result.rows[0]);
  } catch (error) {
    console.error("[leads/:id/reminder-ack]", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/leads/:id", checkJwt, async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = getCompanyId(req);

    const leadResult = await pool.query(
      `SELECT *,
              crm_owner AS owner,
              crm_next_step AS next_step,
              crm_follow_up AS follow_up
       FROM leads
       WHERE id = $1 AND company_id = $2`,
      [id, companyId]
    );

    if (leadResult.rows.length === 0) {
      return res.status(404).json({ error: "Lead not found" });
    }

    const auditResult = await pool.query(
      "SELECT * FROM audits WHERE lead_id = $1 ORDER BY id DESC LIMIT 1",
      [id]
    );

    res.json({ ...leadResult.rows[0], audit: auditResult.rows[0] || null });
  } catch (error) {
    console.error("[leads/:id]", error);
    res.status(500).json({ error: error.message });
  }
});

// RC360 / Company 6: Kontakt in Dialfire anlegen oder aktualisieren und
// anschließend den konfigurierten Dialfire-Arbeitsbereich öffnen.
app.post("/leads/:id/dialfire/prepare", checkJwt, async (req, res) => {
  const companyId = getCompanyId(req);
  const leadId = Number(req.params.id);

  if (Number(companyId) !== COMPANY_IDS.RC360) {
    return res.status(403).json({ success: false, message: "Dialfire ist ausschließlich für Company 6 aktiviert." });
  }
  if (!Number.isInteger(leadId) || leadId <= 0) {
    return res.status(400).json({ success: false, message: "Ungültige lead_id." });
  }
  if (!N8N_RC360_DIALFIRE_PREPARE_WEBHOOK_URL) {
    return res.status(503).json({ success: false, message: "Dialfire-Workflow-URL fehlt im Backend." });
  }
  if (!N8N_INTERNAL_TOKEN) {
    return res.status(503).json({ success: false, message: "N8N_INTERNAL_TOKEN fehlt im Backend." });
  }

  try {
    const leadResult = await pool.query(
      `SELECT *, lead_name AS company_name
       FROM leads
       WHERE id = $1 AND company_id = $2`,
      [leadId, COMPANY_IDS.RC360]
    );

    if (!leadResult.rows.length) {
      return res.status(404).json({ success: false, message: "Lead nicht gefunden." });
    }

    const lead = leadResult.rows[0];
    const phone = cleanString(lead.phone);
    if (!phone) {
      return res.status(400).json({ success: false, message: "Für diesen Lead ist keine Telefonnummer hinterlegt." });
    }

    const requestedBy = getUserEmail(req) || "dashboard";
    const requestedAt = new Date().toISOString();

    await pool.query(
      `UPDATE leads
       SET dialfire_call_requested_at = $1::timestamptz,
           dialfire_call_requested_by = $2,
           dialfire_last_error = NULL,
           updated_at = NOW()
       WHERE id = $3 AND company_id = $4`,
      [requestedAt, requestedBy, leadId, COMPANY_IDS.RC360]
    );

    const webhookResponse = await safeFetch(N8N_RC360_DIALFIRE_PREPARE_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-token": N8N_INTERNAL_TOKEN
      },
      body: JSON.stringify({
        company_id: COMPANY_IDS.RC360,
        lead_id: leadId,
        requested_by: requestedBy,
        requested_at: requestedAt,
        lead: {
          id: lead.id,
          lead_name: lead.lead_name,
          company_name: lead.company_name || lead.lead_name,
          contact_person: lead.contact_person || lead.managing_director || "",
          first_name: lead.inhaber_vorname || "",
          last_name: lead.inhaber_nachname || "",
          email: lead.email || lead.final_email || lead.findymail_email || "",
          phone,
          website: lead.website || "",
          industry: lead.industry || "",
          region: lead.region || "",
          street: lead.street || "",
          postal_code: lead.postal_code || "",
          city: lead.city || "",
          priority: lead.priority || "",
          opportunity_score: lead.opportunity_score ?? null,
          sales_hook: lead.final_sales_hook || lead.sales_hook || "",
          marketing_analysis: lead.marketing_analysis || "",
          crm_owner: lead.crm_owner || "",
          crm_status: lead.crm_status || "",
          dialfire_contact_id: lead.dialfire_contact_id || "",
          dialfire_external_ref: lead.dialfire_external_ref || ""
        }
      })
    });

    const responseText = await webhookResponse.text();
    let workflowPayload = {};
    try {
      workflowPayload = responseText ? JSON.parse(responseText) : {};
    } catch (_) {
      workflowPayload = { details: responseText };
    }

    if (!webhookResponse.ok || workflowPayload.success === false) {
      const details = workflowPayload.message || workflowPayload.error || workflowPayload.details || `HTTP ${webhookResponse.status}`;
      await pool.query(
        `UPDATE leads
         SET dialfire_last_error = $1,
             updated_at = NOW()
         WHERE id = $2 AND company_id = $3`,
        [String(details).slice(0, 2000), leadId, COMPANY_IDS.RC360]
      );
      return res.status(502).json({ success: false, message: "Dialfire konnte nicht vorbereitet werden.", details });
    }

    return res.json({
      success: true,
      lead_id: leadId,
      requested_at: requestedAt,
      ...workflowPayload
    });
  } catch (error) {
    console.error("[dialfire prepare]", error);
    await pool.query(
      `UPDATE leads
       SET dialfire_last_error = $1,
           updated_at = NOW()
       WHERE id = $2 AND company_id = $3`,
      [String(error.message || error).slice(0, 2000), leadId, COMPANY_IDS.RC360]
    ).catch(() => {});
    return res.status(500).json({ success: false, message: error.message || "Dialfire-Vorbereitung fehlgeschlagen." });
  }
});

// n8n schreibt vorbereitete Kontakte, Gesprächsergebnisse und Sync-Events
// ausschließlich für Company 6 über diesen internen Endpunkt zurück.
app.post("/internal/dialfire/events", requireN8nInternalToken, async (req, res) => {
  const body = req.body || {};
  const companyId = Number(body.company_id);
  const externalRef = cleanString(body.external_ref || body.externalRef);
  const leadIdFromRef = Number((externalRef.match(/^rc360:lead:(\d+)$/) || [])[1]);
  const leadId = Number(body.lead_id || leadIdFromRef);

  if (companyId !== COMPANY_IDS.RC360) {
    return res.status(403).json({ success: false, message: "Nur company_id 6 ist zulässig." });
  }
  if (!Number.isInteger(leadId) || leadId <= 0) {
    return res.status(400).json({ success: false, message: "Gültige lead_id oder RC360 external_ref fehlt." });
  }

  const eventType = cleanString(body.event_type || "result").toLowerCase();
  const status = cleanString(body.status);
  const statusDetail = cleanString(body.status_detail || body.statusDetail);
  const rawOccurredAt = cleanString(body.occurred_at || body.occurredAt);
  const occurredAt = rawOccurredAt && !Number.isNaN(Date.parse(rawOccurredAt))
    ? new Date(rawOccurredAt).toISOString()
    : new Date().toISOString();
  const callOccurredAt = eventType === "prepared" ? "" : occurredAt;
  const rawFollowUpAt = cleanString(body.follow_up_at || body.followUpAt);
  const followUpAt = rawFollowUpAt && !Number.isNaN(Date.parse(rawFollowUpAt))
    ? new Date(rawFollowUpAt).toISOString()
    : "";
  const recordingUrl = cleanString(body.recording_url || body.recordingUrl);
  const hasDuration = body.duration_seconds !== null && body.duration_seconds !== undefined && body.duration_seconds !== "";
  const durationSeconds = hasDuration && Number.isFinite(Number(body.duration_seconds))
    ? Math.max(0, Math.round(Number(body.duration_seconds)))
    : null;
  const allowedCrmStatuses = new Set(["analyzed", "follow_up", "meeting", "won", "lost", "existing_customer", "no_interest"]);
  const requestedCrmStatus = cleanString(body.crm_status);
  const crmStatus = allowedCrmStatuses.has(requestedCrmStatus) ? requestedCrmStatus : "";
  const rawPayload = body.raw && typeof body.raw === "object" ? body.raw : body;
  const providerEventId = cleanString(body.provider_event_id) || crypto
    .createHash("sha256")
    .update(JSON.stringify([leadId, eventType, status, statusDetail, occurredAt, recordingUrl]))
    .digest("hex");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const leadExists = await client.query(
      "SELECT id FROM leads WHERE id = $1 AND company_id = $2 FOR UPDATE",
      [leadId, COMPANY_IDS.RC360]
    );
    if (!leadExists.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "RC360-Lead nicht gefunden." });
    }

    const insertedEvent = await client.query(
      `INSERT INTO dialfire_call_events
        (company_id, lead_id, provider_event_id, event_type, status, status_detail, occurred_at, payload)
       VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7::timestamptz, $8::jsonb)
       ON CONFLICT (company_id, provider_event_id) DO NOTHING
       RETURNING id`,
      [COMPANY_IDS.RC360, leadId, providerEventId, eventType, status, statusDetail, occurredAt, JSON.stringify(rawPayload)]
    );

    if (!insertedEvent.rows.length) {
      await client.query("COMMIT");
      return res.json({ success: true, duplicate: true, lead_id: leadId, provider_event_id: providerEventId });
    }

    const updatedLead = await client.query(
      `UPDATE leads
       SET dialfire_contact_id = COALESCE(NULLIF($1, ''), dialfire_contact_id),
           dialfire_campaign_id = COALESCE(NULLIF($2, ''), dialfire_campaign_id),
           dialfire_task_name = COALESCE(NULLIF($3, ''), dialfire_task_name),
           dialfire_external_ref = COALESCE(NULLIF($4, ''), dialfire_external_ref),
           dialfire_last_status = COALESCE(NULLIF($5, ''), dialfire_last_status),
           dialfire_status_detail = COALESCE(NULLIF($6, ''), dialfire_status_detail),
           dialfire_agent = COALESCE(NULLIF($7, ''), dialfire_agent),
           dialfire_call_requested_at = CASE WHEN $8 = 'prepared' THEN $9::timestamptz ELSE dialfire_call_requested_at END,
           dialfire_last_called_at = COALESCE(NULLIF($10, '')::timestamptz, dialfire_last_called_at),
           dialfire_call_duration_seconds = COALESCE($11::integer, dialfire_call_duration_seconds),
           dialfire_recording_url = COALESCE(NULLIF($12, ''), dialfire_recording_url),
           dialfire_synced_at = NOW(),
           dialfire_last_error = NULL,
           crm_status = CASE WHEN NULLIF($13, '') IS NOT NULL THEN $13 ELSE crm_status END,
           crm_follow_up = CASE WHEN NULLIF($14, '') IS NOT NULL THEN $14::timestamptz ELSE crm_follow_up END,
           crm_next_step = CASE
                             WHEN NULLIF($14, '') IS NOT NULL THEN COALESCE(NULLIF($15, ''), 'Dialfire Follow-up')
                             ELSE crm_next_step
                           END,
           crm_reminded_at = CASE WHEN NULLIF($14, '') IS NOT NULL THEN NULL ELSE crm_reminded_at END,
           crm_snoozed_until = CASE WHEN NULLIF($14, '') IS NOT NULL THEN NULL ELSE crm_snoozed_until END,
           call_notes = COALESCE(NULLIF($16, ''), call_notes),
           updated_at = NOW()
       WHERE id = $17 AND company_id = $18
       RETURNING id, company_id, crm_status,
                 crm_follow_up AS follow_up,
                 crm_next_step AS next_step,
                 call_notes,
                 dialfire_contact_id, dialfire_external_ref,
                 dialfire_last_status, dialfire_status_detail,
                 dialfire_last_called_at, dialfire_call_duration_seconds,
                 dialfire_recording_url, dialfire_synced_at`,
      [
        cleanString(body.dialfire_contact_id),
        cleanString(body.campaign_id),
        cleanString(body.task_name),
        externalRef,
        status,
        statusDetail,
        cleanString(body.agent),
        eventType,
        occurredAt,
        callOccurredAt,
        durationSeconds,
        recordingUrl,
        crmStatus,
        followUpAt,
        cleanString(body.next_step),
        cleanString(body.notes),
        leadId,
        COMPANY_IDS.RC360
      ]
    );

    await client.query("COMMIT");
    return res.json({
      success: true,
      duplicate: false,
      provider_event_id: providerEventId,
      lead: updatedLead.rows[0]
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[dialfire event]", error);
    return res.status(500).json({ success: false, message: error.message || "Dialfire-Event konnte nicht gespeichert werden." });
  } finally {
    client.release();
  }
});

app.patch("/leads/:id", checkJwt, async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = getCompanyId(req);
    const {
      status, notes,
      call_approved, call_notes,
      email, phone,
      contact_person, managing_director,
      lead_name, street, postal_code, city, industry, website, crm_status,
      owner, next_step, follow_up
    } = req.body;
    const isViralityFilmsCompany = Number(companyId) === COMPANY_IDS.VIRALITYFILMS;
    const isKopietzCompany = Number(companyId) === COMPANY_IDS.KOPIETZ_KI;
    const isRC360Company = Number(companyId) === COMPANY_IDS.RC360;
    const supportsSalesCrm = SALES_CRM_COMPANY_IDS.includes(Number(companyId));
    const hasOwner = Object.prototype.hasOwnProperty.call(req.body, "owner");
    const hasNextStep = Object.prototype.hasOwnProperty.call(req.body, "next_step");
    const hasFollowUp = Object.prototype.hasOwnProperty.call(req.body, "follow_up");
    const hasCrmStatus = Object.prototype.hasOwnProperty.call(req.body, "crm_status");
    const hasStreet = Object.prototype.hasOwnProperty.call(req.body, "street");
    const hasPostalCode = Object.prototype.hasOwnProperty.call(req.body, "postal_code");
    const hasCity = Object.prototype.hasOwnProperty.call(req.body, "city");
    const hasIndustry = Object.prototype.hasOwnProperty.call(req.body, "industry");
    const hasWebsite = Object.prototype.hasOwnProperty.call(req.body, "website");
    const cleanContactPerson = value => {
      const text = String(value || "").trim();
      if (!text || text.length < 3 || text.length > 100) return null;
      if (/\b(system(?:en)?|inhalte|inhalt|keine angabe|unbekannt|firma|unternehmen|geschäftsführung|geschäftsführer|n\/a)\b/i.test(text)) return null;
      const parts = text.split(/\s+/).filter(Boolean);
      return parts.length >= 2 && parts.every(part => /^[\p{L}.'-]+$/u.test(part)) ? text : null;
    };
    const safeContactPerson = Object.prototype.hasOwnProperty.call(req.body, "contact_person")
      ? (cleanContactPerson(contact_person) || "")
      : null;
    const shouldSyncManualEmail = (isViralityFilmsCompany || isKopietzCompany || isRC360Company) &&
      Object.prototype.hasOwnProperty.call(req.body, "email");

    if (supportsSalesCrm && crm_status != null) {
      const allowedStatuses = new Set([
        "analyzed", "follow_up", "meeting", "won", "lost", "existing_customer", "no_interest"
      ]);
      if (isKopietzCompany || isRC360Company) {
        ["email_sent", "email_opened", "bounced", "video_opened"].forEach(statusValue => {
          allowedStatuses.add(statusValue);
        });
      }
      if (!allowedStatuses.has(String(crm_status))) {
        return res.status(400).json({ error: "Ungültiger CRM-Status." });
      }
    }

    const previousLeadResult = await pool.query(
      `SELECT id, call_approved, email, final_email, contact_person
       FROM leads
       WHERE id = $1 AND company_id = $2`,
      [id, companyId]
    );

    if (previousLeadResult.rows.length === 0) {
      return res.status(404).json({ error: "Lead not found" });
    }

    const previousLead = previousLeadResult.rows[0];

    // inhaber_vorname/nachname aus contact_person ableiten wenn geaendert
    let inhaber_vorname = null;
    let inhaber_nachname = null;
    if (safeContactPerson) {
      const parts = safeContactPerson.split(/\s+/).filter(Boolean);
      inhaber_vorname = parts[0] || null;
      inhaber_nachname = parts.slice(1).join(' ') || null;
    }

    const result = await pool.query(
      `UPDATE leads
       SET status            = COALESCE($1, status),
           notes             = COALESCE($2, notes),
           call_approved     = COALESCE($3, call_approved),
           call_notes        = COALESCE($4, call_notes),
           email             = COALESCE($5, email),
           phone             = COALESCE($6, phone),
           contact_person    = COALESCE($7, contact_person),
           managing_director = COALESCE($8, managing_director),
           lead_name         = COALESCE($9, lead_name),
           street            = CASE WHEN $24::boolean THEN NULLIF($25::text, '') ELSE street END,
           postal_code       = CASE WHEN $26::boolean THEN NULLIF($27::text, '') ELSE postal_code END,
           city              = CASE WHEN $28::boolean THEN NULLIF($29::text, '') ELSE city END,
           industry          = CASE WHEN $30::boolean THEN NULLIF($31::text, '') ELSE industry END,
           website           = CASE WHEN $32::boolean THEN NULLIF($33::text, '') ELSE website END,
           inhaber_vorname   = CASE WHEN $7::text IS NOT NULL THEN $10::text ELSE inhaber_vorname END,
           inhaber_nachname  = CASE WHEN $7::text IS NOT NULL THEN $11::text ELSE inhaber_nachname END,
           crm_owner         = CASE WHEN $19::boolean THEN NULLIF($12::text, '') ELSE crm_owner END,
           crm_next_step     = CASE WHEN $20::boolean THEN NULLIF($13::text, '') ELSE crm_next_step END,
           crm_follow_up     = CASE
                                 WHEN $21::boolean THEN NULLIF($14::text, '')::timestamptz
                                 ELSE crm_follow_up
                               END,
           crm_reminded_at   = CASE WHEN $21::boolean THEN NULL ELSE crm_reminded_at END,
           crm_snoozed_until = CASE WHEN $21::boolean THEN NULL ELSE crm_snoozed_until END,
           crm_status        = CASE WHEN $22::boolean THEN $23::text ELSE crm_status END,
           final_email       = CASE WHEN $17::boolean THEN NULLIF($18::text, '') ELSE final_email END,
           final_email_type  = CASE
                                 WHEN $17::boolean THEN
                                   CASE WHEN NULLIF($18::text, '') IS NULL THEN NULL ELSE 'manual' END
                                 ELSE final_email_type
                               END,
           updated_at        = NOW()
       WHERE id = $15 AND company_id = $16
       RETURNING id, lead_name, status, crm_status, notes,
                 crm_owner AS owner,
                 crm_next_step AS next_step,
                 crm_follow_up AS follow_up,
                 call_approved, call_notes,
                 email, phone, contact_person, managing_director,
                 street, postal_code, city, industry, website,
                 inhaber_vorname, inhaber_nachname,
                 final_email, final_email_type,
                 updated_at`,
      [
        status ?? null,
        notes ?? null,
        call_approved ?? null,
        call_notes ?? null,
        email ?? null,
        phone ?? null,
        safeContactPerson,
        safeContactPerson ?? (managing_director ?? null),
        lead_name ?? null,
        inhaber_vorname,
        inhaber_nachname,
        owner ?? null,
        next_step ?? null,
        follow_up ?? null,
        id,
        companyId,
        shouldSyncManualEmail,
        email ?? null,
        hasOwner,
        hasNextStep,
        hasFollowUp,
        hasCrmStatus,
        crm_status ?? null,
        hasStreet, street ?? null,
        hasPostalCode, postal_code ?? null,
        hasCity, city ?? null,
        hasIndustry, industry ?? null,
        hasWebsite, website ?? null
      ]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: "Lead not found" });

    const updatedLead = result.rows[0];

    const normalizeComparableText = value => String(value || "").trim().toLowerCase();
    const previousEmail = normalizeComparableText(previousLead.email || previousLead.final_email);
    const currentEmail = normalizeComparableText(updatedLead.email || updatedLead.final_email);
    const previousContact = normalizeComparableText(previousLead.contact_person);
    const currentContact = normalizeComparableText(updatedLead.contact_person);
    const approvalGrantedNow = previousLead.call_approved !== true && updatedLead.call_approved === true;
    const emailChanged = previousEmail !== currentEmail;
    const contactChanged = previousContact !== currentContact;
    const shouldTriggerVfWf02b = Boolean(
      isViralityFilmsCompany &&
      updatedLead.call_approved === true &&
      (approvalGrantedNow || emailChanged || contactChanged)
    );

    // VF: Erstfreigabe oder geänderter Empfänger erzeugt ein neues Video
    // und startet anschließend den regulären Instantly-Versand.
    if (shouldTriggerVfWf02b) {
      const vfPitchlaneUrl = process.env.N8N_VF_WF02B_WEBHOOK_URL || "";
      if (vfPitchlaneUrl) {
        safeFetch(vfPitchlaneUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-internal-token": N8N_INTERNAL_TOKEN
          },
          body: JSON.stringify({
            lead_id: Number(id),
            company_id: COMPANY_IDS.VIRALITYFILMS,
            lead_name: updatedLead.lead_name,
            contact_person: updatedLead.contact_person,
            email: updatedLead.email || updatedLead.final_email,
            phone: updatedLead.phone,
            regenerate_video: true,
            approval_granted_now: approvalGrantedNow,
            contact_changed: contactChanged,
            email_changed: emailChanged,
            trigger_reason: approvalGrantedNow
              ? "initial_approval"
              : [contactChanged ? "contact_changed" : null, emailChanged ? "email_changed" : null]
                  .filter(Boolean)
                  .join("+"),
            triggered_by: getUserEmail(req) || "dashboard"
          })
        }).then(response => {
          if (!response.ok) {
            console.error("[vf wf02b auto-trigger] HTTP", response.status);
          }
        }).catch(e => console.error("[vf wf02b auto-trigger]", e.message));
      }
    }

    updatedLead.wf02b_triggered = shouldTriggerVfWf02b;
    updatedLead.wf02b_trigger_reason = shouldTriggerVfWf02b
      ? (approvalGrantedNow
          ? "initial_approval"
          : [contactChanged ? "contact_changed" : null, emailChanged ? "email_changed" : null]
              .filter(Boolean)
              .join("+"))
      : null;

    res.json(updatedLead);
  } catch (error) {
    console.error("[leads patch]", error);
    res.status(500).json({ error: error.message });
  }
});

// VF: Bereits versendete E-Mail gezielt erneut über Instantly anstoßen.
// Verwendet ausschließlich eine Instantly-Subsequence und startet weder
// Analyse, Pitchlane noch den regulären WF02 erneut.
app.post("/instantly/resend", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const isKopietzCompany = Number(companyId) === COMPANY_IDS.KOPIETZ_KI;
    const isViralityFilmsCompany = Number(companyId) === COMPANY_IDS.VIRALITYFILMS;
    const isRC360Company = Number(companyId) === COMPANY_IDS.RC360;
    const usesCompany1Resend = isKopietzCompany || isRC360Company;
    const supportsResend = [COMPANY_IDS.KOPIETZ_KI, COMPANY_IDS.VIRALITYFILMS, COMPANY_IDS.RC360].includes(Number(companyId));
    if (!supportsResend) {
      return res.status(403).json({
        success: false,
        message: "Der E-Mail-Wiederholungsversand ist für diese Company nicht verfügbar."
      });
    }

    const leadId = Number(req.body?.lead_id);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return res.status(400).json({ success: false, message: "Gültige lead_id fehlt." });
    }

    const resendSubsequenceId = isKopietzCompany
      ? INSTANTLY_K1_RESEND_SUBSEQUENCE_ID
      : isRC360Company
        ? INSTANTLY_RC360_RESEND_SUBSEQUENCE_ID
        : INSTANTLY_VF_RESEND_SUBSEQUENCE_ID;
    if (!resendSubsequenceId) {
      return res.status(500).json({
        success: false,
        message: "Instantly Resend Subsequence ID fehlt im Backend."
      });
    }

    const requestedContactPerson = cleanString(req.body?.contact_person);
    const requestedLeadName = firstNonEmpty(req.body?.lead_name, req.body?.company_name);
    const requestedEmail = normalizeEmail(req.body?.email);
    const requestedPhone = cleanString(req.body?.phone);
    const requestedNameParts = splitPersonName(requestedContactPerson);

    const leadResult = await pool.query(
      `SELECT *, lead_name AS company_name
       FROM leads
       WHERE id = $1 AND company_id = $2`,
      [leadId, companyId]
    );

    if (leadResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Lead nicht gefunden." });
    }

    const originalLead = leadResult.rows[0];
    const lead = {
      ...originalLead,
      lead_name: requestedLeadName || originalLead.lead_name,
      company_name: requestedLeadName || originalLead.company_name || originalLead.lead_name,
      contact_person: requestedContactPerson || originalLead.contact_person,
      managing_director: requestedContactPerson || originalLead.managing_director,
      inhaber_vorname: requestedNameParts.firstName || originalLead.inhaber_vorname,
      inhaber_nachname: requestedNameParts.lastName || originalLead.inhaber_nachname,
      email: requestedEmail || originalLead.email,
      final_email: requestedEmail || originalLead.final_email,
      phone: requestedPhone || originalLead.phone,
      instantly_campaign_id: usesCompany1Resend
        ? firstNonEmpty(originalLead.instantly_campaign_id, isRC360Company ? INSTANTLY_RC360_CAMPAIGN_ID : INSTANTLY_K1_CAMPAIGN_ID)
        : originalLead.instantly_campaign_id
    };

    const email = normalizeEmail(firstNonEmpty(lead.email, lead.final_email, lead.findymail_email));

    if (!email) {
      return res.status(400).json({ success: false, message: "Keine E-Mail-Adresse hinterlegt." });
    }

    if (isViralityFilmsCompany && lead.call_approved !== true) {
      return res.status(400).json({
        success: false,
        message: "Für diesen Lead liegt keine telefonische E-Mail-Freigabe vor."
      });
    }

    const resendableStatuses = new Set([
      "sent",
      "active",
      "email_sent",
      "email_opened",
      "email_clicked",
      "replied",
      "outreach_active",
      "outreach_completed"
    ]);
    const wasAlreadySent = Boolean(
      lead.instantly_lead_id ||
      lead.outreach_sent_at ||
      resendableStatuses.has(String(lead.outreach_status || "").toLowerCase()) ||
      resendableStatuses.has(String(lead.status || "").toLowerCase())
    );

    if (!wasAlreadySent && !usesCompany1Resend) {
      return res.status(409).json({
        success: false,
        message: "Für diesen Lead ist noch kein Erstversand dokumentiert."
      });
    }

    const instantlyPayload = buildInstantlyLeadPayload(lead, {
      campaign_id: lead.instantly_campaign_id,
      email,
      contact_person: lead.contact_person,
      first_name: lead.inhaber_vorname,
      last_name: lead.inhaber_nachname,
      lead_name: lead.lead_name,
      phone: lead.phone
    });

    if (!instantlyPayload.campaign && usesCompany1Resend) {
      instantlyPayload.campaign = isRC360Company ? INSTANTLY_RC360_CAMPAIGN_ID : INSTANTLY_K1_CAMPAIGN_ID;
    }

    const patchPayload = { ...instantlyPayload };
    delete patchPayload.campaign;
    delete patchPayload.email;

    let instantlyLead = null;
    const storedInstantlyLeadId = String(lead.instantly_lead_id || "").trim();

    if (storedInstantlyLeadId) {
      try {
        instantlyLead = await instantlyRequest(`/leads/${encodeURIComponent(storedInstantlyLeadId)}`);
      } catch (error) {
        if (![400, 404].includes(Number(error.statusCode))) throw error;
      }
    }

    if (instantlyLead?.id && normalizeEmail(instantlyLead.email) !== email) {
      instantlyLead = null;
    }

    if (instantlyLead?.id) {
      try {
        instantlyLead = await instantlyRequest(`/leads/${encodeURIComponent(instantlyLead.id)}`, {
          method: "PATCH",
          body: patchPayload
        });
      } catch (error) {
        if (!usesCompany1Resend || ![400, 404, 409, 422].includes(Number(error.statusCode))) {
          throw error;
        }
        instantlyLead = null;
      }
    }

    // Ältere Datensätze enthalten teilweise noch keine Instantly-v2-ID.
    // In diesem Fall wird der bestehende Kontakt sicher über die E-Mail gesucht.
    if (!instantlyLead?.id) {
      const lookupBody = {
        contacts: [email],
        limit: 20,
        distinct_contacts: false
      };

      const lookupResult = await instantlyRequest("/leads/list", {
        method: "POST",
        body: lookupBody
      });
      const candidates = Array.isArray(lookupResult?.items) ? lookupResult.items : [];

      instantlyLead = candidates.find(item =>
        normalizeEmail(item.email) === email &&
        (!lead.instantly_campaign_id || item.campaign === lead.instantly_campaign_id)
      ) || candidates.find(item =>
        normalizeEmail(item.email) === email
      ) || null;

      if (instantlyLead?.id) {
        instantlyLead = await instantlyRequest(`/leads/${encodeURIComponent(instantlyLead.id)}`, {
          method: "PATCH",
          body: patchPayload
        });
      }
    }

    if (!instantlyLead?.id && usesCompany1Resend) {
      try {
        instantlyLead = await instantlyRequest("/leads", {
          method: "POST",
          body: {
            ...instantlyPayload,
            campaign: firstNonEmpty(instantlyPayload.campaign, isRC360Company ? INSTANTLY_RC360_CAMPAIGN_ID : INSTANTLY_K1_CAMPAIGN_ID),
            skip_if_in_workspace: false,
            skip_if_in_campaign: false
          }
        });
      } catch (error) {
        if (![400, 409, 422].includes(Number(error.statusCode))) throw error;

        const lookupResult = await instantlyRequest("/leads/list", {
          method: "POST",
          body: {
            contacts: [email],
            limit: 20,
            distinct_contacts: false
          }
        });
        const candidates = Array.isArray(lookupResult?.items) ? lookupResult.items : [];
        instantlyLead = candidates.find(item =>
          normalizeEmail(item.email) === email &&
          (!lead.instantly_campaign_id || item.campaign === lead.instantly_campaign_id)
        ) || candidates.find(item => normalizeEmail(item.email) === email) || null;

        if (instantlyLead?.id) {
          instantlyLead = await instantlyRequest(`/leads/${encodeURIComponent(instantlyLead.id)}`, {
            method: "PATCH",
            body: patchPayload
          });
        }
      }
    }

    if (!instantlyLead?.id) {
      return res.status(409).json({
        success: false,
        message: usesCompany1Resend
          ? "Der Kontakt konnte in Instantly nicht angelegt oder gefunden werden."
          : "Der bestehende Kontakt wurde in Instantly nicht gefunden."
      });
    }

    // Erneutes Klicken ist erlaubt: Falls der Lead noch in derselben
    // Resend-Subsequence steckt, wird er zuerst entfernt und dann neu gestartet.
    if (instantlyLead.subsequence_id === resendSubsequenceId) {
      await instantlyRequest("/leads/subsequence/remove", {
        method: "POST",
        body: { id: instantlyLead.id }
      });
    }

    const resendResult = await instantlyRequest("/leads/subsequence/move", {
      method: "POST",
      body: {
        id: instantlyLead.id,
        subsequence_id: resendSubsequenceId
      }
    });

    const requestedAt = new Date().toISOString();
    const requestedBy = getUserEmail(req) || "dashboard";
    const contactLabel = lead.contact_person ? `${lead.contact_person} <${email}>` : email;
    const note = `E-Mail-Wiederholungsversand über Instantly angefordert am ${requestedAt} von ${requestedBy} an ${contactLabel}.`;

    try {
      await pool.query(
        `UPDATE leads
         SET instantly_lead_id = $1::text,
             instantly_campaign_id = COALESCE(NULLIF($2::text, ''), instantly_campaign_id),
             email = COALESCE(NULLIF($3::text, ''), email),
             final_email = COALESCE(NULLIF($3::text, ''), final_email),
             final_email_type = CASE
               WHEN NULLIF($3::text, '') IS NOT NULL THEN 'manual'
               ELSE final_email_type
             END,
             contact_person = COALESCE(NULLIF($4::text, ''), contact_person),
             managing_director = COALESCE(NULLIF($4::text, ''), managing_director),
             inhaber_vorname = COALESCE(NULLIF($5::text, ''), inhaber_vorname),
             inhaber_nachname = COALESCE(NULLIF($6::text, ''), inhaber_nachname),
             phone = COALESCE(NULLIF($7::text, ''), phone),
             outreach_notes = CONCAT_WS(
               E'\n',
               NULLIF(outreach_notes, ''),
               $8::text
             ),
             updated_at = NOW()
         WHERE id = $9::integer AND company_id = $10::integer`,
        [
          String(instantlyLead.id),
          instantlyLead.campaign || lead.instantly_campaign_id || "",
          email,
          lead.contact_person || "",
          lead.inhaber_vorname || "",
          lead.inhaber_nachname || "",
          lead.phone || "",
          note,
          leadId,
          companyId
        ]
      );
    } catch (logError) {
      // Der Instantly-Aufruf war bereits erfolgreich. Ein optionaler
      // DB-Notizfehler darf deshalb keinen erneuten Versand provozieren.
      console.error("[instantly/resend db-log]", logError);
    }

    return res.json({
      success: true,
      lead_id: leadId,
      instantly_lead_id: resendResult?.id || instantlyLead.id,
      instantly_campaign_id: instantlyLead.campaign || lead.instantly_campaign_id || "",
      subsequence_id: resendSubsequenceId,
      email,
      contact_person: lead.contact_person || "",
      first_name: lead.inhaber_vorname || "",
      last_name: lead.inhaber_nachname || "",
      phone: lead.phone || "",
      requested_at: requestedAt,
      message: "Erneuter E-Mail-Versand wurde mit aktuellen Kontaktdaten bei Instantly angefordert."
    });
  } catch (error) {
    console.error("[instantly/resend]", error);
    return res.status(Number(error.statusCode) || 500).json({
      success: false,
      message: error.message || "Wiederholungsversand fehlgeschlagen."
    });
  }
});

// VF: Manueller Pitchlane+Instantly Start (Fallback)
app.post("/pitchlane/start", checkJwt, async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    if (Number(companyId) !== COMPANY_IDS.VIRALITYFILMS) {
      return res.status(403).json({ success: false, message: "Nur für Viralityfilms verfügbar." });
    }
    const { lead_id } = req.body;
    if (!lead_id) return res.status(400).json({ success: false, message: "lead_id fehlt." });

    const leadResult = await pool.query(
      "SELECT id, call_approved, email, status FROM leads WHERE id = $1 AND company_id = $2",
      [lead_id, companyId]
    );
    if (leadResult.rows.length === 0) return res.status(404).json({ success: false, message: "Lead nicht gefunden." });
    const lead = leadResult.rows[0];
    if (!lead.call_approved) return res.status(400).json({ success: false, message: "Lead hat keine telefonische Freigabe." });
    if (!lead.email) return res.status(400).json({ success: false, message: "Keine E-Mail-Adresse hinterlegt." });

    const vfPitchlaneUrl = process.env.N8N_VF_WF02B_WEBHOOK_URL || "";
    if (!vfPitchlaneUrl) return res.status(500).json({ success: false, message: "Pitchlane-Webhook-URL fehlt." });

    const webhookRes = await safeFetch(vfPitchlaneUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-token": N8N_INTERNAL_TOKEN },
      body: JSON.stringify({ lead_id: Number(lead_id), company_id: companyId, triggered_by: getUserEmail(req) })
    });

    if (!webhookRes.ok) {
      const text = await webhookRes.text();
      return res.status(500).json({ success: false, message: "Pitchlane-Start fehlgeschlagen.", details: text });
    }

    return res.json({ success: true, lead_id: Number(lead_id), message: "Pitchlane+Instantly gestartet." });
  } catch (error) {
    console.error("[pitchlane/start]", error);
    return res.status(500).json({ success: false, message: error.message });
  }
});

app.get("/audits", checkJwt, async (req, res) => {
  try {
    const lead_id = req.query.lead_id;
    const companyId = getCompanyId(req);

    if (lead_id) {
      const result = await pool.query(
        `SELECT a.id, a.lead_id, a.audit_summary, a.audit_html, a.pdf_url, a.created_at
         FROM audits a
         JOIN leads l ON l.id = a.lead_id
         WHERE a.lead_id = $1 AND l.company_id = $2
         ORDER BY a.id DESC
         LIMIT 50`,
        [lead_id, companyId]
      );
      return res.json(result.rows);
    }

    const result = await pool.query(
      `SELECT a.id, a.lead_id, a.audit_summary, a.audit_html, a.pdf_url, a.created_at
       FROM audits a
       JOIN leads l ON l.id = a.lead_id
       WHERE l.company_id = $1
       ORDER BY a.id DESC
       LIMIT 50`,
      [companyId]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("[audits]", error);
    res.status(500).json({ error: error.message });
  }
});

app.post("/leads/:id/video-complete", async (req, res) => {
  try {
    const { id } = req.params;
    const { video_url, thumbnail_url, video_id, pitchlane_video_id } = req.body;

    const result = await pool.query(
      `UPDATE leads
       SET video_status = 'completed',
           video_url = COALESCE($1, video_url),
           thumbnail_url = COALESCE($2, thumbnail_url),
           pitchlane_video_id = COALESCE($3, pitchlane_video_id),
           updated_at = NOW()
       WHERE id = $4
       RETURNING id, lead_name, video_url, thumbnail_url, pitchlane_video_id, video_status`,
      [video_url || null, thumbnail_url || null, pitchlane_video_id || video_id || null, id]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: "Lead not found" });
    res.json(result.rows[0]);
  } catch (error) {
    console.error("[video-complete]", error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`API laeuft auf Port ${PORT}`);
});
