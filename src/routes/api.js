'use strict';

const express = require('express');
const db = require('../db');
const stats = require('../services/stats');
const sync  = require('../services/sync');
const minCommit = require('../services/minCommit');

const router = express.Router();

// ----- helpers -----
function ok(res, data) { res.json({ ok: true, data }); }
function fail(res, code, msg) { res.status(code).json({ ok: false, error: msg }); }
function num(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/** Clamp the calibration percentage to a sane range to avoid runaway numbers. */
function clampPct(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return 0;
  if (n < -100)  return -100;
  if (n > 1000)  return 1000;
  return n;
}

/**
 * Normalise the anchor month input.
 *   - undefined         : caller didn't touch the field    -> sentinel `undefined`
 *   - null / '' / empty : explicitly cleared                -> null (use endDate's month at sync time)
 *   - 'YYYY-MM'         : kept as-is
 *   - anything else     : rejected (callers should send YYYY-MM)
 */
function normAnchorMonth(v) {
  return normMonthField(v, 'traffic_adjust_anchor_month');
}

/** Same tri-state semantics as normAnchorMonth, for any YYYY-MM field. */
function normMonthField(v, field) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) {
    throw new Error(`${field} must be YYYY-MM`);
  }
  return s;
}

/** Mask an api_key for display: keep first 6 and last 4 characters. */
function maskKey(k) {
  if (!k) return '';
  const s = String(k);
  if (s.length <= 12) return s.slice(0, 2) + '***';
  return s.slice(0, 6) + '***' + s.slice(-4);
}
/**
 * Convert a customer row for outbound use.
 * NOTE: api_key / api_key2 are returned in plaintext per product requirement
 * (Option A). The `*_masked` field names are kept for backward compatibility
 * with existing front-end code, but now carry the raw key value.
 */
function shapeCustomer(c) {
  if (!c) return c;
  const out = { ...c };
  out.api_key_masked = c.api_key || '';
  out.has_api_key = !!c.api_key;
  delete out.api_key;
  // Secondary key (CCDN only). Same plaintext treatment.
  out.api_key2_masked = c.api_key2 || '';
  out.has_api_key2 = !!c.api_key2;
  delete out.api_key2;
  // Surface zone_ids as a clean array for the UI; keep null when unset.
  out.zone_ids = parseZoneIdsField(c.zone_ids);
  // EO single resource tag (both fields are plain strings; empty => null).
  out.tag_key   = c.tag_key   || null;
  out.tag_value = c.tag_value || null;
  return out;
}

/**
 * Normalise a zone_ids input (string CSV / array / null) to either
 *   - a JSON-encoded array string (for storage), or
 *   - null when empty / not provided.
 */
function normalizeZoneIdsForStorage(input) {
  if (input == null) return null;
  let arr;
  if (Array.isArray(input)) arr = input;
  else arr = String(input).split(/[,\s]+/);
  arr = arr.map(s => String(s || '').trim()).filter(Boolean);
  if (!arr.length) return null;
  return JSON.stringify(arr);
}

/** Inverse of normalizeZoneIdsForStorage: storage → UI-friendly array. */
function parseZoneIdsField(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch (_) {
    return String(raw).split(/[,\s]+/).filter(Boolean);
  }
}

// =====================================================
// Customers
// =====================================================

// List customers + current month stats
router.get('/customers', (req, res) => {
  const month = req.query.month;
  const list = stats.listCustomersWithStats(month).map(shapeCustomer);
  ok(res, list);
});

// Detail of one customer
router.get('/customers/:id', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');

  const cm = stats.buildCostMap();
  const s = stats.getCustomerStats(id, cm);
  const monthly = stats.getCustomerMonthlyUsage(id, undefined, cm);
  const cost = stats.resolveCost(cm, c.provider, c.scene || 'download');

  ok(res, {
    ...shapeCustomer(c),
    total_recharge:       s.totalRecharge,
    total_usage:          s.totalUsage,         // legacy alias
    total_revenue:        s.totalRevenue,
    total_traffic_gb:     s.totalTraffic,
    total_request_count:  s.totalRequests,
    total_domain_count:   s.totalDomains,
    total_platform_cost:  s.totalPlatformCost,
    total_traffic_fee:    s.totalTrafficFee,
    total_traffic_floor_fee: s.totalTrafficFloorFee,  // 流量保底补差（含在流量费内）
    total_request_fee:    s.totalRequestFee,
    total_domain_fee:     s.totalDomainFee,
    total_plan_revenue:   s.totalPlanRevenue,   // 套餐月费收入
    total_plan_cost:      s.totalPlanCost,      // 平台套餐月费分摊
    total_resource_cost:  s.totalResourceCost,
    total_gross_profit:   s.totalGrossProfit,
    balance:              s.balance,
    platform_cost_ratio:  cost.platform,        // 0~1 ratio
    traffic_unit_price:   cost.traffic,         // USDT / GB
    request_unit_price:   cost.request,         // USDT / 万次
    domain_unit_price:    cost.domain,          // USDT / 域名
    monthly,
  });
});

// Create
router.post('/customers', (req, res) => {
  const {
    name, contact, remark,
    provider, api_key, api_key2, api_user, api_user2, api_base_url, zone_ids,
    tag_key, tag_value,
    unit_price, unit_price_traffic, unit_price_request, unit_price_domain,
    alert_threshold, tg_chat_id, status, scene,
    traffic_adjust_pct, traffic_adjust_delta_gb, traffic_adjust_anchor_month,
    min_commit_gb, min_commit_start_month,
    plan_monthly_fee, plan_fee_start_month,
  } = req.body || {};
  if (!name || !String(name).trim()) return fail(res, 400, 'name is required');

  let anchorMonthIn, commitStartIn, planStartIn;
  try {
    anchorMonthIn = normAnchorMonth(traffic_adjust_anchor_month);
    commitStartIn = normMonthField(min_commit_start_month, 'min_commit_start_month');
    planStartIn   = normMonthField(plan_fee_start_month, 'plan_fee_start_month');
  } catch (e) { return fail(res, 400, e.message); }

  // Three-mode pricing. `unit_price_traffic` is the primary source of
  // truth; legacy `unit_price` is kept as a mirror for backwards-compat
  // (falls back to whichever the caller provided).
  const priceTraffic = num(unit_price_traffic ?? unit_price, 0);
  const priceRequest = num(unit_price_request, 0);
  const priceDomain  = num(unit_price_domain,  0);

  // Monthly min-commit (any scene). Negative values are clamped to 0.
  const minCommitGb = Math.max(0, num(min_commit_gb, 0));

  // Monthly plan fee revenue (套餐月费收入). A positive fee without a start
  // month starts from the current month.
  const planFee = Math.max(0, num(plan_monthly_fee, 0));
  const planStart = planStartIn || (planFee > 0 ? stats.nowYearMonth() : null);

  try {
    const r = db.prepare(`
      INSERT INTO customers
        (name, contact, remark, provider, scene, api_key, api_key2, api_user, api_user2, api_base_url, zone_ids,
         tag_key, tag_value,
         unit_price, unit_price_traffic, unit_price_request, unit_price_domain,
         alert_threshold, tg_chat_id, status,
         traffic_adjust_pct, traffic_adjust_delta_gb, traffic_adjust_anchor_month,
         min_commit_gb, min_commit_start_month,
         plan_monthly_fee, plan_fee_start_month)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(name).trim(),
      contact || null,
      remark  || null,
      provider || 'source1',
      (scene && ['download', 'vod', 'cn2'].includes(scene)) ? scene : 'download',
      api_key || null,
      // api_key2 is optional & CCDN-only, but we store it regardless of
      // provider so switching providers back and forth doesn't lose the value.
      (api_key2 && String(api_key2).trim()) ? String(api_key2).trim() : null,
      api_user || null,
      // api_user2 pairs with api_key2 for CCDN. Optional; sync falls back
      // to api_user when this is empty.
      (api_user2 && String(api_user2).trim()) ? String(api_user2).trim() : null,
      api_base_url || null,
      normalizeZoneIdsForStorage(zone_ids),
      // EO resource tag (single pair). Store as plain text; both empty => NULL
      // so the sync driver cleanly falls back to zone_ids or "*".
      (typeof tag_key   === 'string' && tag_key.trim())   ? tag_key.trim()   : null,
      (typeof tag_value === 'string' && tag_value.trim()) ? tag_value.trim() : null,
      priceTraffic,       // legacy unit_price mirror
      priceTraffic,
      priceRequest,
      priceDomain,
      num(alert_threshold, 0),
      tg_chat_id || null,
      (status === 'disabled') ? 'disabled' : 'active',
      clampPct(num(traffic_adjust_pct, 0)),
      num(traffic_adjust_delta_gb, 0),
      anchorMonthIn === undefined ? null : anchorMonthIn,
      minCommitGb,
      commitStartIn === undefined ? null : commitStartIn,
      planFee,
      planStart,
    );
    const newId = Number(r.lastInsertRowid);
    // Start month in the past → bill the already-closed months now.
    const backfilled = minCommit.backfillFinal(newId);
    ok(res, { id: newId, min_commit_backfilled: backfilled.map(b => b.month) });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return fail(res, 400, 'name already exists');
    fail(res, 500, e.message);
  }
});

// Reorder customer tabs. Body: { ids: [customerId, ...] } in display order.
// Customers missing from `ids` keep their current relative order after the
// listed ones. Must be registered before PUT /customers/:id.
router.put('/customers/order', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : null;
  if (!ids || !ids.length) return fail(res, 400, 'ids must be a non-empty array of customer ids');
  if (new Set(ids).size !== ids.length) return fail(res, 400, 'ids must not contain duplicates');
  const rest = db.prepare(`
    SELECT id FROM customers
    ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END, sort_order ASC, id ASC
  `).all().map(r => r.id).filter(id => !ids.includes(id));
  const upd = db.prepare(`UPDATE customers SET sort_order = ? WHERE id = ?`);
  db.transaction(() => {
    [...ids, ...rest].forEach((id, i) => upd.run(i + 1, id));
  })();
  ok(res, { order: [...ids, ...rest] });
});

// Update
router.put('/customers/:id', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');

  const {
    name, contact, remark,
    provider, api_key, api_key2, api_user, api_user2, api_base_url, zone_ids,
    tag_key, tag_value,
    unit_price, unit_price_traffic, unit_price_request, unit_price_domain,
    alert_threshold, tg_chat_id, status, scene,
    traffic_adjust_pct, traffic_adjust_delta_gb, traffic_adjust_anchor_month,
    min_commit_gb, min_commit_start_month,
    plan_monthly_fee, plan_fee_start_month,
  } = req.body || {};

  let anchorMonthIn, commitStartIn, planStartIn;
  try {
    anchorMonthIn = normAnchorMonth(traffic_adjust_anchor_month);
    commitStartIn = normMonthField(min_commit_start_month, 'min_commit_start_month');
    planStartIn   = normMonthField(plan_fee_start_month, 'plan_fee_start_month');
  } catch (e) { return fail(res, 400, e.message); }

  // For api_key: if client sends `null`, clear; if undefined/empty string,
  // keep existing (so the masked-key UI can save without exposing the key).
  let nextApiKey = c.api_key;
  if (api_key === null) nextApiKey = null;
  else if (typeof api_key === 'string' && api_key.trim() !== '') nextApiKey = api_key.trim();

  // Same pattern for api_key2 (optional secondary key, CCDN-only usage).
  let nextApiKey2 = c.api_key2;
  if (api_key2 === null) nextApiKey2 = null;
  else if (typeof api_key2 === 'string' && api_key2.trim() !== '') nextApiKey2 = api_key2.trim();

  // api_user is not sensitive — empty string clears, undefined keeps.
  const nextApiUser = (api_user === undefined) ? c.api_user : (api_user || null);
  // api_user2 follows the same rule as api_user (not sensitive, undefined
  // keeps, empty/null clears). Sync falls back to api_user at runtime.
  const nextApiUser2 = (api_user2 === undefined) ? c.api_user2 : (api_user2 || null);

  // zone_ids: undefined keeps current; empty/null/[] clears; else normalise.
  const nextZoneIds = (zone_ids === undefined)
    ? c.zone_ids
    : normalizeZoneIdsForStorage(zone_ids);

  // EO resource tag (single pair): undefined keeps; empty/null clears; else trim.
  const nextTagKey = (tag_key === undefined)
    ? c.tag_key
    : ((typeof tag_key === 'string' && tag_key.trim()) ? tag_key.trim() : null);
  const nextTagValue = (tag_value === undefined)
    ? c.tag_value
    : ((typeof tag_value === 'string' && tag_value.trim()) ? tag_value.trim() : null);

  // Calibration knobs: undefined keeps current; non-undefined coerces to a
  // safe number (0 fallback, pct clamped to a sane range).
  const nextAdjPct = (traffic_adjust_pct === undefined)
    ? Number(c.traffic_adjust_pct || 0)
    : clampPct(num(traffic_adjust_pct, 0));
  const nextAdjDelta = (traffic_adjust_delta_gb === undefined)
    ? Number(c.traffic_adjust_delta_gb || 0)
    : num(traffic_adjust_delta_gb, 0);
  const nextAnchorMonth = (anchorMonthIn === undefined)
    ? (c.traffic_adjust_anchor_month || null)
    : anchorMonthIn;

  // scene: undefined keeps current; otherwise validate into the allowed set
  // (download | vod | cn2), falling back to the existing value if invalid.
  const nextScene = (scene === undefined)
    ? c.scene
    : (['download', 'vod', 'cn2'].includes(scene) ? scene : c.scene);

  // Three-mode pricing on update: `undefined` keeps the current value,
  // any provided number overwrites. Legacy `unit_price` is treated as an
  // alias for `unit_price_traffic` when the caller only sent the old key.
  const nextPriceTraffic = (unit_price_traffic !== undefined)
    ? num(unit_price_traffic, c.unit_price_traffic || 0)
    : (unit_price !== undefined ? num(unit_price, c.unit_price_traffic || c.unit_price || 0)
                                : Number(c.unit_price_traffic || c.unit_price || 0));
  const nextPriceRequest = (unit_price_request !== undefined)
    ? num(unit_price_request, c.unit_price_request || 0)
    : Number(c.unit_price_request || 0);
  const nextPriceDomain = (unit_price_domain !== undefined)
    ? num(unit_price_domain, c.unit_price_domain || 0)
    : Number(c.unit_price_domain || 0);

  // Min-commit (any scene): undefined => keep, otherwise clamp to >= 0.
  // Terminated customers are settled & refunded: their commit config is
  // frozen, since the start month directly changes historical revenue.
  const isTerminated = c.status === 'terminated';
  const nextMinCommitGb = (min_commit_gb === undefined || isTerminated)
    ? Number(c.min_commit_gb || 0)
    : Math.max(0, num(min_commit_gb, 0));
  const nextCommitStart = (commitStartIn === undefined || isTerminated)
    ? (c.min_commit_start_month || null)
    : commitStartIn;

  // Monthly plan fee revenue (套餐月费收入): undefined keeps, frozen once
  // terminated. A positive fee without a start month starts this month.
  const nextPlanFee = (plan_monthly_fee === undefined || isTerminated)
    ? Number(c.plan_monthly_fee || 0)
    : Math.max(0, num(plan_monthly_fee, 0));
  let nextPlanStart = (planStartIn === undefined || isTerminated)
    ? (c.plan_fee_start_month || null)
    : planStartIn;
  if (nextPlanFee > 0 && !nextPlanStart) nextPlanStart = stats.nowYearMonth();

  db.prepare(`
    UPDATE customers SET
      name = ?,
      contact = ?,
      remark = ?,
      provider = ?,
      scene = ?,
      api_key = ?,
      api_key2 = ?,
      api_user = ?,
      api_user2 = ?,
      api_base_url = ?,
      zone_ids = ?,
      tag_key = ?,
      tag_value = ?,
      unit_price = ?,
      unit_price_traffic = ?,
      unit_price_request = ?,
      unit_price_domain = ?,
      alert_threshold = ?,
      tg_chat_id = ?,
      status = ?,
      traffic_adjust_pct = ?,
      traffic_adjust_delta_gb = ?,
      traffic_adjust_anchor_month = ?,
      min_commit_gb = ?,
      min_commit_start_month = ?,
      plan_monthly_fee = ?,
      plan_fee_start_month = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    name ? String(name).trim() : c.name,
    contact ?? c.contact,
    remark  ?? c.remark,
    provider || c.provider || 'source1',
    nextScene,
    nextApiKey,
    nextApiKey2,
    nextApiUser,
    nextApiUser2,
    (api_base_url === undefined) ? c.api_base_url : (api_base_url || null),
    nextZoneIds,
    nextTagKey,
    nextTagValue,
    nextPriceTraffic,   // legacy unit_price mirror
    nextPriceTraffic,
    nextPriceRequest,
    nextPriceDomain,
    num(alert_threshold, c.alert_threshold),
    tg_chat_id ?? c.tg_chat_id,
    // A terminated (清退) customer can't be flipped back via a plain edit —
    // its balance has already been refunded. Likewise 'terminated' can only
    // be reached through POST /customers/:id/terminate (which refunds).
    c.status === 'terminated'
      ? 'terminated'
      : ((status === 'active' || status === 'disabled') ? status : c.status),
    nextAdjPct,
    nextAdjDelta,
    nextAnchorMonth,
    nextMinCommitGb,
    nextCommitStart,
    nextPlanFee,
    nextPlanStart,
    id,
  );
  // If any of the three price knobs changed, recompute every usage_records
  // row of this customer so amount/balance stay consistent. (`amount` is a
  // snapshot of the three-mode fee sum at insert time.)
  const priceChanged =
       Math.abs(nextPriceTraffic - Number(c.unit_price_traffic || c.unit_price || 0)) > 1e-9
    || Math.abs(nextPriceRequest - Number(c.unit_price_request || 0)) > 1e-9
    || Math.abs(nextPriceDomain  - Number(c.unit_price_domain  || 0)) > 1e-9;
  let recomputed = null;
  // Terminated customers: settled & refunded — never re-bill history.
  if (priceChanged && c.status !== 'terminated') {
    recomputed = stats.recomputeUsageAmounts(id);
  }

  // Start month in the past → bill closed months that have no final
  // settlement yet (no-op without a start month / for terminated).
  const backfilled = minCommit.backfillFinal(id);

  ok(res, { id, recomputed, min_commit_backfilled: backfilled.map(b => b.month) });
});

// Delete
router.delete('/customers/:id', (req, res) => {
  const id = num(req.params.id);
  // Run the delete inside a transaction so the parent row and all its
  // ON DELETE CASCADE children (usage_records / recharges / alert_logs /
  // sync_logs) are removed atomically.
  let result;
  try {
    result = db.transaction(() => {
      const before = db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM usage_records WHERE customer_id = ?) AS usage,
          (SELECT COUNT(*) FROM recharges     WHERE customer_id = ?) AS recharges
      `).get(id, id);
      const r = db.prepare(`DELETE FROM customers WHERE id = ?`).run(id);
      if (!r.changes) return { found: false, usage: 0, recharges: 0 };
      return { found: true, usage: before.usage, recharges: before.recharges };
    })();
  } catch (e) {
    return fail(res, 500, e.message);
  }
  if (!result.found) return fail(res, 404, 'customer not found');
  ok(res, { id, deleted_usage_records: result.usage, deleted_recharges: result.recharges });
});

// Recompute one customer's whole bill using its CURRENT settings.
//
// "重算" always re-reads the customer row from the DB (all pricing knobs,
// traffic calibration, min-commit floor + start month, plan fee), so a stale
// browser form can never leak into the result. Steps:
//   1. re-stamp every usage_records row (price snapshots + per-axis fees);
//   2. re-settle the min-commit floor (delete switched-off / out-of-window
//      rows, re-settle existing months, back-fill missing closed months,
//      add the current month's 1st-of-month preview if missing);
//   3. return the reloaded settings + refreshed stats so the UI can redraw.
router.post('/customers/:id/recompute', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT id, status FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if (c.status === 'terminated') return fail(res, 400, '客户已清退，账单已结清，不能重算');

  let usage = null;
  let commit = null;
  try {
    usage  = stats.recomputeUsageAmounts(id);
    commit = minCommit.resettleAll(id);
  } catch (e) {
    return fail(res, 500, e.message);
  }

  // Reload the FULL customer row AFTER recalculating, so the client can
  // refresh every setting (including the floor config) from one response.
  const fresh = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);

  ok(res, {
    id,
    rows: usage.rows,                      // usage rows re-stamped
    min_commit: {
      deleted:    commit.deleted,
      resettled:  commit.resettled,
      backfilled: commit.backfilled,
      previewed:  commit.previewed,
      months:     commit.months,
    },
    customer: shapeCustomer(fresh),
  });
});

// Recompute usage_records.amount for ALL customers (terminated customers
// are skipped — their bills are settled and refunded).
router.post('/recompute/all', (req, res) => {
  const ids = db.prepare(`SELECT id FROM customers WHERE status <> 'terminated'`).all();
  let rows = 0;
  let settled = 0;
  for (const { id } of ids) {
    rows += stats.recomputeUsageAmounts(id).rows;
    settled += minCommit.resettleAll(id).resettled;
  }
  ok(res, { customers: ids.length, rows, min_commit_resettled: settled });
});

// =====================================================
// Customer termination (客户清退)
//
// Settles the customer and refunds the remaining balance:
//   1. (optional, default on) final sync of the customer's latest traffic,
//      so we don't refund money for usage that hasn't been pulled yet;
//   2. compute balance = Σ recharges − revenue;
//   3. in ONE transaction: insert a negative `recharges` row
//      (method='refund') for max(0, balance) → derived balance becomes 0;
//      flip status to 'terminated' and snapshot the settlement fields.
//
// The status guard is re-checked inside the transaction so two concurrent
// requests can never double-refund.
//
// Body: { sync_first?: boolean (default true), remark?: string }
// =====================================================

// Preview: what a termination would refund right now (no side effects).
router.get('/customers/:id/terminate/preview', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT id, name, status FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  const s = stats.getCustomerStats(id);
  ok(res, {
    id: c.id,
    name: c.name,
    status: c.status,
    balance: s.balance,
    total_recharge: s.totalRecharge,
    total_revenue: s.totalRevenue,
    refund_amount: stats.round2(Math.max(0, s.balance)),
    arrears: stats.round2(Math.max(0, -s.balance)),
  });
});

router.post('/customers/:id/terminate', async (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if (c.status === 'terminated') return fail(res, 400, 'customer already terminated');

  const remark = req.body?.remark ? String(req.body.remark).trim().slice(0, 500) : null;
  const syncFirst = req.body?.sync_first !== false;

  // 1) Final sync (incremental default window). A failure aborts the
  //    termination so we never refund against stale usage; the operator
  //    can retry with sync_first=false if the upstream is permanently gone.
  let syncResult = null;
  if (syncFirst && c.api_key) {
    try {
      syncResult = await sync.syncCustomer(c);
    } catch (e) {
      return fail(res, 502, `清退前最终同步失败：${e.message}（可取消"清退前先同步"后重试）`);
    }
  }

  // 2+3) Settle atomically.
  let result;
  try {
    result = db.transaction(() => {
      const cur = db.prepare(`SELECT status FROM customers WHERE id = ?`).get(id);
      if (!cur) throw Object.assign(new Error('customer not found'), { http: 404 });
      if (cur.status === 'terminated') {
        throw Object.assign(new Error('customer already terminated'), { http: 400 });
      }

      const s = stats.getCustomerStats(id);
      const balance = stats.round2(s.balance);
      const refund  = stats.round2(Math.max(0, balance));

      let refundId = null;
      if (refund > 0) {
        refundId = db.prepare(`
          INSERT INTO recharges (customer_id, amount, method, remark)
          VALUES (?, ?, 'refund', ?)
        `).run(id, -refund, `客户清退退款${remark ? '：' + remark : ''}`).lastInsertRowid;
      }

      db.prepare(`
        UPDATE customers SET
          status            = 'terminated',
          terminated_at     = datetime('now','localtime'),
          terminate_refund  = ?,
          terminate_balance = ?,
          terminate_remark  = ?,
          updated_at        = datetime('now','localtime')
        WHERE id = ?
      `).run(refund, balance, remark, id);

      return {
        id,
        balance_before: balance,
        refund_amount:  refund,
        arrears:        stats.round2(Math.max(0, -balance)),
        refund_recharge_id: refundId,
        balance_after:  stats.getCustomerStats(id).balance,
      };
    })();
  } catch (e) {
    return fail(res, e.http || 500, e.message);
  }

  ok(res, { ...result, synced: syncResult });
});

// =====================================================
// Sync (pull traffic from upstream provider)
// =====================================================

// Sync one customer.
// Body: { start_date?, end_date?, full? }
//   full = true → full-reset sync: re-pull from FULL_SYNC_START_DATE
//   (default 2026-03-01) to today, wipe the window and rewrite every row
//   with the customer's CURRENT config (this is what the UI "立即同步"
//   button sends).
router.post('/customers/:id/sync', async (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if (c.status === 'terminated') return fail(res, 400, '客户已清退，不能再同步');
  try {
    const r = await sync.syncCustomer(c, {
      startDate: req.body?.start_date,
      endDate:   req.body?.end_date,
      full:      req.body?.full === true,
    });
    ok(res, r);
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// Sync everyone (same body semantics as the per-customer endpoint, so
// { full: true } full-resets every active customer).
router.post('/sync/all', async (req, res) => {
  try {
    const r = await sync.syncAll({
      startDate: req.body?.start_date,
      endDate:   req.body?.end_date,
      full:      req.body?.full === true,
    });
    ok(res, r);
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// Sync logs (for debugging upstream)
router.get('/sync/logs', (req, res) => {
  const cid = req.query.customer_id ? num(req.query.customer_id) : null;
  let sql = `
    SELECT s.*, c.name AS customer_name
    FROM sync_logs s LEFT JOIN customers c ON c.id = s.customer_id
  `;
  const params = [];
  if (cid) { sql += ` WHERE s.customer_id = ?`; params.push(cid); }
  sql += ` ORDER BY s.id DESC LIMIT 100`;
  ok(res, db.prepare(sql).all(...params));
});

// =====================================================
// EO tag -> zone-ids preview
//
// Resolves a (tag_key, tag_value) pair into a concrete list of EO zone-ids
// without actually touching the billing API. Useful for the "测试标签解析"
// button in the customer editor: operators can verify their tag matches
// at least one zone before saving.
//
// Request body (optional overrides; falls back to stored customer fields):
//   { tag_key?: string, tag_value?: string }
// =====================================================
router.post('/customers/:id/eo/resolve-tag', async (req, res) => {
  const id = num(req.params.id);
  const c  = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if ((c.provider || 'source1') !== 'eo') {
    return fail(res, 400, 'customer provider is not EO');
  }
  if (!c.api_key || !c.api_user) {
    return fail(res, 400, 'customer api_user (SecretId) + api_key (SecretKey) are required');
  }
  const tagKey   = (req.body?.tag_key   ?? c.tag_key   ?? '').toString().trim();
  const tagValue = (req.body?.tag_value ?? c.tag_value ?? '').toString().trim();
  if (!tagKey || !tagValue) {
    return fail(res, 400, 'tag_key and tag_value are both required');
  }
  try {
    const { resolveZoneIdsByTag } = require('../services/providers/eoTag');
    const zoneIds = await resolveZoneIdsByTag({
      apiKey:  c.api_key,
      apiUser: c.api_user,
      tagKey,
      tagValue,
    });
    ok(res, {
      tag_key:    tagKey,
      tag_value:  tagValue,
      zone_count: zoneIds.length,
      // Cap preview at 50 ids to keep responses small; operators only need
      // a sanity check, not the full list.
      preview:    zoneIds.slice(0, 50),
      truncated:  zoneIds.length > 50,
    });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// ESA tag -> site-ids preview
//
// Same contract as the EO endpoint above, but resolves the tag through
// Alibaba Cloud ESA ListSites(TagFilter). Response `preview` items are
// "siteName(siteId)" strings.
// =====================================================
router.post('/customers/:id/esa/resolve-tag', async (req, res) => {
  const id = num(req.params.id);
  const c  = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if ((c.provider || 'source1') !== 'esa') {
    return fail(res, 400, 'customer provider is not ESA');
  }
  if (!c.api_key || !c.api_user) {
    return fail(res, 400, 'customer api_user (AccessKey ID) + api_key (AccessKey Secret) are required');
  }
  const tagKey   = (req.body?.tag_key   ?? c.tag_key   ?? '').toString().trim();
  const tagValue = (req.body?.tag_value ?? c.tag_value ?? '').toString().trim();
  if (!tagKey || !tagValue) {
    return fail(res, 400, 'tag_key and tag_value are both required');
  }
  try {
    const { resolveSitesByTag } = require('../services/providers/esa');
    const sites = await resolveSitesByTag({
      apiKey:   c.api_key,
      apiUser:  c.api_user,
      baseUrl:  c.api_base_url || undefined,
      tagKey,
      tagValue,
    });
    ok(res, {
      tag_key:    tagKey,
      tag_value:  tagValue,
      zone_count: sites.length,
      preview:    sites.slice(0, 50).map(s => `${s.siteName}(${s.siteId})`),
      truncated:  sites.length > 50,
    });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// Monthly minimum-traffic commitment settlement (all scenes)
//
//   Two scheduled runs per month (see src/server.js cron):
//     - 1st  : mode='mid'   → settles the current month (preview)
//     - 1st  : mode='final' → settles the previous month (locked-in)
//
//   These endpoints let operators inspect the settled rows and
//   manually re-run a settlement (idempotent per (customer, month, mode)).
// =====================================================

// List settlements for one customer (optionally filtered by ?month=YYYY-MM).
router.get('/customers/:id/min-commit', (req, res) => {
  const id = num(req.params.id);
  const month = req.query.month;
  const list = minCommit.listForCustomer(id, month);
  ok(res, list);
});

// Manually settle ONE customer for one (month, mode). Both fields optional:
//   - mode  : 'mid' (default when unset OR when month is current) | 'final'
//   - month : YYYY-MM. Defaults to current month for 'mid', previous for 'final'.
router.post('/customers/:id/min-commit/settle', (req, res) => {
  const id = num(req.params.id);
  const mode = String(req.body?.mode || 'mid');
  if (mode !== 'mid' && mode !== 'final') {
    return fail(res, 400, `invalid mode: ${mode} (expected 'mid' | 'final')`);
  }
  const month = req.body?.month || (mode === 'final'
    ? minCommit.previousMonth(minCommit.currentMonth())
    : minCommit.currentMonth());
  try {
    const out = minCommit.settleForMonth(id, month, mode);
    if (!out) return fail(res, 400, 'customer is not eligible (needs min_commit_gb > 0, month >= min_commit_start_month, not terminated)');
    ok(res, out);
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// Manually run a settlement for ALL eligible customers.
// Body: { mode: 'mid' | 'final', month?: 'YYYY-MM' }
router.post('/min-commit/run', (req, res) => {
  const mode = String(req.body?.mode || 'mid');
  if (mode !== 'mid' && mode !== 'final') {
    return fail(res, 400, `invalid mode: ${mode} (expected 'mid' | 'final')`);
  }
  try {
    const r = minCommit.settleAll(mode, req.body?.month);
    ok(res, r);
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// Recharges
// =====================================================

// List recharges of a customer
router.get('/customers/:id/recharges', (req, res) => {
  const id = num(req.params.id);
  const list = db.prepare(`
    SELECT * FROM recharges WHERE customer_id = ? ORDER BY id DESC
  `).all(id);
  ok(res, list);
});

// Add recharge
router.post('/customers/:id/recharges', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT id, status FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if (c.status === 'terminated') return fail(res, 400, '客户已清退，不能再充值');

  const amount = num(req.body?.amount, 0);
  if (amount <= 0) return fail(res, 400, 'amount must be > 0');

  const r = db.prepare(`
    INSERT INTO recharges (customer_id, amount, method, remark)
    VALUES (?, ?, ?, ?)
  `).run(id, amount, req.body?.method || null, req.body?.remark || null);

  ok(res, { id: r.lastInsertRowid });
});

// Delete recharge
router.delete('/recharges/:rid', (req, res) => {
  const rid = num(req.params.rid);
  // A refund row of a terminated customer is the settlement itself —
  // deleting it would resurrect a balance on a closed account.
  const row = db.prepare(`
    SELECT r.id, r.method, c.status
    FROM recharges r LEFT JOIN customers c ON c.id = r.customer_id
    WHERE r.id = ?
  `).get(rid);
  if (!row) return fail(res, 404, 'recharge not found');
  if (row.status === 'terminated') return fail(res, 400, '客户已清退，充值/退款记录不可删除');
  const r = db.prepare(`DELETE FROM recharges WHERE id = ?`).run(rid);
  if (!r.changes) return fail(res, 404, 'recharge not found');
  ok(res, { id: rid });
});

// =====================================================
// Usage records
// =====================================================

// List usage of a customer (optionally filter by month YYYY-MM, or 'all')
router.get('/customers/:id/usage', (req, res) => {
  const id = num(req.params.id);
  const month = req.query.month;
  let sql = `SELECT * FROM usage_records WHERE customer_id = ?`;
  const params = [id];
  if (month && month !== 'all' && month !== 'ALL') {
    sql += ` AND substr(usage_date,1,7) = ?`;
    params.push(month);
  }
  sql += ` ORDER BY usage_date DESC`;
  ok(res, db.prepare(sql).all(...params));
});

// Add (or upsert) one daily usage record
router.post('/customers/:id/usage', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');
  if (c.status === 'terminated') return fail(res, 400, '客户已清退，不能再写入用量');

  const usage_date = req.body?.usage_date;
  if (!usage_date || !/^\d{4}-\d{2}-\d{2}$/.test(usage_date)) {
    return fail(res, 400, 'usage_date is required (YYYY-MM-DD)');
  }
  const traffic_gb = num(req.body?.traffic_gb, 0);
  if (traffic_gb < 0) return fail(res, 400, 'traffic_gb must be >= 0');
  // Placeholder cost-mode metrics; default to 0 (collected upstream later).
  const request_count = num(req.body?.request_count, 0);
  const domain_count  = num(req.body?.domain_count, 0);
  if (request_count < 0) return fail(res, 400, 'request_count must be >= 0');
  if (domain_count  < 0) return fail(res, 400, 'domain_count must be >= 0');

  // Snapshot current customer three-mode pricing unless overridden.
  //   Legacy `unit_price` acts as an alias for the traffic price when the
  //   caller only sent the old key.
  const pT = req.body?.unit_price_traffic != null
    ? num(req.body.unit_price_traffic, 0)
    : (req.body?.unit_price != null
        ? num(req.body.unit_price, 0)
        : Number(c.unit_price_traffic || c.unit_price || 0));
  const pR = req.body?.unit_price_request != null
    ? num(req.body.unit_price_request, 0)
    : Number(c.unit_price_request || 0);
  const pD = req.body?.unit_price_domain != null
    ? num(req.body.unit_price_domain, 0)
    : Number(c.unit_price_domain || 0);

  const trafficFee = stats.round2(traffic_gb    * pT);
  const requestFee = stats.round2(request_count * pR);
  const domainFee  = stats.round2(domain_count  * pD);
  // Per X2 policy: amount holds daily flow fees only. domain_fee is stamped
  // for per-row auditability but excluded from amount; monthly billing uses
  // MAX(domain_count) × domain price at aggregation time.
  const amount     = stats.round2(trafficFee + requestFee);

  // Upsert by (customer_id, usage_date)
  db.prepare(`
    INSERT INTO usage_records
      (customer_id, usage_date, traffic_gb, request_count, domain_count,
       unit_price, unit_price_traffic, unit_price_request, unit_price_domain,
       traffic_fee, request_fee, domain_fee, amount, remark)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(customer_id, usage_date) DO UPDATE SET
      traffic_gb         = excluded.traffic_gb,
      request_count      = excluded.request_count,
      domain_count       = excluded.domain_count,
      unit_price         = excluded.unit_price,
      unit_price_traffic = excluded.unit_price_traffic,
      unit_price_request = excluded.unit_price_request,
      unit_price_domain  = excluded.unit_price_domain,
      traffic_fee        = excluded.traffic_fee,
      request_fee        = excluded.request_fee,
      domain_fee         = excluded.domain_fee,
      amount             = excluded.amount,
      remark             = excluded.remark
  `).run(
    id, usage_date, traffic_gb, request_count, domain_count,
    pT, pT, pR, pD,
    trafficFee, requestFee, domainFee, amount,
    req.body?.remark || null,
  );

  ok(res, {
    customer_id: id, usage_date, traffic_gb, request_count, domain_count,
    unit_price_traffic: pT, unit_price_request: pR, unit_price_domain: pD,
    traffic_fee: trafficFee, request_fee: requestFee, domain_fee: domainFee, amount,
  });
});

// Delete a single usage record
router.delete('/usage/:uid', (req, res) => {
  const uid = num(req.params.uid);
  const row = db.prepare(`
    SELECT u.id, c.status
    FROM usage_records u LEFT JOIN customers c ON c.id = u.customer_id
    WHERE u.id = ?
  `).get(uid);
  if (!row) return fail(res, 404, 'usage record not found');
  if (row.status === 'terminated') return fail(res, 400, '客户已清退，用量记录不可删除');
  const r = db.prepare(`DELETE FROM usage_records WHERE id = ?`).run(uid);
  if (!r.changes) return fail(res, 404, 'usage record not found');
  ok(res, { id: uid });
});

// =====================================================
// Bills (monthly aggregated)
// =====================================================

// Monthly billing summary for a customer
router.get('/customers/:id/bills', (req, res) => {
  const id = num(req.params.id);
  const c = db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
  if (!c) return fail(res, 404, 'customer not found');

  const cm = stats.buildCostMap();
  const monthly = stats.getCustomerMonthlyUsage(id, undefined, cm);
  const s = stats.getCustomerStats(id, cm);

  ok(res, {
    customer: {
      id: c.id,
      name: c.name,
      provider: c.provider,
      scene: c.scene,
      unit_price: c.unit_price_traffic ?? c.unit_price,          // legacy alias
      unit_price_traffic: c.unit_price_traffic ?? c.unit_price ?? 0,
      unit_price_request: c.unit_price_request ?? 0,
      unit_price_domain:  c.unit_price_domain  ?? 0,
    },
    summary:  s,
    monthly,
  });
});

// =====================================================
// Alert logs
// =====================================================

router.get('/alerts/logs', (req, res) => {
  const customerId = req.query.customer_id ? num(req.query.customer_id) : null;
  let sql = `
    SELECT a.*, c.name AS customer_name
    FROM alert_logs a
    LEFT JOIN customers c ON c.id = a.customer_id
  `;
  const params = [];
  if (customerId) { sql += ` WHERE a.customer_id = ?`; params.push(customerId); }
  sql += ` ORDER BY a.id DESC LIMIT 200`;
  ok(res, db.prepare(sql).all(...params));
});

// Manual: trigger alert check now
router.post('/alerts/check', async (req, res) => {
  const { checkAndAlert } = require('../services/alert');
  try {
    const result = await checkAndAlert({
      force: req.body?.force === true,
      customerId: req.body?.customer_id ? num(req.body.customer_id) : undefined,
    });
    ok(res, result);
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// Test TG message (sanity check for bot setup)
router.post('/alerts/test', async (req, res) => {
  const { sendTelegramMessage } = require('../services/telegram');
  const settings = require('../services/settings');
  const chatId = req.body?.chat_id || settings.getTelegramChatId();
  const text   = req.body?.text || '✅ BCDN test message - your bot is working.';
  try {
    await sendTelegramMessage(chatId, text);
    ok(res, { sent: true, chat_id: chatId });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// App settings — Telegram bot credentials
//
// Backed by the `app_settings` table so the admin can rotate the Bot
// Token / default chat_id from the UI without touching .env + restart.
// A stored value OVERRIDES the matching .env entry; clearing the field
// (empty string) falls back to the .env value again.
// =====================================================

/** Mask a Bot token for safe display: keep head 4 + tail 4. */
function maskToken(t) {
  if (!t) return '';
  const s = String(t);
  if (s.length <= 10) return s.slice(0, 2) + '***';
  return s.slice(0, 4) + '***' + s.slice(-4);
}

router.get('/settings/telegram', (req, res) => {
  const settings = require('../services/settings');
  const meta = settings.getTelegramMeta();
  ok(res, {
    token: {
      masked:     maskToken(meta.token.value),
      source:     meta.token.source,     // 'db' | 'env' | 'none'
      has_db:     meta.token.has_db,
      has_env:    meta.token.has_env,
      updated_at: meta.token.updated_at,
    },
    chat_id: {
      value:      meta.chat_id.value,    // chat id is not secret
      source:     meta.chat_id.source,
      has_db:     meta.chat_id.has_db,
      has_env:    meta.chat_id.has_env,
      updated_at: meta.chat_id.updated_at,
    },
  });
});

/**
 * Update Telegram settings.
 * Body (both optional, send only what you want to change):
 *   {
 *     token:    string | null,   // null / '' => clear DB override (fall back to .env)
 *     chat_id:  string | null,   // same semantics
 *   }
 * Field OMITTED (undefined) means "don't touch".
 */
router.put('/settings/telegram', (req, res) => {
  const settings = require('../services/settings');
  const body = req.body || {};
  try {
    if (Object.prototype.hasOwnProperty.call(body, 'token')) {
      settings.setTelegramToken(body.token);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'chat_id')) {
      settings.setTelegramChatId(body.chat_id);
    }
    const meta = settings.getTelegramMeta();
    ok(res, {
      token: {
        masked:     maskToken(meta.token.value),
        source:     meta.token.source,
        has_db:     meta.token.has_db,
        has_env:    meta.token.has_env,
        updated_at: meta.token.updated_at,
      },
      chat_id: {
        value:      meta.chat_id.value,
        source:     meta.chat_id.source,
        has_db:     meta.chat_id.has_db,
        has_env:    meta.chat_id.has_env,
        updated_at: meta.chat_id.updated_at,
      },
    });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// Scene-level cost prices  (provider × scene)
// =====================================================

// Aggregated metrics grouped by (provider, scene) (for the dashboard's
// "按融合平台汇总" card). Honors ?month=YYYY-MM (default = current month).
router.get('/provider-summaries', (req, res) => {
  ok(res, stats.listProviderSummaries(req.query.month));
});

// =====================================================
// Reports (revenue export)
// =====================================================

/**
 * One-shot data bundle for the revenue report preview / PDF export.
 *
 * Query:
 *   ?month=YYYY-MM   (default = current month)
 *   ?month=all       (lifetime view; uses every recorded row)
 *
 * Returns:
 *   {
 *     period:    'YYYY-MM' | 'all',
 *     label:     human readable label,
 *     generated_at: ISO datetime string,
 *     totals:    { customers, traffic_gb, revenue, platform_cost,
 *                  resource_cost, total_cost, gross_profit, margin,
 *                  total_recharge, total_balance },
 *     providers: [ provider summary rows ],
 *     customers: [ customer rows scoped to the period ],
 *   }
 */
router.get('/reports/revenue', (req, res) => {
  try {
    const monthIn = req.query.month;
    const isAll   = monthIn === 'all' || monthIn === 'ALL';
    const period  = isAll ? 'all' : (monthIn || stats.nowYearMonth());
    const label   = isAll ? '全区间' : period;

    const customers = stats.listCustomersWithStats(isAll ? 'all' : period);
    const providers = stats.listProviderSummaries(isAll ? 'all' : period);

    // Pick the period-scoped numbers from each customer row (the helper
    // already exposes month_* fields that fall back to lifetime when the
    // caller passed 'all').
    const totals = customers.reduce((acc, c) => {
      acc.traffic_gb    += Number(c.month_traffic_gb || 0);
      acc.revenue       += Number(c.month_revenue ?? c.month_amount ?? 0);
      acc.platform_cost += Number(c.month_platform_cost || 0);
      acc.resource_cost += Number(c.month_resource_cost || 0);
      acc.gross_profit  += Number(c.month_gross_profit  || 0);
      acc.total_recharge += Number(c.total_recharge || 0);
      acc.total_balance  += Number(c.balance || 0);
      return acc;
    }, {
      customers: customers.length,
      traffic_gb: 0, revenue: 0,
      platform_cost: 0, resource_cost: 0, gross_profit: 0,
      total_recharge: 0, total_balance: 0,
    });
    totals.total_cost = stats.round2(totals.platform_cost + totals.resource_cost);
    totals.platform_cost = stats.round2(totals.platform_cost);
    totals.resource_cost = stats.round2(totals.resource_cost);
    totals.revenue       = stats.round2(totals.revenue);
    totals.gross_profit  = stats.round2(totals.gross_profit);
    totals.traffic_gb    = stats.round4(totals.traffic_gb);
    totals.total_recharge = stats.round2(totals.total_recharge);
    totals.total_balance  = stats.round2(totals.total_balance);
    totals.margin = totals.revenue > 0
      ? stats.round4(totals.gross_profit / totals.revenue)
      : null;

    ok(res, {
      period,
      label,
      generated_at: new Date().toISOString(),
      totals,
      providers,
      customers: customers.map(c => ({
        id:                 c.id,
        name:               c.name,
        provider:           c.provider,
        scene:              c.scene || 'download',
        status:             c.status,
        unit_price:         c.unit_price_traffic ?? c.unit_price ?? 0,
        unit_price_traffic: c.unit_price_traffic ?? c.unit_price ?? 0,
        unit_price_request: c.unit_price_request ?? 0,
        unit_price_domain:  c.unit_price_domain  ?? 0,
        month_traffic_gb:   c.month_traffic_gb,
        month_revenue:      c.month_revenue ?? c.month_amount ?? 0,
        month_platform_cost: c.month_platform_cost,
        month_resource_cost: c.month_resource_cost,
        month_gross_profit:  c.month_gross_profit,
        total_recharge:     c.total_recharge,
        balance:            c.balance,
      })),
    });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// =====================================================
// Scene-level cost prices  (provider × scene)
// =====================================================

// Read all configured (provider, scene) cost rows, optionally with stats.
// Query: ?with_stats=1 -> include customer_count + lifetime totals.
router.get('/scene-costs', (req, res) => {
  const withStats = req.query.with_stats === '1' || req.query.with_stats === 'true';
  ok(res, stats.listSceneCosts(withStats));
});

// Upsert one (provider, scene) cost config.
// Body: {
//   platform_cost_ratio: 0~1 (ratio, % of revenue),
//   traffic_unit_price:  USDT / GB,
//   request_unit_price:  USDT / 万次 request,
//   domain_unit_price:   USDT / 域名,
//   min_commit_gb:       GB / 月 流量保底 (0 = 关闭),
//   min_commit_start_month: 'YYYY-MM' 生效月份 (null / 省略 = 沿用现值),
//   remark?
// }
router.put('/scene-costs/:provider/:scene', (req, res) => {
  const provider = String(req.params.provider || '').trim();
  const scene    = String(req.params.scene || '').trim();
  if (!provider) return fail(res, 400, 'provider is required');
  if (!scene)    return fail(res, 400, 'scene is required');
  let floorStartIn;
  try {
    floorStartIn = normMonthField(req.body?.min_commit_start_month, 'min_commit_start_month');
  } catch (e) { return fail(res, 400, e.message); }
  try {
    const row = stats.setSceneCost(provider, scene, {
      platform_cost_ratio:  num(req.body?.platform_cost_ratio, 0),
      traffic_unit_price:   num(req.body?.traffic_unit_price, 0),
      request_unit_price:   num(req.body?.request_unit_price, 0),
      domain_unit_price:    num(req.body?.domain_unit_price, 0),
      min_commit_gb:        req.body?.min_commit_gb === undefined ? 0 : num(req.body.min_commit_gb, 0),
      min_commit_start_month: floorStartIn,
      remark: req.body?.remark || null,
    });
    ok(res, row);
  } catch (e) {
    fail(res, 400, e.message);
  }
});

// =====================================================
// Platform-level monthly plan fee cost (套餐月费成本)
// =====================================================

const KNOWN_PROVIDERS = ['source1', 'source2', 'eo', 'esa', 'supernet'];

router.get('/provider-costs', (req, res) => {
  ok(res, stats.listProviderCosts());
});

// Body: { plan_monthly_fee: USDT/月, plan_start_month?: 'YYYY-MM' | null, remark? }
router.put('/provider-costs/:provider', (req, res) => {
  const provider = String(req.params.provider || '').trim();
  if (!KNOWN_PROVIDERS.includes(provider)) return fail(res, 400, 'unknown provider');
  const body = req.body || {};
  let startIn;
  try {
    startIn = normMonthField(body.plan_start_month, 'plan_start_month');
  } catch (e) { return fail(res, 400, e.message); }
  try {
    const row = stats.setProviderCost(provider, {
      plan_monthly_fee: body.plan_monthly_fee === undefined ? undefined : num(body.plan_monthly_fee, 0),
      plan_start_month: startIn,
      remark: body.remark === undefined ? undefined : (body.remark ? String(body.remark).trim() : null),
    });
    ok(res, row);
  } catch (e) {
    fail(res, 400, e.message);
  }
});

// =====================================================
// Profit withdrawals (毛利提取)
//
// Bookkeeping-only ledger of "已提取" gross profit. Existing revenue /
// cost / gross_profit numbers are NOT changed by these rows; the frontend
// simply subtracts SUM(amount) from the overview's total_gross_profit
// so operators can see the available (未提取) profit at a glance while
// still preserving the historical (含已提取) total.
// =====================================================

/**
 * Aggregated summary. Query params (both optional):
 *   ?month=YYYY-MM  → limit to that month
 *   ?month=all      → whole history (default)
 *
 * Returns:
 *   {
 *     total_withdrawn : SUM(amount),
 *     count           : row count,
 *     latest_at       : most recent created_at or null,
 *   }
 */
router.get('/profit-withdrawals/summary', (req, res) => {
  const monthIn = req.query.month;
  const isAll = !monthIn || monthIn === 'all' || monthIn === 'ALL';
  let sql = `
    SELECT
      COALESCE(SUM(amount), 0) AS total_withdrawn,
      COUNT(*)                  AS count,
      MAX(created_at)           AS latest_at
    FROM profit_withdrawals
  `;
  const params = [];
  if (!isAll) {
    sql += ` WHERE substr(created_at, 1, 7) = ?`;
    params.push(monthIn);
  }
  const row = db.prepare(sql).get(...params) || {};
  ok(res, {
    total_withdrawn: stats.round2(Number(row.total_withdrawn || 0)),
    count:           Number(row.count || 0),
    latest_at:       row.latest_at || null,
  });
});

// List withdrawal rows, most-recent first.
//   ?month=YYYY-MM  → limit to that month (default: all history)
//   ?limit=N        → cap the number of rows (default 200)
router.get('/profit-withdrawals', (req, res) => {
  const monthIn = req.query.month;
  const isAll = !monthIn || monthIn === 'all' || monthIn === 'ALL';
  const limit = Math.max(1, Math.min(1000, num(req.query.limit, 200)));
  let sql = `SELECT * FROM profit_withdrawals`;
  const params = [];
  if (!isAll) {
    sql += ` WHERE substr(created_at, 1, 7) = ?`;
    params.push(monthIn);
  }
  sql += ` ORDER BY id DESC LIMIT ?`;
  params.push(limit);
  ok(res, db.prepare(sql).all(...params));
});

// Add one withdrawal record. Body: { amount (USDT, > 0), remark? }
router.post('/profit-withdrawals', (req, res) => {
  const amount = num(req.body?.amount, 0);
  if (!(amount > 0)) return fail(res, 400, 'amount must be > 0');
  const remark = req.body?.remark ? String(req.body.remark).trim() : null;
  try {
    const r = db.prepare(`
      INSERT INTO profit_withdrawals (amount, remark) VALUES (?, ?)
    `).run(stats.round2(amount), remark || null);
    ok(res, { id: r.lastInsertRowid, amount: stats.round2(amount), remark });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

// Delete one withdrawal record.
router.delete('/profit-withdrawals/:id', (req, res) => {
  const id = num(req.params.id);
  const r = db.prepare(`DELETE FROM profit_withdrawals WHERE id = ?`).run(id);
  if (!r.changes) return fail(res, 404, 'withdrawal not found');
  ok(res, { id });
});

module.exports = router;
