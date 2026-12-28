'use strict';

const db = require('../db');

/**
 * P&L model — 3 dimensions: provider × scene × cost-mode
 * --------------------------------------------------------------------
 *   revenue          = SUM(usage_records.amount)  // per customer
 *                    where amount = traffic_fee + request_fee + domain_fee
 *                          traffic_fee = traffic_gb    * customer.unit_price_traffic  (USDT/GB)
 *                          request_fee = request_count * customer.unit_price_request  (USDT/次)
 *                          domain_fee  = domain_count  * customer.unit_price_domain   (USDT/个)
 *
 *   platform_cost    = revenue * scene_costs.platform_cost_ratio  // by revenue %
 *
 *   resource_cost    = traffic_fee + request_fee + domain_fee      // 三项合计
 *     traffic_fee    = SUM(traffic_gb)    * scene_costs.traffic_unit_price
 *     request_fee    = SUM(request_count) * scene_costs.request_unit_price
 *     domain_fee     = SUM(domain_count)  * scene_costs.domain_unit_price
 *
 *   gross_profit     = revenue - platform_cost - resource_cost
 *
 * Both customer pricing (revenue side) and (provider, scene) cost pricing
 * follow the SAME three-mode formula:  traffic-fee + request-fee + domain-fee.
 *
 * Customer pricing lives in `customers.unit_price_{traffic,request,domain}`.
 * Cost pricing lives in `scene_costs` keyed by (provider, scene).
 *
 * NOTE on collection: the upstream collection flow is unchanged — it only
 * populates `traffic_gb`. `request_count` / `domain_count` are placeholders
 * (kept at 0 until the upstream API exposes them), so today only the traffic
 * part is non-zero on both sides — matching current behaviour.
 *
 * Cost aggregates are recomputed on the fly from the raw counts so they stay
 * correct when the cost configuration changes; revenue is a stored snapshot
 * per usage_records row (rewrite with `recomputeUsageAmounts` on price edit).
 */

// =====================================================
// Scene cost helpers (provider × scene)
// =====================================================

/**
 * List scene-cost rows.
 *
 * When `withStats` is true, every (provider, scene) row is augmented with
 * lifetime aggregates of customers attached to that combo:
 *   - customer_count
 *   - total_traffic_gb
 *   - total_request_count
 *   - total_domain_count
 *   - total_revenue
 *   - total_platform_cost
 *   - total_resource_cost
 *   - total_gross_profit
 *   - margin (gross_profit / revenue, null if revenue == 0)
 *
 * This is used by the "融合平台成本设置" modal so the operator can see
 * how each (provider, scene) cost configuration affects real numbers.
 */
function listSceneCosts(withStats = false) {
  const rows = db.prepare(`
    SELECT provider, scene, platform_cost_ratio,
           traffic_unit_price, request_unit_price, domain_unit_price,
           min_commit_gb, min_commit_start_month,
           remark, updated_at
    FROM scene_costs
    ORDER BY provider ASC, scene ASC
  `).all();

  if (!withStats) return rows;

  // Aggregate lifetime metrics per (provider, scene). Domain is MAX per
  // customer (X2 policy), then SUMmed across customers of the same combo;
  // traffic and request are pure SUM. Aggregation is done in JS because
  // revenue = SUM(amount) + Σ(peakDomains × customer.unit_price_domain)
  // depends on each customer's own domain price.
  const perCust = db.prepare(`
    SELECT c.id, c.provider, c.scene, c.unit_price_domain,
           c.plan_monthly_fee, c.plan_fee_start_month, c.created_at, c.status, c.terminated_at,
           COALESCE(SUM(u.traffic_gb),0)    AS traffic,
           COALESCE(SUM(u.request_count),0) AS requests,
           COALESCE(MAX(u.domain_count),0)  AS domains,
           COALESCE(SUM(u.amount),0)        AS amount
    FROM customers c
    LEFT JOIN usage_records u ON u.customer_id = c.id
    GROUP BY c.id
  `).all();
  const alloc = buildPlanCostAlloc();
  const floorAlloc = buildTrafficFloorAlloc();

  const emptyAgg = () => ({ traffic: 0, requests: 0, domains: 0, amount: 0, domainRevenueFee: 0, planRevenue: 0, planCost: 0 });
  const aggMap = new Map();
  for (const r of perCust) {
    const key = `${r.provider}|${r.scene}`;
    if (!aggMap.has(key)) aggMap.set(key, emptyAgg());
    const a = aggMap.get(key);
    a.traffic  += Number(r.traffic  || 0);
    a.requests += Number(r.requests || 0);
    a.domains  += Number(r.domains  || 0);
    a.amount   += Number(r.amount   || 0);
    a.domainRevenueFee += Number(r.domains || 0) * Number(r.unit_price_domain || 0);
    a.planRevenue += planRevenueOf(r, null);
    a.planCost    += planCostOf(alloc, r.id, null);
  }

  // Customer count per (provider, scene), even when no usage exists yet.
  const cntRows = db.prepare(`
    SELECT provider, scene, COUNT(*) AS n FROM customers GROUP BY provider, scene
  `).all();
  const cntMap = new Map(cntRows.map(r => [`${r.provider}|${r.scene}`, r.n]));

  return rows.map(r => {
    const key = `${r.provider}|${r.scene}`;
    const a = aggMap.get(key) || emptyAgg();
    const traffic  = Number(a.traffic || 0);
    const requests = Number(a.requests || 0);
    const domains  = Number(a.domains || 0);
    // Revenue = SUM(amount) + Σ(peak × customer's own domain price) + plan fees.
    const revenue  = Number(a.amount || 0) + Number(a.domainRevenueFee || 0) + a.planRevenue;
    const platformCost = revenue * Number(r.platform_cost_ratio || 0);
    // Traffic fee includes the monthly floor uplift of this combo.
    const floorFee     = floorUpliftCombo(floorAlloc, r.provider, r.scene, null);
    const trafficFee   = traffic  * Number(r.traffic_unit_price || 0) + floorFee;
    const requestFee   = requests * Number(r.request_unit_price || 0);
    const domainFee    = domains  * Number(r.domain_unit_price || 0);
    const resourceCost = trafficFee + requestFee + domainFee + a.planCost;
    const profit = revenue - platformCost - resourceCost;
    return {
      ...r,
      customer_count:        cntMap.get(key) || 0,
      total_traffic_gb:      round4(traffic),
      total_request_count:   round2(requests),
      total_domain_count:    round2(domains),
      total_revenue:         round2(revenue),
      total_platform_cost:   round2(platformCost),
      total_traffic_fee:     round2(trafficFee),
      total_traffic_floor_fee: round2(floorFee),
      total_request_fee:     round2(requestFee),
      total_domain_fee:      round2(domainFee),
      total_plan_revenue:    round2(a.planRevenue),
      total_plan_cost:       round2(a.planCost),
      total_resource_cost:   round2(resourceCost),
      total_gross_profit:    round2(profit),
      margin: revenue > 0 ? round4(profit / revenue) : null,
    };
  });
}

function getSceneCost(provider, scene) {
  const row = db.prepare(`
    SELECT provider, scene, platform_cost_ratio,
           traffic_unit_price, request_unit_price, domain_unit_price,
           min_commit_gb, min_commit_start_month
    FROM scene_costs WHERE provider = ? AND scene = ?
  `).get(provider, scene);
  return row || {
    provider, scene,
    platform_cost_ratio: 0,
    traffic_unit_price: 0,
    request_unit_price: 0,
    domain_unit_price: 0,
    min_commit_gb: 0,
    min_commit_start_month: null,
  };
}

function setSceneCost(provider, scene, {
  platform_cost_ratio, traffic_unit_price, request_unit_price, domain_unit_price,
  min_commit_gb, min_commit_start_month, remark,
}) {
  if (!provider) throw new Error('provider is required');
  if (!scene) throw new Error('scene is required');
  const floorGb = Math.max(0, Number(min_commit_gb || 0));
  let floorStart = min_commit_start_month === undefined
    ? (getSceneCost(provider, scene).min_commit_start_month || null)
    : min_commit_start_month;
  if (floorStart !== null && floorStart !== '' && !validMonth(floorStart)) {
    throw new Error('min_commit_start_month must be YYYY-MM');
  }
  if (!floorStart) floorStart = null;
  // A floor without a start month starts this month, so turning it on never
  // back-bills closed months.
  if (floorGb > 0 && !floorStart) floorStart = nowYearMonth();
  db.prepare(`
    INSERT INTO scene_costs
      (provider, scene, platform_cost_ratio, traffic_unit_price, request_unit_price, domain_unit_price,
       min_commit_gb, min_commit_start_month, remark, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(provider, scene) DO UPDATE SET
      platform_cost_ratio    = excluded.platform_cost_ratio,
      traffic_unit_price     = excluded.traffic_unit_price,
      request_unit_price     = excluded.request_unit_price,
      domain_unit_price      = excluded.domain_unit_price,
      min_commit_gb          = excluded.min_commit_gb,
      min_commit_start_month = excluded.min_commit_start_month,
      remark                 = excluded.remark,
      updated_at             = excluded.updated_at
  `).run(
    provider,
    scene,
    Number(platform_cost_ratio || 0),
    Number(traffic_unit_price || 0),
    Number(request_unit_price || 0),
    Number(domain_unit_price || 0),
    floorGb,
    floorStart,
    remark || null,
  );
  return getSceneCost(provider, scene);
}

/** Build a {(provider,scene) -> cost} lookup. */
function buildCostMap() {
  const map = new Map();
  for (const r of listSceneCosts(false)) {
    map.set(`${r.provider}|${r.scene}`, {
      platform:  Number(r.platform_cost_ratio || 0),
      traffic:   Number(r.traffic_unit_price || 0),
      request:   Number(r.request_unit_price || 0),
      domain:    Number(r.domain_unit_price || 0),
      floor:     Number(r.min_commit_gb || 0),
      floorStart: validMonth(r.min_commit_start_month),
    });
  }
  return map;
}

/** Resolve the cost config for a given (provider, scene), falling back to
 *  the provider's default scene ('download') when the exact combo is missing. */
function resolveCost(cm, provider, scene) {
  return cm.get(`${provider}|${scene}`)
      || cm.get(`${provider}|download`)
      || { platform: 0, traffic: 0, request: 0, domain: 0, floor: 0, floorStart: null };
}

// =====================================================
// Monthly plan fees (套餐月费)
//
//   Revenue side — customers.plan_monthly_fee (USDT/月)
//     Charged in FULL for every month in
//       [plan_fee_start_month (fallback: created month), end]
//     where end = current month, or the termination month for a
//     terminated customer. Folded into revenue (so it also reduces the
//     balance and is subject to platform_cost_ratio).
//
//   Cost side — provider_plan_fees.plan_monthly_fee (USDT/月, per platform)
//     For each month >= plan_start_month, the fee is split EVENLY across
//     the provider's customers active in that month (active = from
//     min(created month, first usage month) to end). Each customer's share
//     is folded into its resource cost, so customer / platform / overview
//     gross profit all stay consistent. A month in which the platform has
//     no active customer is not attributed anywhere.
// =====================================================

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
function validMonth(s) { return (typeof s === 'string' && MONTH_RE.test(s)) ? s : null; }
function ymOf(s) {
  const m = String(s || '').slice(0, 7);
  return MONTH_RE.test(m) ? m : null;
}
function nextMonth(ym) {
  let [y, m] = ym.split('-').map(Number);
  m += 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}
/** Inclusive list of YYYY-MM between from and to (capped at 100 years). */
function monthRange(from, to) {
  const out = [];
  if (!from || !to || from > to) return out;
  for (let cur = from; cur <= to && out.length < 1200; cur = nextMonth(cur)) out.push(cur);
  return out;
}
/** Last month a customer is billed / allocated: termination month or now. */
function customerEndMonth(c) {
  const now = nowYearMonth();
  if (c && c.status === 'terminated') {
    const t = ymOf(c.terminated_at);
    if (t && t < now) return t;
  }
  return now;
}
/** Months in which the customer pays its plan fee. */
function customerPlanMonths(c) {
  if (!c || !(Number(c.plan_monthly_fee || 0) > 0)) return [];
  const start = validMonth(c.plan_fee_start_month) || ymOf(c.created_at) || nowYearMonth();
  return monthRange(start, customerEndMonth(c));
}
/** Plan-fee revenue of a customer for one month, or lifetime when month is falsy. */
function planRevenueOf(c, month) {
  const months = customerPlanMonths(c);
  const fee = Number((c && c.plan_monthly_fee) || 0);
  if (month) return months.includes(month) ? fee : 0;
  return fee * months.length;
}

/** All platform plan-fee rows. */
function listProviderCosts() {
  return db.prepare(`
    SELECT provider, plan_monthly_fee, plan_start_month, remark, updated_at
    FROM provider_plan_fees ORDER BY provider ASC
  `).all();
}

/**
 * Upsert a platform's plan fee. `undefined` fields keep the stored value.
 * A positive fee without a start month starts from the current month, so
 * configuring a fee never silently back-bills history.
 */
function setProviderCost(provider, { plan_monthly_fee, plan_start_month, remark } = {}) {
  if (!provider) throw new Error('provider is required');
  const cur = db.prepare(`SELECT * FROM provider_plan_fees WHERE provider = ?`).get(provider) || {};
  const fee = plan_monthly_fee === undefined
    ? Number(cur.plan_monthly_fee || 0)
    : Math.max(0, Number(plan_monthly_fee) || 0);
  let start = plan_start_month === undefined ? (cur.plan_start_month || null) : plan_start_month;
  if (start !== null && !validMonth(start)) throw new Error('plan_start_month must be YYYY-MM');
  if (fee > 0 && !start) start = nowYearMonth();
  const rem = remark === undefined ? (cur.remark || null) : (remark || null);
  db.prepare(`
    INSERT INTO provider_plan_fees (provider, plan_monthly_fee, plan_start_month, remark, updated_at)
    VALUES (?, ?, ?, ?, datetime('now','localtime'))
    ON CONFLICT(provider) DO UPDATE SET
      plan_monthly_fee = excluded.plan_monthly_fee,
      plan_start_month = excluded.plan_start_month,
      remark           = excluded.remark,
      updated_at       = excluded.updated_at
  `).run(provider, fee, start, rem);
  return db.prepare(`SELECT * FROM provider_plan_fees WHERE provider = ?`).get(provider);
}

/**
 * Allocate every platform plan fee to customers.
 * @returns {Map<number, Map<string, number>>} customerId -> (month -> share USDT)
 */
function buildPlanCostAlloc() {
  const alloc = new Map();
  const plans = new Map();
  for (const r of listProviderCosts()) {
    const fee = Number(r.plan_monthly_fee || 0);
    if (fee > 0) plans.set(r.provider, { fee, start: validMonth(r.plan_start_month) });
  }
  if (!plans.size) return alloc;

  const customers = db.prepare(`
    SELECT id, provider, status, created_at, terminated_at FROM customers
  `).all();
  const firstUsage = new Map(db.prepare(`
    SELECT customer_id, MIN(substr(usage_date, 1, 7)) AS m FROM usage_records GROUP BY customer_id
  `).all().map(r => [r.customer_id, r.m]));

  const members = new Map(); // `${provider}|${month}` -> [customerId]
  for (const c of customers) {
    const plan = plans.get(c.provider);
    if (!plan) continue;
    const starts = [ymOf(c.created_at), ymOf(firstUsage.get(c.id))].filter(Boolean).sort();
    let from = starts[0] || nowYearMonth();
    if (plan.start && plan.start > from) from = plan.start;
    for (const m of monthRange(from, customerEndMonth(c))) {
      const key = `${c.provider}|${m}`;
      if (!members.has(key)) members.set(key, []);
      members.get(key).push(c.id);
    }
  }
  for (const [key, ids] of members) {
    const share = plans.get(key.split('|')[0]).fee / ids.length;
    for (const id of ids) {
      if (!alloc.has(id)) alloc.set(id, new Map());
      alloc.get(id).set(key.split('|')[1], share);
    }
  }
  return alloc;
}

/** Per-request cache of the allocation, keyed on the cost map object. */
function getPlanAlloc(cm) {
  if (!cm) return buildPlanCostAlloc();
  if (!cm.__planAlloc) cm.__planAlloc = buildPlanCostAlloc();
  return cm.__planAlloc;
}

/** A customer's allocated platform plan cost for one month, or lifetime. */
function planCostOf(alloc, customerId, month) {
  const m = alloc.get(customerId);
  if (!m) return 0;
  if (month) return Number(m.get(month) || 0);
  let s = 0;
  for (const v of m.values()) s += v;
  return s;
}

// =====================================================
// Cost-side monthly traffic floor (流量保底)
//
//   scene_costs.min_commit_gb / min_commit_start_month, per (provider, scene).
//
//   For every month >= min_commit_start_month the upstream platform bills us
//   for max(floor, actual_month_traffic) instead of the raw traffic. The
//   EXTRA cost over the plain traffic×price line is
//       uplift(m) = max(0, floor - combo_traffic(m)) * traffic_unit_price
//   and is shared across the customers of the combo in that month pro rata to
//   their own traffic (split evenly when the whole combo was idle).
//
//   Per-month traffic cost of a customer is therefore
//       month_traffic_gb * traffic_unit_price + uplift share
//   so `total_traffic_fee` = base traffic fee + floor uplift everywhere, and
//   the numbers always add up to the floor-billed amount.
//
//   A floor never applies to a month in which the combo had no traffic at all
//   AND which precedes every usage month — i.e. configuring a floor cannot
//   invent charges for periods before the platform was actually in use.
// =====================================================

/**
 * Build the monthly floor uplift per customer.
 * @returns {{
 *   perCust:  Map<number, Map<string, number>>,  customerId -> (month -> uplift USDT)
 *   perCombo: Map<string, Map<string, number>>,  `${provider}|${scene}` -> (month -> uplift USDT)
 *   perMonth: Map<string, number>,               month -> uplift USDT (all combos)
 * }}
 */
function buildTrafficFloorAlloc() {
  const perCust  = new Map();
  const perCombo = new Map();
  const perMonth = new Map();
  const floors = db.prepare(`
    SELECT provider, scene, traffic_unit_price, min_commit_gb, min_commit_start_month
    FROM scene_costs WHERE min_commit_gb > 0
  `).all().filter(r => Number(r.traffic_unit_price || 0) > 0);
  if (!floors.length) return { perCust, perCombo, perMonth };

  const rowMonth = new Map(floors.map(r => [`${r.provider}|${r.scene}`, r]));
  const customers = db.prepare(`
    SELECT id, provider, scene, status, created_at, terminated_at FROM customers
  `).all();

  // customerId -> (month -> traffic GB), plus the combo's monthly total.
  const custMonth = new Map();
  const comboMonth = new Map();   // `${provider}|${scene}|${month}` -> GB
  for (const r of db.prepare(`
    SELECT customer_id, substr(usage_date, 1, 7) AS m,
           COALESCE(SUM(traffic_gb), 0) AS gb
    FROM usage_records GROUP BY customer_id, m
  `).all()) {
    const c = customers.find(x => x.id === r.customer_id);   // small N, fine
    if (!c) continue;
    const key = `${c.provider}|${c.scene || 'download'}`;
    if (!rowMonth.has(key)) continue;
    if (!custMonth.has(c.id)) custMonth.set(c.id, new Map());
    custMonth.get(c.id).set(r.m, Number(r.gb || 0));
    const ck = `${key}|${r.m}`;
    comboMonth.set(ck, (comboMonth.get(ck) || 0) + Number(r.gb || 0));
  }

  const now = nowYearMonth();
  for (const f of floors) {
    const key   = `${f.provider}|${f.scene}`;
    const floor = Number(f.min_commit_gb || 0);
    const price = Number(f.traffic_unit_price || 0);
    const members = customers.filter(c =>
      c.provider === f.provider && (c.scene || 'download') === f.scene);
    if (!members.length) continue;

    // First chargeable month: max(effective month, first month with traffic
    // anywhere in this combo) — no phantom floors before the combo existed.
    let firstTraffic = null;
    for (const m of comboMonth.keys()) {
      const [p, s, mm] = m.split('|');
      if (p === f.provider && s === f.scene && (firstTraffic === null || mm < firstTraffic)) {
        firstTraffic = mm;
      }
    }
    const start = validMonth(f.min_commit_start_month) || firstTraffic || now;
    const from  = firstTraffic && firstTraffic > start ? firstTraffic : start;

    for (const month of monthRange(from, now)) {
      const totalGb = Number(comboMonth.get(`${key}|${month}`) || 0);
      const uplift  = round2(Math.max(0, floor - totalGb) * price);
      if (uplift <= 0) continue;
      if (!perCombo.has(key)) perCombo.set(key, new Map());
      perCombo.get(key).set(month, uplift);
      perMonth.set(month, round2((perMonth.get(month) || 0) + uplift));

      // Share the uplift pro rata to each member's own traffic that month;
      // split evenly when the combo was completely idle.
      const active = members.filter(c => month <= customerEndMonth(c));
      if (!active.length) continue;
      for (const c of active) {
        const gb = Number((custMonth.get(c.id) || new Map()).get(month) || 0);
        const share = totalGb > 0 ? uplift * (gb / totalGb) : uplift / active.length;
        if (!perCust.has(c.id)) perCust.set(c.id, new Map());
        const m = perCust.get(c.id);
        m.set(month, round2((m.get(month) || 0) + share));
      }
    }
  }
  return { perCust, perCombo, perMonth };
}

/** Per-request cache of the floor allocation, keyed on the cost map object. */
function getFloorAlloc(cm) {
  if (!cm) return buildTrafficFloorAlloc();
  if (!cm.__floorAlloc) cm.__floorAlloc = buildTrafficFloorAlloc();
  return cm.__floorAlloc;
}

/** A customer's floor uplift for one month, or lifetime (sum) when falsy. */
function floorUpliftOf(alloc, customerId, month) {
  const m = alloc.perCust.get(customerId);
  if (!m) return 0;
  if (month) return round2(Number(m.get(month) || 0));
  let s = 0;
  for (const v of m.values()) s += v;
  return round2(s);
}

/** A combo's floor uplift for one month, or lifetime when falsy. */
function floorUpliftCombo(alloc, provider, scene, month) {
  const m = alloc.perCombo.get(`${provider}|${scene}`);
  if (!m) return 0;
  if (month) return round2(Number(m.get(month) || 0));
  let s = 0;
  for (const v of m.values()) s += v;
  return round2(s);
}

// =====================================================
// Provider × scene summary (for overview "by data source" card)
// =====================================================

/**
 * Aggregate metrics grouped by `customers.provider, customers.scene`, for the
 * dashboard's "按融合平台汇总" card.
 *
 * Returns:
 *   [{
 *      provider, scene, customer_count,
 *      // current month
 *      month, month_traffic_gb, month_request_count, month_domain_count,
 *      month_revenue, month_platform_cost, month_resource_cost,
 *      month_traffic_fee, month_request_fee, month_domain_fee,
 *      month_gross_profit, month_margin,
 *      // lifetime
 *      total_traffic_gb, total_request_count, total_domain_count,
 *      total_revenue, total_platform_cost, total_resource_cost,
 *      total_traffic_fee, total_request_fee, total_domain_fee,
 *      total_gross_profit, total_margin,
 *      // configuration snapshot
 *      platform_cost_ratio, traffic_unit_price, request_unit_price, domain_unit_price,
 *   }, ...]
 *
 * Sorted by provider, then scene.
 */
function listProviderSummaries(month) {
  const isAll = month === 'all' || month === 'ALL';
  const m = isAll ? null : (month || nowYearMonth());
  const cm = buildCostMap();

  // Customers per (provider, scene) (count, even if 0 usage).
  const cntRows = db.prepare(`
    SELECT provider, scene, COUNT(*) AS n FROM customers GROUP BY provider, scene
  `).all();
  const cntMap = new Map(cntRows.map(r => [`${r.provider}|${r.scene}`, r.n]));

  // Per-customer per-period aggregates. Domain is MAX (X2 policy), traffic
  // and request are SUM. We aggregate in JS instead of SQL because each
  // customer has its OWN domain price, so revenue = SUM(amount) + peakDomain
  // × customer.unit_price_domain must be computed per-customer before
  // rolling up to (provider, scene).
  const allCustomers = db.prepare(`
    SELECT id, provider, scene, unit_price_domain,
           plan_monthly_fee, plan_fee_start_month, created_at, status, terminated_at
    FROM customers
  `).all();
  const alloc = getPlanAlloc(cm);
  const floorAlloc = getFloorAlloc(cm);

  const commitAll  = minCommitRowsByCustomer(null);
  const commitMonth = isAll ? null : minCommitRowsByCustomer(m);
  const perCust = new Map(); // customerId -> {life,{traffic,requests,domains,amount}, month{...}}
  for (const c of allCustomers) {
    perCust.set(c.id, {
      provider: c.provider,
      scene:    c.scene || 'download',
      priceDomain: Number(c.unit_price_domain || 0),
      planRevenueLife:  planRevenueOf(c, null),
      planRevenueMonth: isAll ? planRevenueOf(c, null) : planRevenueOf(c, m),
      planCostLife:     planCostOf(alloc, c.id, null),
      planCostMonth:    isAll ? planCostOf(alloc, c.id, null) : planCostOf(alloc, c.id, m),
      life:  { traffic: 0, requests: 0, domains: 0, amount: 0 },
      month: { traffic: 0, requests: 0, domains: 0, amount: 0 },
      minAdjustLife: 0,
      minAdjustMonth: 0,
    });
  }

  // Min-commit floor overlay (same rule as getCustomerStats /
  // getCustomerMonthlyUsage): for each settled month, the floor fee replaces
  // that month's raw traffic-fee portion of revenue.
  for (const [cid, p] of perCust) {
    const monthsAll = commitAll.get(cid);
    if (monthsAll) {
      for (const [mo, cr] of monthsAll) {
        const ov = minCommitMonthOverlay(cid, mo, cr);
        if (ov) p.minAdjustLife += ov.fee - ov.displaced;
      }
    }
    if (!isAll) {
      const cr = commitMonth && commitMonth.get(cid) ? commitMonth.get(cid).get(m) : null;
      const ov = minCommitMonthOverlay(cid, m, cr);
      if (ov) p.minAdjustMonth = ov.fee - ov.displaced;
    }
  }

  // Lifetime per-customer aggregate: domain = MAX, rest = SUM.
  const lifePerCust = db.prepare(`
    SELECT customer_id,
           COALESCE(SUM(traffic_gb),0)    AS traffic,
           COALESCE(SUM(request_count),0) AS requests,
           COALESCE(MAX(domain_count),0)  AS domains,
           COALESCE(SUM(amount),0)        AS amount
    FROM usage_records
    GROUP BY customer_id
  `).all();
  for (const r of lifePerCust) {
    const p = perCust.get(r.customer_id);
    if (!p) continue;
    p.life = {
      traffic:  Number(r.traffic || 0),
      requests: Number(r.requests || 0),
      domains:  Number(r.domains || 0),
      amount:   Number(r.amount || 0),
    };
  }

  // Month-scoped per-customer aggregate (skipped in 'all' mode).
  if (!isAll) {
    const monthPerCust = db.prepare(`
      SELECT customer_id,
             COALESCE(SUM(traffic_gb),0)    AS traffic,
             COALESCE(SUM(request_count),0) AS requests,
             COALESCE(MAX(domain_count),0)  AS domains,
             COALESCE(SUM(amount),0)        AS amount
      FROM usage_records
      WHERE substr(usage_date,1,7) = ?
      GROUP BY customer_id
    `).all(m);
    for (const r of monthPerCust) {
      const p = perCust.get(r.customer_id);
      if (!p) continue;
      p.month = {
        traffic:  Number(r.traffic || 0),
        requests: Number(r.requests || 0),
        domains:  Number(r.domains || 0),
        amount:   Number(r.amount || 0),
      };
    }
  }

  // Roll up per-customer numbers to (provider, scene). Domain metrics from
  // each customer are ADDED at this level (each customer contributes its
  // own peak); revenue = SUM(amount) + SUM(customer.peakDomains × customer.priceDomain).
  const lifeMap  = new Map();   // key -> { traffic, requests, domains, amount, domainRevenueFee, planRevenue, planCost }
  const monthMap = new Map();
  const ensure = (mp, key) => {
    if (!mp.has(key)) mp.set(key, { traffic: 0, requests: 0, domains: 0, amount: 0, domainRevenueFee: 0, planRevenue: 0, planCost: 0, minAdjust: 0 });
    return mp.get(key);
  };
  for (const [, p] of perCust) {
    const key = `${p.provider}|${p.scene}`;
    const L = ensure(lifeMap, key);
    L.traffic  += p.life.traffic;
    L.requests += p.life.requests;
    L.domains  += p.life.domains;
    L.amount   += p.life.amount;
    L.domainRevenueFee += p.life.domains * p.priceDomain;
    L.planRevenue += p.planRevenueLife;
    L.planCost    += p.planCostLife;
    L.minAdjust   += p.minAdjustLife;
    const M = ensure(monthMap, key);
    M.planRevenue += p.planRevenueMonth;
    M.planCost    += p.planCostMonth;
    if (isAll) {
      // Month view mirrors lifetime when isAll.
      M.traffic  += p.life.traffic;
      M.requests += p.life.requests;
      M.domains  += p.life.domains;
      M.amount   += p.life.amount;
      M.domainRevenueFee += p.life.domains * p.priceDomain;
      M.minAdjust += p.minAdjustLife;
    } else {
      M.traffic  += p.month.traffic;
      M.requests += p.month.requests;
      M.domains  += p.month.domains;
      M.amount   += p.month.amount;
      M.domainRevenueFee += p.month.domains * p.priceDomain;
      M.minAdjust += p.minAdjustMonth;
    }
  }

  // Build the union of (provider, scene) from configured costs + customers.
  const combos = new Set();
  for (const r of listSceneCosts(false)) combos.add(`${r.provider}|${r.scene}`);
  for (const r of cntRows) combos.add(`${r.provider}|${r.scene}`);

  const emptyAgg = { traffic: 0, requests: 0, domains: 0, amount: 0, domainRevenueFee: 0, planRevenue: 0, planCost: 0, minAdjust: 0 };
  const out = [];
  for (const key of combos) {
    const [provider, scene] = key.split('|');
    const cost = resolveCost(cm, provider, scene);

    const life  = lifeMap.get(key) || emptyAgg;
    const lifeTraffic  = Number(life.traffic || 0);
    const lifeRequests = Number(life.requests || 0);
    const lifeDomains  = Number(life.domains || 0);
    // Revenue = SUM(amount) + Σ(customer peak_domains × customer domain_price) + plan fees
    const lifeRevenue  = Number(life.amount || 0) + Number(life.domainRevenueFee || 0) + life.planRevenue + Number(life.minAdjust || 0);
    const lifePlatform = lifeRevenue * cost.platform;
    // Traffic cost includes the monthly floor uplift of this combo.
    const lifeFloorFee = floorUpliftCombo(floorAlloc, provider, scene, null);
    const lifeResource = lifeTraffic * cost.traffic + lifeFloorFee
                       + lifeRequests * cost.request + lifeDomains * cost.domain + life.planCost;

    const mo = monthMap.get(key) || emptyAgg;
    const mTraffic  = Number(mo.traffic || 0);
    const mRequests = Number(mo.requests || 0);
    const mDomains  = Number(mo.domains || 0);
    const mRevenue  = Number(mo.amount || 0) + Number(mo.domainRevenueFee || 0) + mo.planRevenue + Number(mo.minAdjust || 0);
    const mPlatform = mRevenue * cost.platform;
    const mFloorFee = isAll
      ? lifeFloorFee
      : floorUpliftCombo(floorAlloc, provider, scene, m);
    const mResource = mTraffic * cost.traffic + mFloorFee
                    + mRequests * cost.request + mDomains * cost.domain + mo.planCost;

    out.push({
      provider,
      scene,
      customer_count:       cntMap.get(key) || 0,
      // configuration
      platform_cost_ratio:  cost.platform,
      traffic_unit_price:   cost.traffic,
      request_unit_price:   cost.request,
      domain_unit_price:    cost.domain,
      min_commit_gb:        cost.floor,
      min_commit_start_month: cost.floorStart,
      // current period: month or 'all'
      month: isAll ? 'all' : m,
      month_traffic_gb:     round4(mTraffic),
      month_request_count:  round2(mRequests),
      month_domain_count:   round2(mDomains),
      month_revenue:        round2(mRevenue),
      month_platform_cost:  round2(mPlatform),
      month_traffic_fee:    round2(mTraffic * cost.traffic + mFloorFee),
      month_traffic_floor_fee: round2(mFloorFee),
      month_request_fee:    round2(mRequests * cost.request),
      month_domain_fee:     round2(mDomains * cost.domain),
      month_plan_revenue:   round2(mo.planRevenue),
      month_plan_cost:      round2(mo.planCost),
      month_resource_cost:  round2(mResource),
      month_gross_profit:   round2(mRevenue - mPlatform - mResource),
      month_margin:         mRevenue > 0 ? round4((mRevenue - mPlatform - mResource) / mRevenue) : null,
      // lifetime
      total_traffic_gb:     round4(lifeTraffic),
      total_request_count:  round2(lifeRequests),
      total_domain_count:   round2(lifeDomains),
      total_revenue:        round2(lifeRevenue),
      total_platform_cost:  round2(lifePlatform),
      total_traffic_fee:    round2(lifeTraffic * cost.traffic + lifeFloorFee),
      total_traffic_floor_fee: round2(lifeFloorFee),
      total_request_fee:    round2(lifeRequests * cost.request),
      total_domain_fee:     round2(lifeDomains * cost.domain),
      total_plan_revenue:   round2(life.planRevenue),
      total_plan_cost:      round2(life.planCost),
      total_resource_cost:  round2(lifeResource),
      total_gross_profit:   round2(lifeRevenue - lifePlatform - lifeResource),
      total_margin:         lifeRevenue > 0 ? round4((lifeRevenue - lifePlatform - lifeResource) / lifeRevenue) : null,
    });
  }
  out.sort((a, b) =>
    String(a.provider).localeCompare(String(b.provider)) ||
    String(a.scene).localeCompare(String(b.scene)));
  return out;
}

// =====================================================
// Customer-level aggregates
// =====================================================

/**
 * Aggregated balance / billing helpers for ONE customer.
 *
 *   total_recharge   = SUM(recharges.amount)
 *   total_traffic    = SUM(usage_records.traffic_gb)
 *   total_requests   = SUM(usage_records.request_count)     -- (0 today; placeholder)
 *   total_domains    = MAX(usage_records.domain_count)      -- peak, per X2 policy
 *   total_traffic_fee = total_traffic  * customer.unit_price_traffic  (already in amount)
 *   total_request_fee = total_requests * customer.unit_price_request  (already in amount)
 *   total_domain_fee  = total_domains  * customer.unit_price_domain   (NOT in amount)
 *   total_revenue    = SUM(usage_records.amount) + total_domain_fee
 *                    (amount holds traffic_fee + request_fee only; domain
 *                     is peak-based so it's added at aggregation time)
 *   total_platform   = total_revenue * scene_cost.platform_cost_ratio
 *   total_resource   = total_traffic  * cost.traffic
 *                    + total_requests * cost.request
 *                    + total_domains  * cost.domain           -- also peak-based
 *   total_profit     = total_revenue - total_platform - total_resource
 *   balance          = total_recharge - total_revenue
 */
function getCustomerStats(customerId, costMap) {
  const cm = costMap || buildCostMap();
  const c = db.prepare(`
    SELECT id, provider, scene, unit_price, unit_price_traffic, unit_price_request, unit_price_domain,
           min_commit_start_month, plan_monthly_fee, plan_fee_start_month, created_at, status, terminated_at
    FROM customers WHERE id = ?
  `).get(customerId);
  const provider = c ? c.provider : null;
  const scene    = c ? (c.scene || 'download') : 'download';
  const cost = resolveCost(cm, provider, scene);

  // Customer's own domain price (revenue side). Distinct from cost.domain.
  const priceDomain = c ? Number(c.unit_price_domain || 0) : 0;

  const r = db.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total
    FROM recharges WHERE customer_id = ?
  `).get(customerId);

  // NOTE: domain_count is MAX (peak), not SUM — see X2 policy above.
  const u = db.prepare(`
    SELECT COALESCE(SUM(amount),0)        AS amount_sum,
           COALESCE(SUM(traffic_gb),0)    AS traffic,
           COALESCE(SUM(request_count),0) AS requests,
           COALESCE(MAX(domain_count),0)  AS domains
    FROM usage_records WHERE customer_id = ?
  `).get(customerId);

  const totalRecharge = round2(r.total);
  const totalTraffic  = round4(u.traffic);
  const totalRequests = round2(u.requests);
  const totalDomains  = round2(u.domains);

  // Revenue-side domain fee: peak domains × customer's own domain price.
  const totalDomainRevenueFee = round2(totalDomains * priceDomain);

  // Min-commit lifetime overlay (any scene).
  //   For each settled month, the min-commit fee REPLACES that month's
  //   raw SUM(traffic_fee) in revenue (since fee = max(commit, actual) *
  //   price already covers the billable traffic at/above the commit
  //   floor). Non-settled months keep their raw traffic fee. Settlements
  //   before the customer's min_commit_start_month are ignored.
  //
  //   totalRevenue = SUM(amount)  // = traffic_fee + request_fee across all months
  //                - SUM(traffic_fee of settled months)     // strip out the raw
  //                + SUM(min_commit_fee of settled months)  // replace with commit fee
  //                + totalDomainRevenueFee
  let totalMinCommitFee     = 0;   // sum of chosen min-commit fees (final > mid)
  let displacedTrafficFee   = 0;   // sum of raw traffic_fee for the same months
  if (c) {
    const commitRows = db.prepare(`
      SELECT month, mode, fee FROM min_commit_records
      WHERE customer_id = ? AND month >= ?
    `).all(customerId, commitStartMonth(c));
    const perMonth = new Map();
    for (const cr of commitRows) {
      const prev = perMonth.get(cr.month);
      if (!prev || cr.mode === 'final') perMonth.set(cr.month, cr);
    }
    if (perMonth.size > 0) {
      const monthList = [...perMonth.keys()];
      const placeholders = monthList.map(() => '?').join(',');
      const perMonthTraffic = db.prepare(`
        SELECT substr(usage_date, 1, 7) AS month,
               COALESCE(SUM(traffic_fee), 0) AS tfee,
               COALESCE(SUM(request_fee), 0) AS rfee,
               COALESCE(SUM(amount),      0) AS amt
        FROM usage_records
        WHERE customer_id = ? AND substr(usage_date, 1, 7) IN (${placeholders})
        GROUP BY month
      `).all(customerId, ...monthList);
      const trafficByMonth = new Map();
      for (const row of perMonthTraffic) {
        // Fall back to (amount - request_fee) when traffic_fee column is
        // 0 on legacy rows written before per-fee snapshots existed.
        const t = Number(row.tfee || 0);
        const displaced = t > 0
          ? t
          : Math.max(0, Number(row.amt || 0) - Number(row.rfee || 0));
        trafficByMonth.set(row.month, displaced);
      }
      for (const cr of perMonth.values()) {
        totalMinCommitFee   += Number(cr.fee || 0);
        displacedTrafficFee += Number(trafficByMonth.get(cr.month) || 0);
      }
      totalMinCommitFee   = round2(totalMinCommitFee);
      displacedTrafficFee = round2(displacedTrafficFee);
    }
  }

  // Monthly plan fees: customer's own fee (revenue) and its share of the
  // platform's plan fee (cost).
  const totalPlanRevenue = round2(planRevenueOf(c, null));
  const totalPlanCost    = c ? round2(planCostOf(getPlanAlloc(cm), c.id, null)) : 0;

  const totalRevenue = round2(
    Number(u.amount_sum || 0) - displacedTrafficFee + totalMinCommitFee + totalDomainRevenueFee
    + totalPlanRevenue
  );

  // Cost side (three-mode + floor uplift + platform plan share).
  const totalFloorCost    = round2(floorUpliftOf(getFloorAlloc(cm), customerId, null));
  const totalTrafficCost  = round2(totalTraffic  * cost.traffic + totalFloorCost);
  const totalRequestCost  = round2(totalRequests * cost.request);
  const totalDomainCost   = round2(totalDomains  * cost.domain);
  const totalResource     = round2(totalTrafficCost + totalRequestCost + totalDomainCost + totalPlanCost);
  const totalPlatform     = round2(totalRevenue * cost.platform);   // % of revenue
  const totalProfit       = round2(totalRevenue - totalPlatform - totalResource);
  const balance           = round2(totalRecharge - totalRevenue);

  return {
    totalRecharge,
    totalUsage:    totalRevenue, // alias kept for backwards-compat
    totalRevenue,
    totalTraffic,
    totalRequests,
    totalDomains,
    totalPlatformCost: totalPlatform,
    // Cost-side fee decomposition (matches resource-cost formula).
    totalTrafficFee:   totalTrafficCost,
    // 流量保底补差 (already inside totalTrafficFee).
    totalTrafficFloorFee: totalFloorCost,
    totalRequestFee:   totalRequestCost,
    totalDomainFee:    totalDomainCost,
    // Revenue-side domain fee (customer price × peak domains), kept
    // separately so the UI can surface it alongside SUM(amount).
    totalDomainRevenueFee,
    // Revenue-side CN2 min-commit top-up (0 for non-CN2). Sum of the
    // preferred (final > mid) settlement fee across all settled months.
    totalMinCommitFee,
    // 套餐月费收入 (revenue side) / 平台套餐月费分摊成本 (in resource cost).
    totalPlanRevenue,
    totalPlanCost,
    totalResourceCost: totalResource,
    totalGrossProfit:  totalProfit,
    balance,
  };
}

/**
 * Monthly traffic / billing breakdown for a customer.
 *
 * Per X2 policy:
 *   - traffic_gb / request_count are SUMmed daily (flow metrics).
 *   - domain_count is MAX per month (peak snapshot).
 *   - amount stored on each row = traffic_fee + request_fee (no domain).
 *   - revenue = SUM(amount) + MAX(domain_count) * customer.unit_price_domain.
 */
/**
 * Monthly traffic / billing breakdown for a customer.
 *
 * Per X2 policy:
 *   - traffic_gb / request_count are SUMmed daily (flow metrics).
 *   - domain_count is MAX per month (peak snapshot).
 *   - amount stored on each row = traffic_fee + request_fee (no domain).
 *   - revenue = SUM(amount) + MAX(domain_count) * customer.unit_price_domain.
 *
 * CN2 min-commit overlay:
 *   When a settlement row exists for the month, the min-commit fee
 *   (= max(commit, actual) * unit_price) REPLACES the raw traffic fee
 *   (SUM(traffic_fee)) in revenue, because it already covers the
 *   billable traffic at or above the commit floor. Request/domain fees
 *   stay untouched.
 */
function getCustomerMonthlyUsage(customerId, month, costMap) {
  const cm = costMap || buildCostMap();
  const c = db.prepare(`
    SELECT id, provider, scene, unit_price_domain, min_commit_start_month,
           plan_monthly_fee, plan_fee_start_month, created_at, status, terminated_at
    FROM customers WHERE id = ?
  `).get(customerId);
  const cost = resolveCost(cm, c && c.provider, c && (c.scene || 'download'));
  const priceDomain = c ? Number(c.unit_price_domain || 0) : 0;
  const alloc = getPlanAlloc(cm);
  const floorAlloc = getFloorAlloc(cm);

  let sql = `
    SELECT substr(usage_date, 1, 7)  AS month,
           ROUND(SUM(traffic_gb), 4) AS traffic_gb,
           ROUND(SUM(request_count), 2) AS request_count,
           ROUND(MAX(domain_count), 2)  AS domain_count,
           ROUND(SUM(traffic_fee), 2) AS traffic_fee_sum,
           ROUND(SUM(request_fee), 2) AS request_fee_sum,
           ROUND(SUM(amount),     2) AS amount,
           COUNT(*)                  AS days
    FROM usage_records
    WHERE customer_id = ?
  `;
  const params = [customerId];
  if (month) { sql += ` AND substr(usage_date, 1, 7) = ?`; params.push(month); }
  sql += ` GROUP BY month ORDER BY month ASC`;

  const rows = db.prepare(sql).all(...params);

  // Months carrying only plan fees (no usage yet) still need a row.
  if (c) {
    const seen = new Set(rows.map(r => r.month));
    const planMonths = new Set(customerPlanMonths(c));
    const allocMonths = alloc.get(c.id);
    if (allocMonths) for (const k of allocMonths.keys()) planMonths.add(k);
    for (const pm of planMonths) {
      if (seen.has(pm) || (month && pm !== month)) continue;
      rows.push({ month: pm, traffic_gb: 0, request_count: 0, domain_count: 0,
        traffic_fee_sum: 0, request_fee_sum: 0, amount: 0, days: 0 });
    }
    rows.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
  }

  // Min-commit (any scene): for each month, if we've settled a fee (see
  // services/minCommit.js), it replaces the raw traffic-fee portion of
  // monthly revenue. Priority: 'final' (locked settlement) overrides
  // 'mid' (preview settlement) so the same month can carry a preview
  // number from the 1st until the 1st-of-next-month cron replaces it
  // with the definitive value. Months before min_commit_start_month are
  // ignored.
  const commitByMonth = new Map();
  if (c) {
    let cSql = `
      SELECT month, mode, fee, shortfall_gb, min_commit_gb, actual_gb, unit_price
      FROM min_commit_records WHERE customer_id = ? AND month >= ?
    `;
    const cParams = [customerId, commitStartMonth(c)];
    if (month) { cSql += ` AND month = ?`; cParams.push(month); }
    const commitRows = db.prepare(cSql).all(...cParams);
    for (const cr of commitRows) {
      const prev = commitByMonth.get(cr.month);
      if (!prev || cr.mode === 'final') commitByMonth.set(cr.month, cr);
    }
  }

  return rows.map(r => {
    const traffic  = Number(r.traffic_gb || 0);
    const requests = Number(r.request_count || 0);
    const domains  = Number(r.domain_count || 0);
    const amount   = Number(r.amount || 0);          // traffic+request fees only
    const trafficFeeSum = Number(r.traffic_fee_sum || 0);
    const requestFeeSum = Number(r.request_fee_sum || 0);
    // Revenue-side domain fee: peak domains × customer's own domain price.
    const domainRevenueFee = round2(domains * priceDomain);

    // CN2 min-commit REPLACES the raw traffic fee when a settlement exists.
    //   revenue_traffic_portion = commit ? min_commit_fee : SUM(traffic_fee)
    // Fall back to `amount - request_fee_sum` when traffic_fee_sum is 0
    // for legacy rows written before the per-fee columns were populated.
    const commit = commitByMonth.get(r.month) || null;
    const minCommitFee = commit ? round2(Number(commit.fee || 0)) : 0;
    const rawTrafficFee = trafficFeeSum > 0
      ? trafficFeeSum
      : round2(Math.max(0, amount - requestFeeSum));
    const trafficRevenueFee = commit ? minCommitFee : rawTrafficFee;
    const planRevenue = round2(planRevenueOf(c, r.month));
    const planCost    = c ? round2(planCostOf(alloc, c.id, r.month)) : 0;
    // Cost-side floor uplift of the customer's (provider, scene) for the month.
    const floorFee    = c ? floorUpliftOf(floorAlloc, c.id, r.month) : 0;
    const revenue = round2(trafficRevenueFee + requestFeeSum + domainRevenueFee + planRevenue);

    // Cost-side per-axis fees (driven by scene_costs) + platform plan share.
    const trafficFee = round2(traffic * cost.traffic + floorFee);
    const requestFee = round2(requests * cost.request);
    const domainFee  = round2(domains * cost.domain);
    const resource   = round2(trafficFee + requestFee + domainFee + planCost);
    const platform   = round2(revenue * cost.platform);
    return {
      month:         r.month,
      traffic_gb:    round4(traffic),
      request_count: round2(requests),
      domain_count:  round2(domains),         // MAX for the month
      amount:        round2(amount),          // legacy: traffic_fee+request_fee only
      revenue:       revenue,                 // min-commit REPLACES traffic fee when settled
      domain_revenue_fee: domainRevenueFee,   // surfaced for UI transparency
      // CN2 min-commit surfacing (all zeros for non-CN2 / not-yet-settled months).
      min_commit_gb:           commit ? Number(commit.min_commit_gb || 0) : 0,
      min_commit_actual_gb:    commit ? Number(commit.actual_gb || 0)     : 0,
      min_commit_shortfall_gb: commit ? Number(commit.shortfall_gb || 0)  : 0,
      min_commit_fee:          minCommitFee,
      min_commit_mode:         commit ? commit.mode : null,
      // Traffic-fee attribution: what actually landed in revenue vs the
      // raw SUM(traffic_fee) captured from usage_records. Handy for the UI
      // to explain "why is my revenue higher than my raw traffic × price".
      traffic_revenue_fee:     round2(trafficRevenueFee),
      raw_traffic_fee:         round2(rawTrafficFee),
      platform_cost: platform,
      traffic_fee:   trafficFee,
      traffic_floor_fee: round2(floorFee),   // 流量保底补差（已含在 traffic_fee 内）
      request_fee:   requestFee,
      domain_fee:    domainFee,
      plan_revenue:  planRevenue,             // 套餐月费收入
      plan_cost:     planCost,                // 平台套餐月费分摊 (in resource_cost)
      resource_cost: resource,
      gross_profit:  round2(revenue - platform - resource),
      days:          r.days,
    };
  });
}

/**
 * For dashboard list: every customer + current-month and lifetime metrics.
 */
function listCustomersWithStats(month) {
  // "all" / 'all' / null  =>  use lifetime numbers as the "current period".
  const isAll = month === 'all' || month === 'ALL';
  const m = isAll ? null : (month || nowYearMonth());
  // Drag-and-drop order first; never-ordered customers (sort_order = 0, e.g.
  // newly created) follow at the end by id.
  const customers = db.prepare(`
    SELECT * FROM customers
    ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END, sort_order ASC, id ASC
  `).all();
  const cm = buildCostMap();
  const commitMap = isAll ? null : minCommitRowsByCustomer(m);

  // NOTE: domain_count is MAX (peak per month, X2 policy); traffic/request are SUM.
  const monthRow = db.prepare(`
    SELECT COALESCE(SUM(traffic_gb),0)     AS traffic_gb,
           COALESCE(SUM(request_count),0)  AS request_count,
           COALESCE(MAX(domain_count),0)   AS domain_count,
           COALESCE(SUM(amount),0)         AS amount
    FROM usage_records
    WHERE customer_id = ? AND substr(usage_date,1,7) = ?
  `);

  return customers.map(c => {
    const s = getCustomerStats(c.id, cm);
    const cost = resolveCost(cm, c.provider, c.scene || 'download');
    // Customer's own domain price (revenue side).
    const priceDomain = Number(c.unit_price_domain || 0);

    let monthTraffic, monthRequests, monthDomains, monthRevenue,
        monthResource, monthPlatform, monthProfit, monthPlanRevenue, monthPlanCost, monthFloorFee;
    let monthMinCommitFee = 0, monthMinCommitMode = null;
    if (isAll) {
      // "全区间" mode — current-period numbers are simply the lifetime ones.
      monthTraffic   = s.totalTraffic;
      monthRequests  = s.totalRequests;
      monthDomains   = s.totalDomains;
      monthRevenue   = s.totalRevenue;
      monthResource  = s.totalResourceCost;
      monthPlatform  = s.totalPlatformCost;
      monthProfit    = s.totalGrossProfit;
      monthPlanRevenue = s.totalPlanRevenue;
      monthPlanCost    = s.totalPlanCost;
      monthFloorFee    = s.totalTrafficFloorFee;
    } else {
      const mr = monthRow.get(c.id, m);
      monthTraffic   = Number(mr.traffic_gb || 0);
      monthRequests  = Number(mr.request_count || 0);
      monthDomains   = Number(mr.domain_count || 0);
      // amount holds traffic_fee + request_fee only; add domain revenue at
      // customer's own domain price using peak domains.
      const amountSum         = Number(mr.amount || 0);
      const domainRevenueFee  = round2(monthDomains * priceDomain);
      monthPlanRevenue = round2(planRevenueOf(c, m));
      monthPlanCost    = round2(planCostOf(getPlanAlloc(cm), c.id, m));
      monthFloorFee    = round2(floorUpliftOf(getFloorAlloc(cm), c.id, m));
      // Min-commit floor (final > mid) REPLACES the month's raw traffic fee
      // portion of revenue when a settlement exists for the month — same
      // rule as getCustomerMonthlyUsage().
      const commitRow = commitMap && commitMap.get(c.id) ? commitMap.get(c.id).get(m) : null;
      const overlay = minCommitMonthOverlay(c.id, m, commitRow);
      if (overlay) {
        monthMinCommitFee  = overlay.fee;
        monthMinCommitMode = overlay.mode;
      }
      const revenueFromUsage = overlay
        ? round2(amountSum - overlay.displaced + overlay.fee)
        : amountSum;
      monthRevenue    = round2(revenueFromUsage + domainRevenueFee + monthPlanRevenue);
      // Cost side (three-mode + floor uplift + platform plan share).
      monthResource   = round2(monthTraffic * cost.traffic + monthFloorFee
                            + monthRequests * cost.request
                            + monthDomains  * cost.domain
                            + monthPlanCost);
      monthPlatform   = round2(monthRevenue * cost.platform);
      monthProfit     = round2(monthRevenue - monthPlatform - monthResource);
    }

    return {
      ...c,
      current_month:        isAll ? 'all' : m,
      month_traffic_gb:     round4(monthTraffic),
      month_request_count:  round2(monthRequests),
      month_domain_count:   round2(monthDomains),
      month_amount:         monthRevenue,
      month_revenue:        monthRevenue,
      month_platform_cost:  monthPlatform,
      month_traffic_fee:    round2(monthTraffic * cost.traffic + monthFloorFee),
      month_traffic_floor_fee: monthFloorFee,
      month_request_fee:    round2(monthRequests * cost.request),
      month_domain_fee:     round2(monthDomains * cost.domain),
      month_plan_revenue:   monthPlanRevenue,
      month_plan_cost:      monthPlanCost,
      month_min_commit_fee:  monthMinCommitFee,
      month_min_commit_mode: monthMinCommitMode,
      month_resource_cost:  monthResource,
      month_gross_profit:   monthProfit,
      total_recharge:       s.totalRecharge,
      total_usage:          s.totalUsage,
      total_revenue:        s.totalRevenue,
      total_traffic_gb:     s.totalTraffic,
      total_request_count:  s.totalRequests,
      total_domain_count:   s.totalDomains,
      total_platform_cost:  s.totalPlatformCost,
      total_traffic_fee:    s.totalTrafficFee,
      total_traffic_floor_fee: s.totalTrafficFloorFee,
      total_request_fee:    s.totalRequestFee,
      total_domain_fee:     s.totalDomainFee,
      total_plan_revenue:   s.totalPlanRevenue,
      total_plan_cost:      s.totalPlanCost,
      total_resource_cost:  s.totalResourceCost,
      total_gross_profit:   s.totalGrossProfit,
      balance:              s.balance,
      low_balance:          c.status !== 'terminated' && s.balance < c.alert_threshold,
      platform_cost_ratio:  cost.platform,
      traffic_unit_price:   cost.traffic,
      request_unit_price:   cost.request,
      domain_unit_price:    cost.domain,
    };
  });
}

// ---------- helpers ----------
/**
 * Lower bound (inclusive, YYYY-MM) for min-commit settlements that count
 * toward revenue. '' sorts before every 'YYYY-MM', so "no start month"
 * means every settlement counts.
 */
function commitStartMonth(c) {
  const s = c && c.min_commit_start_month;
  return (typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s)) ? s : '';
}

/**
 * Preferred min-commit settlement row per customer for ONE month (or all
 * months when `month` is null/falsy), respecting each customer's
 * min_commit_start_month. 'final' wins over 'mid'.
 * Returns Map<customer_id, Map<month, row>>.
 */
function minCommitRowsByCustomer(month) {
  const rows = db.prepare(`
    SELECT r.customer_id, r.month, r.mode, r.fee, r.shortfall_gb,
           r.min_commit_gb, r.actual_gb, r.unit_price,
           c.min_commit_start_month
    FROM min_commit_records r
    JOIN customers c ON c.id = r.customer_id
    ${month ? 'WHERE r.month = ?' : ''}
  `).all(...(month ? [month] : []));
  const out = new Map();
  for (const r of rows) {
    if (r.month < commitStartMonth(r)) continue;
    let per = out.get(r.customer_id);
    if (!per) { per = new Map(); out.set(r.customer_id, per); }
    const prev = per.get(r.month);
    if (!prev || r.mode === 'final') per.set(r.month, r);
  }
  return out;
}

/**
 * For one customer + one month, the revenue portion of the min-commit
 * settlement that REPLACES the raw traffic fee, or null when the month has
 * no qualifying settlement. Mirrors getCustomerMonthlyUsage():
 *   rawTrafficFee = SUM(traffic_fee), falling back to amount - request_fee
 */
function minCommitMonthOverlay(customerId, month, commitRow) {
  if (!commitRow) return null;
  const r = db.prepare(`
    SELECT COALESCE(SUM(traffic_fee), 0) AS tfee,
           COALESCE(SUM(request_fee), 0) AS rfee,
           COALESCE(SUM(amount), 0)      AS amt
    FROM usage_records
    WHERE customer_id = ? AND substr(usage_date, 1, 7) = ?
  `).get(customerId, month);
  const tfee = Number(r.tfee || 0);
  const displaced = tfee > 0 ? tfee : Math.max(0, Number(r.amt || 0) - Number(r.rfee || 0));
  return {
    fee: round2(Number(commitRow.fee || 0)),
    displaced: round2(displaced),
    mode: commitRow.mode,
  };
}
function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
function round4(n) { return Math.round((n + Number.EPSILON) * 10000) / 10000; }
function nowYearMonth() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * Re-stamp every `usage_records` row of the given customer (or all
 * customers when `customerId` is null) so that the three per-row price
 * snapshots and per-axis fees match the customer's *current* pricing.
 *
 * Per X2 policy:
 *   amount = traffic_fee + request_fee     (domain_fee NOT included)
 *   domain is billed monthly at MAX(domain_count) × price at aggregation time.
 *
 *   domain_fee column is still stamped per-row for auditability, even
 *   though it doesn't feed into `amount`.
 */
function recomputeUsageAmounts(customerId = null) {
  const customers = customerId
    ? db.prepare(`SELECT id, unit_price, unit_price_traffic, unit_price_request, unit_price_domain FROM customers WHERE id = ?`).all(customerId)
    : db.prepare(`SELECT id, unit_price, unit_price_traffic, unit_price_request, unit_price_domain FROM customers`).all();

  const upd = db.prepare(`
    UPDATE usage_records
    SET unit_price_traffic = ?,
        unit_price_request = ?,
        unit_price_domain  = ?,
        unit_price         = ?,
        traffic_fee        = ROUND(traffic_gb    * ?, 2),
        request_fee        = ROUND(request_count * ?, 2),
        domain_fee         = ROUND(domain_count  * ?, 2),
        amount             = ROUND(traffic_gb * ? + request_count * ?, 2)
    WHERE customer_id = ?
  `);

  let totalRows = 0;
  const tx = db.transaction(() => {
    for (const c of customers) {
      const pT = Number(c.unit_price_traffic || 0);
      const pR = Number(c.unit_price_request || 0);
      const pD = Number(c.unit_price_domain  || 0);
      const r = upd.run(pT, pR, pD, pT, pT, pR, pD, pT, pR, c.id);
      totalRows += r.changes;
    }
  });
  tx();

  return { customers: customers.length, rows: totalRows };
}

module.exports = {
  // customer aggregates
  getCustomerStats,
  getCustomerMonthlyUsage,
  listCustomersWithStats,
  recomputeUsageAmounts,
  // provider × scene aggregates
  listProviderSummaries,
  // scene cost configuration
  listSceneCosts,
  getSceneCost,
  setSceneCost,
  buildCostMap,
  resolveCost,
  // platform monthly plan fee (套餐月费成本)
  listProviderCosts,
  setProviderCost,
  // monthly traffic floor (流量保底)
  buildTrafficFloorAlloc,
  // misc
  nowYearMonth,
  round2,
  round4,
};
