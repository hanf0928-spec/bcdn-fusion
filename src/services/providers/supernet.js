'use strict';

/**
 * Provider "supernet" — displayed as "YY" (https://admin.supernetcdn.com).
 *
 * Docs: "CDN API 文档 v1.0.0" (console → API Key 管理 → 下载 API 文档,
 * /docs/CDN.pdf). Same API family as source1 but under the `/api/v1.0/cdn`
 * prefix.
 *
 *   Auth   : header `Authorization: <ApiKey>` (key sent as-is; a read-only
 *            key is enough — we only call GET endpoints).
 *   Traffic: GET <base>/api/v1.0/cdn/domain/domain-statistics
 *            query startTime / endTime (unix MILLISECONDS, UTC+8 boundaries,
 *                  must be aligned to `interval`),
 *                  interval (300 | 3600 | 14400 s; max span 2 / 7 / 31 days),
 *                  domainNames (optional, repeated)
 *            → { code: 200, msg, data: { startTime, interval, flux[],
 *                globalFlux[], chinaFlux[], overseasFlux[], totalFlux, ... } }
 *   Domains: GET <base>/api/v1.0/cdn/domain/list?page=0&size=1
 *            → { code: 200, data: [...], total }   (page is 0-based)
 *
 * Unit of `flux[]` is not stated in the docs; like source1 we default to
 * bytes (SI, 1 GB = 1e9 bytes) and allow SUPERNET_FLUX_UNIT override
 * ("byte" | "kb" | "mb" | "gb").
 *
 * Returns daily rows bucketed in Asia/Shanghai:
 *   [{ usage_date: 'YYYY-MM-DD', traffic_gb: number }, ...]
 */

const http = require('./http');

const DEFAULT_BASE = process.env.SUPERNET_BASE_URL || 'https://admin.supernetcdn.com';
const FLUX_UNIT    = (process.env.SUPERNET_FLUX_UNIT || 'byte').toLowerCase();
const API_PREFIX   = '/api/v1.0/cdn';

const UNIT_TO_GB = {
  byte: 1 / 1e9,
  kb:   1 / 1e6,
  mb:   1 / 1e3,
  gb:   1,
};

const DAY_MS = 86400000;

/**
 * Fetch daily traffic (GB) for an inclusive date range (Asia/Shanghai).
 *
 * @param {object} cfg
 * @param {string} cfg.apiKey
 * @param {string} [cfg.baseUrl]
 * @param {string} cfg.startDate  'YYYY-MM-DD'
 * @param {string} cfg.endDate    'YYYY-MM-DD'
 * @param {string[]} [cfg.domainNames]
 */
async function fetchDailyTraffic(cfg) {
  if (!cfg.apiKey) throw new Error('supernet: api_key is required');
  if (!cfg.startDate || !cfg.endDate) throw new Error('supernet: startDate/endDate required');

  const baseUrl = normalizeBase(cfg.baseUrl || DEFAULT_BASE);
  // Hourly buckets → upstream allows at most 7 days per request.
  const interval = 3600;
  const chunks = chunkDateRange(cfg.startDate, cfg.endDate, 7);

  const factor = UNIT_TO_GB[FLUX_UNIT] != null ? UNIT_TO_GB[FLUX_UNIT] : UNIT_TO_GB.byte;
  const daily  = new Map();
  const errors = [];
  let okCount  = 0;

  for (const [from, to] of chunks) {
    try {
      const series = await callWithRetry({
        baseUrl, apiKey: cfg.apiKey,
        startMs: chinaDayStart(from),
        endMs:   chinaDayStart(to) + DAY_MS,   // next day 00:00 +08 (exclusive)
        interval,
        domainNames: cfg.domainNames,
      });
      for (const { tsMs, flux } of series) {
        const date = chinaDateOf(tsMs);
        daily.set(date, (daily.get(date) || 0) + Number(flux || 0));
      }
      okCount++;
    } catch (e) {
      errors.push(`[${from}~${to}] ${e.message}`);
    }
    await sleep(150);
  }

  if (okCount === 0 && errors.length) throw new Error(errors.join(' | '));

  return Array.from(daily.entries())
    .map(([usage_date, raw]) => ({ usage_date, traffic_gb: round4(raw * factor) }))
    .sort((a, b) => a.usage_date.localeCompare(b.usage_date));
}

async function callWithRetry(args) {
  const TRANSIENT_RE = /(socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|Empty reply|Request timeout|EPIPE)/i;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await callOneWindow(args);
    } catch (e) {
      lastErr = e;
      if (!TRANSIENT_RE.test(String(e && e.message))) break;
      await sleep(500 + attempt * 800);
    }
  }
  throw lastErr;
}

/** One domain-statistics window → [{ tsMs, flux }, ...]. */
async function callOneWindow({ baseUrl, apiKey, startMs, endMs, interval, domainNames }) {
  const qs = new URLSearchParams();
  qs.set('startTime', String(startMs));
  qs.set('endTime',   String(endMs));
  qs.set('interval',  String(interval));
  for (const d of domainNames || []) qs.append('domainNames', d);

  const resp = await http.getJSON(`${baseUrl}${API_PREFIX}/domain/domain-statistics?${qs}`, {
    headers: { Authorization: apiKey },
    timeoutMs: 30000,
  });
  assertOk(resp, 'domain-statistics');

  const data = resp.data || {};
  const flux = Array.isArray(data.flux) && data.flux.length
    ? data.flux
    : (Array.isArray(data.globalFlux) ? data.globalFlux : []);
  const t0Ms   = Number(data.startTime || startMs);
  const stepMs = Number(data.interval  || interval) * 1000;

  const out = [];
  for (let i = 0; i < flux.length; i++) {
    const tsMs = t0Ms + i * stepMs;
    if (tsMs >= endMs) break;   // never leak a bucket into the next window
    out.push({ tsMs, flux: flux[i] });
  }
  return out;
}

/**
 * Current number of domains under the account (top-level `total` of the
 * paginated domain list; page is 0-based).
 */
async function fetchDomainCount(cfg) {
  if (!cfg.apiKey) throw new Error('supernet: api_key is required');
  const baseUrl = normalizeBase(cfg.baseUrl || DEFAULT_BASE);
  const resp = await http.getJSON(`${baseUrl}${API_PREFIX}/domain/list?page=0&size=1`, {
    headers: { Authorization: cfg.apiKey },
    timeoutMs: 30000,
  });
  assertOk(resp, 'domain/list');

  const t = resp.total;
  if (typeof t === 'number') return t;
  if (typeof t === 'string' && /^\d+$/.test(t)) return Number(t);
  const data = resp.data;
  if (data && typeof data.total === 'number') return data.total;
  return 0;
}

// -------- helpers --------

function assertOk(resp, what) {
  const code = resp && resp.code;
  if (code === 200 || code === '200' || code === 0 || code === '0') return;
  const msg = resp ? `code=${resp.code}, msg=${resp.msg}` : 'empty response';
  throw new Error(`supernet ${what} API error: ${msg}`);
}

/** Accept 'https://host', 'https://host/' or 'https://host/api/v1.0/cdn'. */
function normalizeBase(u) {
  return String(u || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v1\.0(\/cdn)?$/i, '');
}

function chinaDayStart(ymd) {
  return Date.parse(`${ymd}T00:00:00+08:00`);
}

function chinaDateOf(unixMs) {
  const d = new Date(unixMs + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function chunkDateRange(start, end, maxDays) {
  const out = [];
  let cur = Date.parse(`${start}T00:00:00Z`);
  const stop = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(cur) || Number.isNaN(stop) || cur > stop) return [[start, end]];
  while (cur <= stop) {
    const next = Math.min(cur + (maxDays - 1) * DAY_MS, stop);
    out.push([toYmd(cur), toYmd(next)]);
    cur = next + DAY_MS;
  }
  return out;
}

function toYmd(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function round4(n) { return Math.round((n + Number.EPSILON) * 10000) / 10000; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { fetchDailyTraffic, fetchDomainCount, name: 'supernet' };
