'use strict';

/**
 * Provider 4 — Alibaba Cloud ESA (Edge Security Acceleration, 边缘安全加速).
 *
 *   API version : 2024-09-10 (RPC style)
 *   SDK         : @alicloud/esa20240910 (official Node.js SDK; signing,
 *                 endpoint resolution and request serialisation are all
 *                 handled by the SDK — ACS3-HMAC-SHA256)
 *   Endpoint    : esa.<region>.aliyuncs.com
 *                   - cn-hangzhou     → 中国站 (default)
 *                   - ap-southeast-1  → 国际站
 *                 Override globally via ESA_REGION / ESA_ENDPOINT, or per
 *                 customer via `api_base_url` (only esa.*.aliyuncs.com hosts
 *                 are accepted — anything else is ignored to avoid SSRF).
 *   Auth        :
 *     AccessKeyId     = customer.api_user
 *     AccessKeySecret = customer.api_key
 *
 * APIs used:
 *   - DescribeSiteTimeSeriesData  daily traffic (Fields=[{FieldName:Traffic, Dimension:[ALL]}])
 *                                 SiteId empty => whole-account data.
 *                                 Max span 31 days; granularity is picked by
 *                                 the server from the span:
 *                                   ≤3h → 1min, ≤12h → 5min, ≤1d → 15min,
 *                                   ≤10d → 1h,  ≤31d → 1d.
 *                                 We slice the range into ≤10-day windows
 *                                 aligned to Asia/Shanghai midnights so we
 *                                 always get ≤1h buckets, which map exactly
 *                                 onto a single CST calendar day.
 *                                 Traffic unit = bytes.
 *   - ListSites                   resolve tag (TagFilter) / site names → SiteIds
 *   - ListRecords                 domain (record) count per site
 *
 * Customer scoping (same semantics as EO):
 *   (a) tag_key + tag_value  → ListSites(TagFilter) → SiteIds   (highest priority)
 *   (b) zone_ids             → explicit SiteIds (numeric) or site names
 *   (c) neither              → account-level query (SiteId omitted). Loudly
 *                              warned, because on a shared account this bills
 *                              everyone's traffic to one customer.
 */

// The Alibaba Cloud SDK is loaded lazily on first use. A missing dependency
// (e.g. a deploy that pulled the code but skipped `npm install`) must only
// fail ESA syncs with a clear message — never crash the whole server at boot.
let _sdk = null;
function sdk() {
  if (_sdk) return _sdk;
  try {
    const esa = require('@alicloud/esa20240910');
    const { $OpenApiUtil } = require('@alicloud/openapi-core');
    _sdk = { EsaSdk: esa, EsaClient: esa.default, $OpenApiUtil };
    return _sdk;
  } catch (e) {
    throw new Error(
      `esa: Alibaba Cloud SDK not installed (${e.code || e.message}). ` +
      'Run `npm install` in the project directory and restart the service.'
    );
  }
}

const DEFAULT_REGION   = (process.env.ESA_REGION || 'cn-hangzhou').trim();
const DEFAULT_ENDPOINT = (process.env.ESA_ENDPOINT || '').trim();
const TRAFFIC_FIELD    = (process.env.ESA_TRAFFIC_FIELD || 'Traffic').trim();
const WINDOW_DAYS      = 10;          // ≤10d keeps ≤1h granularity (see header)
const LIST_PAGE_SIZE   = 500;         // ListSites max page size
const BYTES_PER_GB     = 1e9;         // SI base, matches other providers
const CST_OFFSET_MS    = 8 * 3600 * 1000;
const DAY_MS           = 86400000;
const ESA_HOST_RE      = /^esa(?:\.([a-z0-9-]+))?\.aliyuncs\.com$/i;

/**
 * Fetch daily traffic (GB) for a date range.
 *
 * @param {object} cfg
 * @param {string} cfg.apiKey      AccessKeySecret
 * @param {string} cfg.apiUser     AccessKeyId
 * @param {string} [cfg.baseUrl]   Optional endpoint override (esa.<region>.aliyuncs.com)
 * @param {string} cfg.startDate   'YYYY-MM-DD' inclusive (Asia/Shanghai)
 * @param {string} cfg.endDate     'YYYY-MM-DD' inclusive (Asia/Shanghai)
 * @param {string[]} [cfg.zoneIds] Optional SiteIds or site names
 * @param {string} [cfg.tagKey]    Optional resource tag key (with tagValue)
 * @param {string} [cfg.tagValue]
 * @returns {Promise<Array<{usage_date:string, traffic_gb:number}>>}
 */
async function fetchDailyTraffic(cfg) {
  assertCreds(cfg);
  if (!cfg.startDate || !cfg.endDate) throw new Error('esa: startDate/endDate required');
  const { EsaSdk } = sdk();

  const client = createClient(cfg);
  const sites  = await resolveScope(client, cfg);

  let targets;
  let wildcard = false;
  if (sites === null) {
    targets = [{ siteId: undefined, siteName: '(account)' }];
    wildcard = true;
    // eslint-disable-next-line no-console
    console.warn(
      '[esa] WARNING: no tag_key/tag_value AND no site ids configured — ' +
      'falling back to ACCOUNT-LEVEL traffic (all sites under the AccessKey). ' +
      'Configure a resource tag or explicit site ids on a shared account.'
    );
  } else {
    targets = sites;
  }

  const windows = buildWindows(cfg.startDate, cfg.endDate, WINDOW_DAYS);
  const merged  = new Map();   // 'YYYY-MM-DD' -> bytes
  const errors  = [];
  let okCount   = 0;
  let minSampling = 100;

  for (const site of targets) {
    for (const w of windows) {
      try {
        const body = await withRetry(() => client.describeSiteTimeSeriesData(
          new EsaSdk.DescribeSiteTimeSeriesDataRequest({
            siteId:    site.siteId !== undefined ? String(site.siteId) : undefined,
            startTime: isoUtc(w.startMs),
            endTime:   isoUtc(w.endMs),
            fields: [new EsaSdk.DescribeSiteTimeSeriesDataRequestFields({
              fieldName: TRAFFIC_FIELD,
              dimension: ['ALL'],
            })],
          })
        ));
        const b = (body && body.body) || {};
        if (typeof b.samplingRate === 'number' && b.samplingRate < minSampling) {
          minSampling = b.samplingRate;
        }
        for (const series of b.data || []) {
          if (series.fieldName && series.fieldName !== TRAFFIC_FIELD) continue;
          for (const p of series.detailData || []) {
            const ts = Date.parse(p.timeStamp);
            // Keep only points inside [start, end) so adjacent windows
            // never double-count a boundary bucket.
            if (Number.isNaN(ts) || ts < w.startMs || ts >= w.endMs) continue;
            const v = Number(p.value);
            if (!Number.isFinite(v)) continue;
            const day = cstDateOf(ts);
            merged.set(day, (merged.get(day) || 0) + v);
          }
        }
        okCount++;
      } catch (e) {
        errors.push(`[site=${site.siteName || site.siteId}] ${w.from}~${w.to}: ${e.message}`);
      }
      await sleep(100);
    }
  }

  if (okCount === 0 && errors.length) throw new Error(errors.join(' | '));

  const rows = Array.from(merged.entries())
    .map(([usage_date, bytes]) => ({ usage_date, traffic_gb: round4(bytes / BYTES_PER_GB) }))
    .sort((a, b) => a.usage_date.localeCompare(b.usage_date));

  // Out-of-band diagnostics for sync_logs (non-enumerable, so the stable
  // return shape is untouched).
  if (wildcard) Object.defineProperty(rows, '__esa_wildcard', { value: true, enumerable: false });
  if (minSampling < 100) Object.defineProperty(rows, '__esa_sampling', { value: minSampling, enumerable: false });
  if (errors.length) Object.defineProperty(rows, '__esa_errors', { value: errors, enumerable: false });
  return rows;
}

/**
 * Current number of DNS records (accelerated domains) across the customer's
 * sites. Account-level scope (no tag / site ids) counts every site.
 */
async function fetchDomainCount(cfg) {
  assertCreds(cfg);
  const { EsaSdk } = sdk();
  const client = createClient(cfg);
  let sites = await resolveScope(client, cfg);
  if (sites === null) sites = await listSites(client, {});

  let total = 0;
  for (const s of sites) {
    const resp = await withRetry(() => client.listRecords(new EsaSdk.ListRecordsRequest({
      siteId: Number(s.siteId),
      pageNumber: 1,
      pageSize: 1,
    })));
    total += Number((resp && resp.body && resp.body.totalCount) || 0);
    await sleep(50);
  }
  return total;
}

/**
 * Resolve a (tagKey, tagValue) pair into the list of matching ESA sites.
 * Used by sync (via resolveScope) and by the "测试标签解析" UI button.
 *
 * @returns {Promise<Array<{siteId:string, siteName:string}>>}
 */
async function resolveSitesByTag(cfg) {
  assertCreds(cfg);
  const { EsaSdk } = sdk();
  const tagKey   = String(cfg.tagKey   || '').trim();
  const tagValue = String(cfg.tagValue || '').trim();
  if (!tagKey || !tagValue) throw new Error('esa: tagKey and tagValue are both required');
  const client = createClient(cfg);
  return listSites(client, {
    tagFilter: [new EsaSdk.ListSitesRequestTagFilter({ key: tagKey, value: tagValue })],
  });
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function assertCreds(cfg) {
  if (!cfg || !cfg.apiKey)  throw new Error('esa: api_key (AccessKey Secret) is required');
  if (!cfg.apiUser)         throw new Error('esa: api_user (AccessKey ID) is required');
}

/**
 * Resolve the customer's site scope.
 * @returns {Promise<Array<{siteId, siteName}>|null>} null => account-level
 */
async function resolveScope(client, cfg) {
  const { EsaSdk } = sdk();
  const tagKey   = String(cfg.tagKey   || '').trim();
  const tagValue = String(cfg.tagValue || '').trim();
  if (tagKey && tagValue) {
    const sites = await listSites(client, {
      tagFilter: [new EsaSdk.ListSitesRequestTagFilter({ key: tagKey, value: tagValue })],
    });
    if (!sites.length) {
      throw new Error(`esa: no sites matched tag "${tagKey}=${tagValue}" — check the tag is applied to ESA sites under this account`);
    }
    return sites;
  }

  const ids = (Array.isArray(cfg.zoneIds) ? cfg.zoneIds : [])
    .map(s => String(s || '').trim())
    .filter(s => s && s !== '*');
  if (!ids.length) return null;

  const out  = [];
  const seen = new Set();
  for (const id of ids) {
    if (/^\d+$/.test(id)) {
      if (!seen.has(id)) { seen.add(id); out.push({ siteId: id, siteName: id }); }
      continue;
    }
    // Non-numeric entry: treat as a site name and look it up (exact match).
    const matched = await listSites(client, { siteName: id, siteSearchType: 'exact' });
    if (!matched.length) throw new Error(`esa: site "${id}" not found under this account`);
    for (const m of matched) {
      if (!seen.has(m.siteId)) { seen.add(m.siteId); out.push(m); }
    }
  }
  return out;
}

/** Paginate ListSites with the given filters. */
async function listSites(client, filters) {
  const { EsaSdk } = sdk();
  const out = [];
  for (let page = 1; page <= 100; page++) {
    const resp = await withRetry(() => client.listSites(new EsaSdk.ListSitesRequest({
      ...filters,
      pageNumber: page,
      pageSize: LIST_PAGE_SIZE,
    })));
    const body  = (resp && resp.body) || {};
    const sites = body.sites || [];
    for (const s of sites) {
      if (s && s.siteId !== undefined && s.siteId !== null) {
        out.push({ siteId: String(s.siteId), siteName: s.siteName || String(s.siteId) });
      }
    }
    const total = Number(body.totalCount || 0);
    if (!sites.length || out.length >= total || sites.length < LIST_PAGE_SIZE) break;
  }
  return out;
}

/**
 * Build an SDK client. The endpoint is taken from (in order):
 *   1. customer api_base_url — ONLY if it is an esa[.<region>].aliyuncs.com host
 *   2. ESA_ENDPOINT env
 *   3. esa.<ESA_REGION>.aliyuncs.com
 */
function createClient(cfg) {
  const { EsaClient, $OpenApiUtil } = sdk();
  const { endpoint, regionId } = resolveEndpoint(cfg.baseUrl);
  const config = new $OpenApiUtil.Config({
    accessKeyId:     String(cfg.apiUser).trim(),
    accessKeySecret: String(cfg.apiKey).trim(),
    regionId,
    endpoint,
    protocol:        'https',
    connectTimeout:  10000,
    readTimeout:     30000,
    userAgent:       'BCDN-Fusion/1.0',
  });
  return new EsaClient(config);
}

function resolveEndpoint(baseUrl) {
  const fromUrl = parseEsaHost(baseUrl);
  if (fromUrl) return fromUrl;
  const fromEnv = parseEsaHost(DEFAULT_ENDPOINT);
  if (fromEnv) return fromEnv;
  return { endpoint: `esa.${DEFAULT_REGION}.aliyuncs.com`, regionId: DEFAULT_REGION };
}

/** Accepts 'https://esa.x.aliyuncs.com', 'esa.x.aliyuncs.com'; else null. */
function parseEsaHost(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  let host;
  try {
    host = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname;
  } catch (_) {
    return null;
  }
  const m = ESA_HOST_RE.exec(host);
  if (!m) return null;
  return { endpoint: host.toLowerCase(), regionId: (m[1] || DEFAULT_REGION).toLowerCase() };
}

/** Retry transient failures (throttling / network) with backoff. */
async function withRetry(fn, attempts = 3) {
  const TRANSIENT_RE = /(Throttling|TooManyRequests|ServiceUnavailable|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timeout)/i;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const text = `${(e && e.code) || ''} ${(e && e.message) || ''}`;
      if (!TRANSIENT_RE.test(text) || i === attempts - 1) break;
      await sleep(500 * (i + 1) + Math.floor(Math.random() * 300));
    }
  }
  throw new Error(`esa API error: ${errMsg(lastErr)}`);
}

function errMsg(e) {
  if (!e) return 'unknown error';
  const code = e.code ? `code=${e.code}, ` : '';
  return `${code}message=${String(e.message || e)}`.slice(0, 500);
}

/**
 * Split [start, end] (CST calendar dates, inclusive) into windows of at most
 * `maxDays` days. Each window is [CST 00:00 of `from`, CST 00:00 after `to`),
 * expressed in UTC ms, with the end clamped to "now" (floored to the minute).
 */
function buildWindows(start, end, maxDays) {
  const out = [];
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e) || s > e) return out;
  const nowMs = Math.floor(Date.now() / 60000) * 60000;
  for (let cur = s; cur <= e; cur += maxDays * DAY_MS) {
    const last = Math.min(cur + (maxDays - 1) * DAY_MS, e);
    const startMs = cur - CST_OFFSET_MS;                   // CST midnight in UTC
    const endMs   = Math.min(last + DAY_MS - CST_OFFSET_MS, nowMs);
    if (endMs <= startMs) continue;
    out.push({ from: ymd(cur), to: ymd(last), startMs, endMs });
  }
  return out;
}

function isoUtc(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
function cstDateOf(ms) {
  return ymd(ms + CST_OFFSET_MS);
}
function ymd(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
function pad2(n) { return String(n).padStart(2, '0'); }
function round4(n) { return Math.round((n + Number.EPSILON) * 10000) / 10000; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = {
  fetchDailyTraffic,
  fetchDomainCount,
  resolveSitesByTag,
  name: 'esa',
  // exported for tests / probes
  _internal: { buildWindows, parseEsaHost, resolveEndpoint },
};
