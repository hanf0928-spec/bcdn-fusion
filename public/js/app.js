/* eslint-disable no-undef */
// ============================================================
// BCDN Fusion — frontend
// Layout: top tab bar (Overview + each customer) → single page area
// ============================================================

const API = {
  token: localStorage.getItem('bcdn_admin_token') || '',
  async request(method, url, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.token) headers['x-admin-token'] = this.token;
    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      const t = prompt('请输入管理员 Token：');
      if (t) {
        localStorage.setItem('bcdn_admin_token', t);
        this.token = t;
        return this.request(method, url, body);
      }
      throw new Error('unauthorized');
    }
    const j = await res.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j.data;
  },
  get(url)        { return this.request('GET',    url); },
  post(url, b)    { return this.request('POST',   url, b); },
  put(url, b)     { return this.request('PUT',    url, b); },
  del(url)        { return this.request('DELETE', url); },
};

const UI = {
  toast(msg, type = 'success') {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'fixed bottom-6 right-6 z-50 px-4 py-3 rounded-lg shadow-lg text-sm text-white';
    el.classList.add(type === 'error' ? 'bg-rose-600' : (type === 'info' ? 'bg-sky-600' : 'bg-emerald-600'));
    el.classList.remove('hidden');
    clearTimeout(this._t);
    this._t = setTimeout(() => el.classList.add('hidden'), 3500);
  },
  openModal(id)  { document.getElementById(id).classList.remove('hidden'); },
  closeModal(id) { document.getElementById(id).classList.add('hidden'); },
};

// ----- helpers -----
// NOTE: backend stores traffic in GB and unit_price in USDT/GB.
// The UI presents everything in TB and USDT/TB using SI 1000-base
// (1 TB = 1000 GB), matching common CDN billing practice. Conversion
// happens only at the presentation/edge layer; nothing on the server
// changes.
const GB_PER_TB = 1000;
const fmt = {
  money(n)   { return Number(n || 0).toFixed(2); },
  /** GB → "X.XXXX TB" (number only). */
  traffic(gb) { return (Number(gb || 0) / GB_PER_TB).toFixed(4); },
  /** USDT/GB → "X.XX" USDT/TB (number only, 2 decimals). */
  pricePerTB(pricePerGB) { return (Number(pricePerGB || 0) * GB_PER_TB).toFixed(2); },
  /** USDT/次 → "X.XXXX" USDT/万次 (4 decimals). */
  pricePerWan(pricePer) { return (Number(pricePer || 0) * 10000).toFixed(4); },
  /**
   * Build a compact HTML string describing the customer's three-mode pricing.
   *   c: { unit_price_traffic (USDT/GB), unit_price_request (USDT/次),
   *        unit_price_domain (USDT/个), unit_price (legacy) }
   * Traffic price is the headline; request/domain are secondary muted lines.
   */
  priceTriple(c) {
    const pT = Number(c.unit_price_traffic ?? c.unit_price ?? 0);
    const pR = Number(c.unit_price_request ?? 0);
    const pD = Number(c.unit_price_domain  ?? 0);
    const tb  = (pT * GB_PER_TB).toFixed(2);
    const wan = (pR * 10000).toFixed(4);
    const dom = pD.toFixed(2);
    return `<div class="leading-tight" title="流量 ${tb} USDT/TB\n请求 ${wan} USDT/万次\n域名 ${dom} USDT/个">`
      + `<div class="num">${tb} <span class="text-[10px] text-slate-400">/TB</span></div>`
      + `<div class="text-[10px] text-slate-400 num">${wan}/万次 · ${dom}/个</div>`
      + `</div>`;
  },
  ymdNow() { return new Date().toISOString().slice(0, 10); },
  monthNow() { return new Date().toISOString().slice(0, 7); },
  esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },
};

const PROVIDER_LABEL = {
  source1: 'YCDN',
  source2: 'CCDN',
  eo:      'EO',
  esa:     'ESA',
  supernet: 'YY',
};

const SCENE_LABEL = {
  download: '下载',
  vod:      '点播',
  cn2:      'CN2',
};

/**
 * Format a customer's traffic-calibration knobs for the detail page.
 * Returns "未启用" when both knobs are 0; otherwise something like
 * "+5.00% · +0.5000 TB".
 */
function renderAdjustSummary(c) {
  const pct      = Number(c && c.traffic_adjust_pct      || 0);
  const deltaGb  = Number(c && c.traffic_adjust_delta_gb || 0);
  const anchor   = (c && c.traffic_adjust_anchor_month) || '';
  if (Math.abs(pct) < 1e-9 && Math.abs(deltaGb) < 1e-9) {
    return `<span class="text-slate-400">未启用</span>`;
  }
  const deltaTb = deltaGb / GB_PER_TB;
  const pctStr   = (pct      >= 0 ? '+' : '') + pct.toFixed(2) + '%';
  const deltaStr = (deltaTb  >= 0 ? '+' : '') + deltaTb.toFixed(4) + ' TB';
  const cls      = (pct + deltaGb) >= 0 ? 'text-emerald-700' : 'text-rose-700';
  const anchorStr = (Math.abs(deltaGb) > 1e-9)
    ? ` <span class="text-slate-400">@${anchor || '同步月'}</span>`
    : '';
  return `<span class="num ${cls}">${pctStr} · ${deltaStr}</span>${anchorStr}`;
}

// ============================================================
// State
// ============================================================
const state = {
  month: fmt.monthNow(),
  range: 'month', // 'month' | 'all'
  customers: [],
  providerSummaries: [],
  view: { type: 'overview' }, // {type:'overview'} | {type:'customer', id}
  detailTab: 'overview',
  detail: null,    // cached detail of currently-shown customer
  chart: null,
  // Cached "已提取毛利" summary (lifetime). The overview card uses this
  // to compute 可提取余额 = 累计毛利 − 已提取，while the raw historical
  // 累计毛利 is surfaced in the card footer.
  profitWithdrawn: { total_withdrawn: 0, count: 0, latest_at: null },
};

// Build the ?month=... query value used by every list endpoint.
// In 'all' mode we send `month=all`, which the backend treats as lifetime.
function periodQuery() {
  return state.range === 'all' ? 'all' : state.month;
}
// Display label for the current period (used in overview cards).
function periodLabel() {
  return state.range === 'all' ? '全区间' : state.month;
}

// ============================================================
// Boot / data loading
// ============================================================
async function loadCustomers() {
  state.customers = await API.get(`/api/customers?month=${periodQuery()}`);
  renderTopTabs();
}

async function loadProviderSummaries() {
  try {
    state.providerSummaries = await API.get(`/api/provider-summaries?month=${periodQuery()}`);
  } catch (e) {
    state.providerSummaries = [];
  }
}

async function loadProfitWithdrawn() {
  // Lifetime summary — we always subtract the *全部历史*已提取 amount from
  // 累计毛利 (which itself is also lifetime). Month-scoped views keep the
  // 本月毛利 untouched: withdrawals are not tied to a billing month.
  try {
    state.profitWithdrawn = await API.get(`/api/profit-withdrawals/summary?month=all`);
  } catch (e) {
    state.profitWithdrawn = { total_withdrawn: 0, count: 0, latest_at: null };
  }
}

async function reloadAndRender() {
  try {
    await Promise.all([loadCustomers(), loadProviderSummaries(), loadProfitWithdrawn()]);
    await renderPage();
  } catch (e) {
    UI.toast('加载失败：' + e.message, 'error');
  }
}

// ============================================================
// Top tab bar
// ============================================================
function renderTopTabs() {
  const el = document.getElementById('top-tabs');
  const tabs = [
    `<button class="top-tab ${state.view.type === 'overview' ? 'active' : ''}" onclick="goOverview()">
       <span class="mr-1">📊</span>总览
     </button>`,
    ...state.customers.map(c => {
      const active = state.view.type === 'customer' && state.view.id === c.id;
      const low = c.low_balance ? '<span class="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-rose-500"></span>' : '';
      // <div role=button> instead of <button>: Firefox never starts a drag on buttons.
      return `<div role="button" tabindex="0" draggable="true" data-cid="${c.id}"
                   class="top-tab ${active ? 'active' : ''}" title="拖拽可调整顺序"
                   onclick="goCustomer(${c.id})" onkeydown="if(event.key==='Enter')goCustomer(${c.id})">
        ${fmt.esc(c.name)}${low}
      </div>`;
    }),
  ];
  el.innerHTML = tabs.join('');
  bindTabDrag(el);
}

/**
 * Drag-and-drop reordering of the customer tabs. Listeners are delegated on
 * the container and bound once; the new order is applied locally right away
 * and persisted via PUT /api/customers/order (reloaded on failure).
 */
function bindTabDrag(el) {
  if (el.__dragBound) return;
  el.__dragBound = true;
  let dragId = null;
  const clearMarks = () => el.querySelectorAll('.drop-before, .drop-after')
    .forEach(t => t.classList.remove('drop-before', 'drop-after'));
  const targetOf = (e) => {
    const t = e.target.closest('[data-cid]');
    if (!t || Number(t.dataset.cid) === dragId) return null;
    const r = t.getBoundingClientRect();
    return { tab: t, after: e.clientX > r.left + r.width / 2 };
  };

  el.addEventListener('dragstart', (e) => {
    const t = e.target.closest('[data-cid]');
    if (!t) return;
    dragId = Number(t.dataset.cid);
    t.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(dragId));
  });
  el.addEventListener('dragover', (e) => {
    if (dragId == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearMarks();
    const hit = targetOf(e);
    if (hit) hit.tab.classList.add(hit.after ? 'drop-after' : 'drop-before');
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) clearMarks();
  });
  el.addEventListener('dragend', () => {
    dragId = null;
    clearMarks();
    el.querySelectorAll('.dragging').forEach(t => t.classList.remove('dragging'));
  });
  el.addEventListener('drop', async (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const hit = targetOf(e);
    const moving = dragId;
    clearMarks();
    if (!hit) return;
    const list = state.customers.slice();
    const from = list.findIndex(c => c.id === moving);
    if (from < 0) return;
    const [item] = list.splice(from, 1);
    let to = list.findIndex(c => c.id === Number(hit.tab.dataset.cid));
    if (hit.after) to += 1;
    list.splice(to, 0, item);
    if (list.every((c, i) => c.id === state.customers[i].id)) return;
    state.customers = list;
    renderTopTabs();
    if (state.view.type === 'overview') renderPage();
    try {
      await API.put('/api/customers/order', { ids: list.map(c => c.id) });
    } catch (err) {
      UI.toast('保存顺序失败：' + err.message, 'error');
      await loadCustomers();
    }
  });
}

function goOverview() {
  state.view = { type: 'overview' };
  renderTopTabs();
  renderPage();
}
function goCustomer(id) {
  state.view = { type: 'customer', id };
  state.detailTab = 'overview';
  renderTopTabs();
  renderPage();
}

// ============================================================
// Page renderer
// ============================================================
async function renderPage() {
  const el = document.getElementById('page');
  if (state.view.type === 'overview') return renderOverviewPage(el);
  return renderCustomerPage(el, state.view.id);
}

// ============================================================
// Overview page
// ============================================================
function renderOverviewPage(el) {
  const list = state.customers;
  const totalCustomers = list.length;
  const totalBalance     = list.reduce((s, c) => s + Number(c.balance || 0), 0);
  const totalRecharge    = list.reduce((s, c) => s + Number(c.total_recharge || 0), 0);
  const totalRevenueAll  = list.reduce((s, c) => s + Number(c.total_revenue ?? c.total_usage ?? 0), 0);
  const totalPlatformAll = list.reduce((s, c) => s + Number(c.total_platform_cost || 0), 0);
  const totalResourceAll = list.reduce((s, c) => s + Number(c.total_resource_cost || 0), 0);
  const totalProfitAll   = list.reduce((s, c) => s + Number(c.total_gross_profit  || 0), 0);
  const monthTraffic     = list.reduce((s, c) => s + Number(c.month_traffic_gb || 0), 0);
  const monthRevenue     = list.reduce((s, c) => s + Number(c.month_revenue ?? c.month_amount ?? 0), 0);
  const monthPlatform    = list.reduce((s, c) => s + Number(c.month_platform_cost || 0), 0);
  const monthResource    = list.reduce((s, c) => s + Number(c.month_resource_cost || 0), 0);
  const monthProfit      = list.reduce((s, c) => s + Number(c.month_gross_profit  || 0), 0);
  const lowBalance       = list.filter(c => c.low_balance).length;
  const profitClass      = monthProfit >= 0 ? 'text-emerald-600' : 'text-rose-600';
  // "累计毛利" card:
  //   - big number  = 可提取毛利 = 历史总毛利 − 已提取
  //   - stat-foot   = 历史总毛利（保持不变，让操作员随时对得上账）
  const totalWithdrawn   = Number((state.profitWithdrawn && state.profitWithdrawn.total_withdrawn) || 0);
  const availableProfit  = totalProfitAll - totalWithdrawn;
  const totalProfitClass = availableProfit >= 0 ? 'text-emerald-600' : 'text-rose-600';

  el.innerHTML = `
    <section class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
      <div class="stat-card">
        <div class="stat-label">客户数量</div>
        <div class="stat-value num">${totalCustomers}</div>
        <div class="stat-foot">${lowBalance > 0 ? `<span class="text-rose-600 font-medium">${lowBalance} 个低于阈值</span>` : '余额均充足'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">${periodLabel()} 流量</div>
        <div class="stat-value num">${fmt.traffic(monthTraffic)} <span class="text-base text-slate-400">TB</span></div>
        <div class="stat-foot">${state.range === 'all' ? '累计营收' : '本月营收'} $ ${fmt.money(monthRevenue)} USDT</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">${periodLabel()} 成本</div>
        <div class="stat-value num">$ ${fmt.money(monthPlatform + monthResource)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">平台 $${fmt.money(monthPlatform)} · 资源 $${fmt.money(monthResource)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">${periodLabel()} 毛利</div>
        <div class="stat-value num ${profitClass}">$ ${fmt.money(monthProfit)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">${monthRevenue > 0 ? `毛利率 ${(monthProfit / monthRevenue * 100).toFixed(1)}%` : (state.range === 'all' ? '暂未产生营收' : '本月未产生营收')}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">总余额</div>
        <div class="stat-value num">$ ${fmt.money(totalBalance)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">充值 $${fmt.money(totalRecharge)} − 营收 $${fmt.money(totalRevenueAll)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累计营收</div>
        <div class="stat-value num">$ ${fmt.money(totalRevenueAll)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">全部客户历史消费</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累计成本</div>
        <div class="stat-value num">$ ${fmt.money(totalPlatformAll + totalResourceAll)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">平台 $${fmt.money(totalPlatformAll)} · 资源 $${fmt.money(totalResourceAll)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">
          累计毛利
          <button type="button" class="ml-1 align-middle text-[10px] text-teal-700 hover:text-teal-900 underline decoration-dotted" onclick="openProfitWithdrawModal()" title="记录/查看毛利提取">💰 提取</button>
        </div>
        <div class="stat-value num ${totalProfitClass}">$ ${fmt.money(availableProfit)} <span class="text-base text-slate-400">USDT</span></div>
        <div class="stat-foot">历史总毛利 $ ${fmt.money(totalProfitAll)}${totalWithdrawn > 0 ? ` · 已提取 <span class="text-teal-700">$ ${fmt.money(totalWithdrawn)}</span>` : ''}</div>
      </div>
    </section>

    ${renderProviderSummarySection()}

    <section class="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
      <div class="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
        <h2 class="text-base font-semibold">客户列表</h2>
        <div class="text-xs text-slate-500">共 ${totalCustomers} 个客户 · 财务口径以${state.range === 'all' ? '全区间' : '当前月'}为准</div>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-slate-50 text-slate-600 text-xs uppercase tracking-wider">
            <tr>
              <th class="text-left px-6 py-3">客户</th>
              <th class="text-left px-4 py-3">融合平台</th>
              <th class="text-right px-4 py-3">客户单价</th>
              <th class="text-right px-4 py-3">${state.range === 'all' ? '累计' : '本月'}流量（TB）</th>
              <th class="text-right px-4 py-3">${state.range === 'all' ? '累计' : '本月'}营收（USDT）</th>
              <th class="text-right px-4 py-3">平台成本</th>
              <th class="text-right px-4 py-3">资源成本</th>
              <th class="text-right px-4 py-3">${state.range === 'all' ? '累计' : '本月'}毛利</th>
              <th class="text-right px-4 py-3">余额</th>
              <th class="text-center px-4 py-3">告警阈值</th>
              <th class="text-right px-4 py-3">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${list.length ? list.map(c => overviewRow(c)).join('') : `
              <tr><td colspan="11" class="text-center text-slate-400 py-12">
                暂无客户，点击右上角「+ 新建客户」开始。
              </td></tr>`}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function statusBadgeHtml(status) {
  if (status === 'active')     return `<span class="badge badge-green">启用</span>`;
  if (status === 'terminated') return `<span class="badge badge-red">已清退</span>`;
  return `<span class="badge badge-slate">停用</span>`;
}
function statusLabel(status) {
  if (status === 'active')     return '启用';
  if (status === 'terminated') return '已清退';
  return '停用';
}

function overviewRow(c) {
  const isTerminated = c.status === 'terminated';
  const lowBadge   = c.low_balance ? `<span class="badge badge-red ml-2">余额不足</span>` : '';
  const statusBadge = statusBadgeHtml(c.status);
  const providerBadge = `<span class="badge badge-slate">${fmt.esc(PROVIDER_LABEL[c.provider] || c.provider || '—')}</span>`;
  const sceneBadge = `<span class="badge badge-slate">${fmt.esc(SCENE_LABEL[c.scene] || c.scene || '下载')}</span>`;
  const monthRevenue = Number(c.month_revenue ?? c.month_amount ?? 0);
  const monthProfit  = Number(c.month_gross_profit || 0);
  const profitClass  = monthProfit >= 0 ? 'text-emerald-700' : 'text-rose-600';
  return `
    <tr>
      <td class="px-6 py-4">
        <div class="flex items-center gap-2">
          <button class="font-medium text-slate-800 hover:text-indigo-600 text-left" onclick="goCustomer(${c.id})">${fmt.esc(c.name)}</button>
          ${statusBadge}${lowBadge}
        </div>
        <div class="text-xs text-slate-500 mt-0.5">${fmt.esc(c.contact || '—')}</div>
      </td>
      <td class="px-4 py-4">${providerBadge} ${sceneBadge}</td>
      <td class="px-4 py-4 text-right num">${fmt.priceTriple(c)}</td>
      <td class="px-4 py-4 text-right num">${fmt.traffic(c.month_traffic_gb)}</td>
      <td class="px-4 py-4 text-right num"${Number(c.month_min_commit_fee || 0) > 0 ? ` title="含保底计费 $ ${fmt.money(c.month_min_commit_fee)}（${c.month_min_commit_mode==='final'?'最终结算':'预结算'}）"` : ''}>$ ${fmt.money(monthRevenue)}</td>
      <td class="px-4 py-4 text-right num text-slate-500">$ ${fmt.money(c.month_platform_cost)}</td>
      <td class="px-4 py-4 text-right num text-slate-500">$ ${fmt.money(c.month_resource_cost)}</td>
      <td class="px-4 py-4 text-right num font-semibold ${profitClass}">$ ${fmt.money(monthProfit)}</td>
      <td class="px-4 py-4 text-right num font-semibold ${c.low_balance ? 'text-rose-600' : 'text-slate-900'}">$ ${fmt.money(c.balance)}</td>
      <td class="px-4 py-4 text-center text-xs text-slate-500">$ ${fmt.money(c.alert_threshold)}</td>
      <td class="px-4 py-4 text-right whitespace-nowrap">
        ${isTerminated ? '' : `<button class="btn-link text-emerald-700 hover:bg-emerald-50" onclick="openRechargeModal(${c.id})">+ 充值</button>`}
        <button class="btn-link" onclick="goCustomer(${c.id})">打开</button>
        <button class="btn-link" onclick="openCustomerModal(${c.id})">编辑</button>
        <button class="btn-link btn-danger" onclick="deleteCustomer(${c.id}, '${fmt.esc(c.name)}')">删除</button>
      </td>
    </tr>
  `;
}

// ----- by-data-source summary (overview page) -----
function renderProviderSummarySection() {
  const list = state.providerSummaries || [];
  if (!list.length) return '';

  const cards = list.map(p => {
    const label = PROVIDER_LABEL[p.provider] || p.provider;
    const sceneLabel = SCENE_LABEL[p.scene] || p.scene;
    const monthRev    = Number(p.month_revenue || 0);
    const monthCost   = Number(p.month_platform_cost || 0) + Number(p.month_resource_cost || 0);
    const monthProfit = Number(p.month_gross_profit || 0);
    const totalRev    = Number(p.total_revenue || 0);
    const totalCost   = Number(p.total_platform_cost || 0) + Number(p.total_resource_cost || 0);
    const totalProfit = Number(p.total_gross_profit || 0);
    const monthMargin = p.month_margin != null ? (Number(p.month_margin) * 100).toFixed(1) + '%' : '—';
    const totalMargin = p.total_margin != null ? (Number(p.total_margin) * 100).toFixed(1) + '%' : '—';
    const monthClass  = monthProfit >= 0 ? 'text-emerald-600' : 'text-rose-600';
    const totalClass  = totalProfit >= 0 ? 'text-emerald-600' : 'text-rose-600';
    const platPct     = (Number(p.platform_cost_ratio || 0) * 100).toFixed(2);
    const tPrice      = (Number(p.traffic_unit_price || 0) * GB_PER_TB).toFixed(2);
    const rPrice      = (Number(p.request_unit_price || 0) * 10000).toFixed(2);
    const dPrice      = (Number(p.domain_unit_price || 0)).toFixed(2);

    return `
      <div class="border border-slate-200 rounded-xl bg-white p-4">
        <div class="flex items-center justify-between mb-3">
          <div>
            <div class="font-semibold text-slate-800">${fmt.esc(label)} · ${fmt.esc(sceneLabel)}</div>
            <div class="text-xs text-slate-400 mt-0.5">${fmt.esc(p.provider)} / ${fmt.esc(p.scene)} · ${p.customer_count} 个客户</div>
          </div>
          <div class="text-right text-xs text-slate-500 leading-snug">
            <div>平台 <span class="text-slate-700 font-medium">${platPct}%</span></div>
            <div>流量 <span class="text-slate-700 font-medium">$${tPrice}</span>/TB</div>
            <div>请求 <span class="text-slate-700 font-medium">$${rPrice}</span>/万次</div>
            <div>域名 <span class="text-slate-700 font-medium">$${dPrice}</span>/个</div>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3 text-xs">
          <div class="bg-slate-50 rounded-lg p-3">
            <div class="text-slate-500 mb-1">${state.range === 'all' ? '全区间' : `本月（${fmt.esc(state.month)}）`}</div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">流量</span><span class="num text-slate-800">${fmt.traffic(p.month_traffic_gb)} TB</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">营收</span><span class="num text-slate-800">$ ${fmt.money(monthRev)}</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">成本</span><span class="num text-slate-500">$ ${fmt.money(monthCost)}</span></div>
            <div class="flex items-baseline justify-between border-t border-slate-200 mt-1.5 pt-1.5">
              <span class="text-slate-500">毛利 <span class="text-slate-400">(${monthMargin})</span></span>
              <span class="num font-semibold ${monthClass}">$ ${fmt.money(monthProfit)}</span>
            </div>
          </div>

          <div class="bg-slate-50 rounded-lg p-3">
            <div class="text-slate-500 mb-1">累计</div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">流量</span><span class="num text-slate-800">${fmt.traffic(p.total_traffic_gb)} TB</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">营收</span><span class="num text-slate-800">$ ${fmt.money(totalRev)}</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">成本</span><span class="num text-slate-500">$ ${fmt.money(totalCost)}</span></div>
            <div class="flex items-baseline justify-between border-t border-slate-200 mt-1.5 pt-1.5">
              <span class="text-slate-500">毛利 <span class="text-slate-400">(${totalMargin})</span></span>
              <span class="num font-semibold ${totalClass}">$ ${fmt.money(totalProfit)}</span>
            </div>
          </div>
        </div>
      </div>`;
  }).join('');

  const cols = list.length >= 2 ? 'md:grid-cols-2' : '';

  return `
    <section class="mb-6">
      <div class="flex items-center justify-between mb-3">
        <h2 class="text-base font-semibold text-slate-800">按融合平台汇总</h2>
        <button class="btn-link text-xs text-violet-700 hover:bg-violet-50" onclick="openProviderCostModal()">⚙️ 调整成本配置</button>
      </div>
      <div class="grid grid-cols-1 ${cols} gap-4">${cards}</div>
    </section>`;
}

// ============================================================
// Customer page (full page, with sub-tabs)
// ============================================================
async function renderCustomerPage(el, id) {
  el.innerHTML = `<div class="text-center text-slate-400 py-20">加载中…</div>`;
  let c, recharges, usage, alerts;
  try {
    [c, recharges, usage, alerts] = await Promise.all([
      API.get(`/api/customers/${id}`),
      API.get(`/api/customers/${id}/recharges`),
      API.get(`/api/customers/${id}/usage?month=${periodQuery()}`),
      API.get(`/api/alerts/logs?customer_id=${id}`),
    ]);
  } catch (e) {
    el.innerHTML = `<div class="text-center text-rose-600 py-20">加载失败：${fmt.esc(e.message)}</div>`;
    return;
  }
  state.detail = { c, recharges, usage, alerts };

  const lastSync = c.last_sync_at
    ? `<span class="text-emerald-600">${fmt.esc(c.last_sync_at)}</span>`
    : `<span class="text-slate-400">从未同步</span>`;
  const apiKeyShown = c.has_api_key
    ? `<span class="font-mono text-slate-600">${fmt.esc(c.api_key_masked)}</span>${c.has_api_key2 ? ' <span class="badge badge-slate ml-1" title="已配置双 API Key（CCDN 备用）">🔑×2</span>' : ''}`
    : `<span class="text-rose-600">未配置</span>`;

  const isTerminated = c.status === 'terminated';
  const lowBal = !isTerminated && c.balance < c.alert_threshold;
  const terminatedBanner = isTerminated ? `
      <div class="mt-4 px-4 py-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-800 flex flex-wrap gap-x-6 gap-y-1">
        <span class="font-semibold">该客户已清退</span>
        <span>清退时间：${fmt.esc(c.terminated_at || '—')}</span>
        <span>清退时余额：$ ${fmt.money(c.terminate_balance)} USDT</span>
        <span>已退款：<strong class="num">$ ${fmt.money(c.terminate_refund)}</strong> USDT</span>
        ${Number(c.terminate_balance) < 0 ? `<span>欠款未结：$ ${fmt.money(-Number(c.terminate_balance))} USDT</span>` : ''}
        ${c.terminate_remark ? `<span class="basis-full text-rose-700">备注：${fmt.esc(c.terminate_remark)}</span>` : ''}
      </div>` : '';

  el.innerHTML = `
    <!-- Header card -->
    <section class="bg-white border border-slate-200 rounded-xl p-5 mb-6">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-xl font-bold tracking-tight">${fmt.esc(c.name)}</h2>
            ${statusBadgeHtml(c.status)}
            <span class="badge badge-slate">${fmt.esc(PROVIDER_LABEL[c.provider] || c.provider || '—')}</span>
            <span class="badge badge-slate">${fmt.esc(SCENE_LABEL[c.scene] || c.scene || '下载')}</span>
            ${lowBal ? `<span class="badge badge-red">余额不足</span>` : ''}
          </div>
          <div class="text-xs text-slate-500 mt-1">
            ${fmt.esc(c.contact || '—')} · API Key：${apiKeyShown} · 最近同步：${lastSync}
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          ${isTerminated ? '' : `
          <button class="px-3 py-1.5 text-xs rounded-lg bg-emerald-600 text-white hover:bg-emerald-700" onclick="openRechargeModal(${c.id})">
            ＋ 充值
          </button>
          <button class="px-3 py-1.5 text-xs rounded-lg bg-sky-600 text-white hover:bg-sky-700" onclick="syncCustomer(${c.id})" title="从起始日期（默认 2026-03-01）至今全量重拉流量，清空区间旧记录并按当前最新配置重写全部账单">
            🔄 立即同步
          </button>
          <button class="px-3 py-1.5 text-xs rounded-lg bg-violet-100 text-violet-800 hover:bg-violet-200" onclick="recomputeCustomer(${c.id})" title="按当前单价重算所有历史账单与余额">
            🧮 重算账单
          </button>`}
          <button class="px-3 py-1.5 text-xs rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200" onclick="openCustomerModal(${c.id})">
            ⚙️ 设置
          </button>
          ${isTerminated ? '' : `
          <button class="px-3 py-1.5 text-xs rounded-lg bg-amber-100 text-amber-800 hover:bg-amber-200" onclick="checkAlertOne(${c.id}, false)">
            ⚡️ 检查告警
          </button>
          <button class="px-3 py-1.5 text-xs rounded-lg bg-rose-100 text-rose-700 hover:bg-rose-200" onclick="openTerminateModal(${c.id})" title="结清并退回剩余余额，标记客户为已清退">
            🚪 客户清退
          </button>`}
        </div>
      </div>
      ${terminatedBanner}

      <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-5">
        <div class="stat-card"><div class="stat-label">余额</div>
          <div class="stat-value num ${lowBal ? 'text-rose-600' : ''}">$ ${fmt.money(c.balance)} <span class="text-base text-slate-400">USDT</span></div>
          <div class="stat-foot">阈值 $ ${fmt.money(c.alert_threshold)} USDT</div></div>
        <div class="stat-card"><div class="stat-label">累计充值</div>
          <div class="stat-value num">$ ${fmt.money(c.total_recharge)} <span class="text-base text-slate-400">USDT</span></div></div>
        <div class="stat-card"><div class="stat-label">累计流量</div>
          <div class="stat-value num">${fmt.traffic(c.total_traffic_gb)} <span class="text-base text-slate-400">TB</span></div></div>
        <div class="stat-card"><div class="stat-label">客户单价</div>
          <div class="stat-value num text-2xl">$ ${fmt.pricePerTB(c.unit_price_traffic ?? c.unit_price)}</div>
          <div class="stat-foot">USDT / TB · 请求 ${fmt.pricePerWan(c.unit_price_request)} /万次 · 域名 ${fmt.money(c.unit_price_domain)} /个</div></div>
        <div class="stat-card"><div class="stat-label">累计营收</div>
          <div class="stat-value num">$ ${fmt.money(c.total_revenue ?? c.total_usage)} <span class="text-base text-slate-400">USDT</span></div>
          <div class="stat-foot">三项合计：流量 + 请求 + 域名${Number(c.total_plan_revenue || 0) > 0 ? ` · 含套餐月费 ${fmt.money(c.total_plan_revenue)}` : ''}</div></div>
        <div class="stat-card"><div class="stat-label">累计平台成本</div>
          <div class="stat-value num">$ ${fmt.money(c.total_platform_cost)} <span class="text-base text-slate-400">USDT</span></div>
          <div class="stat-foot">占营收 ${(Number(c.platform_cost_ratio || 0) * 100).toFixed(2)}%</div></div>
        <div class="stat-card"><div class="stat-label">累计资源成本</div>
          <div class="stat-value num">$ ${fmt.money(c.total_resource_cost)} <span class="text-base text-slate-400">USDT</span></div>
          <div class="stat-foot">流量 ${fmt.money(c.total_traffic_fee)} · 请求 ${fmt.money(c.total_request_fee)} · 域名 ${fmt.money(c.total_domain_fee)}${Number(c.total_plan_cost || 0) > 0 ? ` · 套餐分摊 ${fmt.money(c.total_plan_cost)}` : ''}${Number(c.total_traffic_floor_fee || 0) > 0 ? ` <span class="text-amber-600">（含量保底补差 ${fmt.money(c.total_traffic_floor_fee)}）</span>` : ''}</div></div>
        <div class="stat-card"><div class="stat-label">累计毛利</div>
          <div class="stat-value num ${Number(c.total_gross_profit) >= 0 ? 'text-emerald-600' : 'text-rose-600'}">$ ${fmt.money(c.total_gross_profit)} <span class="text-base text-slate-400">USDT</span></div>
          <div class="stat-foot">${Number(c.total_revenue ?? 0) > 0 ? `毛利率 ${(Number(c.total_gross_profit) / Number(c.total_revenue) * 100).toFixed(1)}%` : '—'}</div></div>
      </div>
    </section>

    <!-- Sub tabs -->
    <div class="tabs">
      ${[
        ['overview',  '概览'],
        ['usage',     '用量'],
        ['recharges', '充值'],
        ['alerts',    '告警'],
      ].map(([t, label]) =>
        `<div class="tab ${state.detailTab===t?'active':''}" onclick="switchDetailTab('${t}')">${label}</div>`).join('')}
    </div>
    <div id="tab-content"></div>
  `;
  renderDetailTab();
}

function switchDetailTab(t) {
  state.detailTab = t;
  document.querySelectorAll('#page .tab').forEach(el => {
    el.classList.toggle('active', el.dataset.tab === t || el.getAttribute('onclick') === `switchDetailTab('${t}')`);
  });
  renderDetailTab();
}

function renderDetailTab() {
  const el = document.getElementById('tab-content');
  if (!el) return;
  const t = state.detailTab;
  // Whenever we leave the overview sub-tab, kill the chart so the next
  // render recreates it on a fresh canvas (prevents Chart.js leaks /
  // ghost auto-resize loops).
  if (t !== 'overview' && state.chart) {
    try { state.chart.destroy(); } catch (_) {}
    state.chart = null;
  }
  if (t === 'overview')   return renderDetailOverview(el);
  if (t === 'usage')      return renderUsage(el);
  if (t === 'recharges')  return renderRecharges(el);
  if (t === 'alerts')     return renderAlerts(el);
}

// ----- detail: overview (chart + monthly bills) -----
function renderDetailOverview(el) {
  const { c } = state.detail;
  el.innerHTML = `
    <div class="grid grid-cols-1 md:grid-cols-3 gap-6">
      <div class="md:col-span-2 bg-white border border-slate-200 rounded-xl p-4">
        <div class="section-title">月度流量与金额趋势</div>
        <div class="chart-box"><canvas id="chart-monthly"></canvas></div>
      </div>
      <div class="bg-white border border-slate-200 rounded-xl p-4">
        <div class="section-title">客户信息</div>
        <dl class="text-sm space-y-2">
          <div class="flex justify-between"><dt class="text-slate-500">融合平台</dt><dd>${fmt.esc(PROVIDER_LABEL[c.provider] || c.provider)}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">业务场景</dt><dd>${fmt.esc(SCENE_LABEL[c.scene] || c.scene || '下载')}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">API 用户名</dt><dd class="font-mono text-xs">${fmt.esc(c.api_user || '（无）')}${c.api_user2 ? ` <span class="text-slate-400">/ 备用：${fmt.esc(c.api_user2)}</span>` : ''}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">API 基础地址</dt><dd class="font-mono text-xs text-right break-all">${fmt.esc(c.api_base_url || '（默认）')}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">状态</dt><dd>${statusLabel(c.status)}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">客户单价</dt><dd class="num text-right text-xs">
            $${fmt.pricePerTB(c.unit_price_traffic ?? c.unit_price)} /TB ·
            $${fmt.pricePerWan(c.unit_price_request)} /万次 ·
            $${fmt.money(c.unit_price_domain)} /个</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">告警阈值</dt><dd class="num">$ ${fmt.money(c.alert_threshold)} USDT</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">流量校准</dt><dd class="text-right text-xs">${renderAdjustSummary(c)}</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">保底流量</dt><dd class="num text-right">${
            Number(c.min_commit_gb || 0) > 0
              ? `${fmt.traffic(c.min_commit_gb)} TB <span class="text-[10px] text-slate-400">/月 · ${c.min_commit_start_month ? `自 ${fmt.esc(c.min_commit_start_month)} 起` : '不限起始月'}</span>`
              : '<span class="text-slate-400">未启用</span>'
          }</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">套餐月费</dt><dd class="num text-right">${
            Number(c.plan_monthly_fee || 0) > 0
              ? `$ ${fmt.money(c.plan_monthly_fee)} <span class="text-[10px] text-slate-400">/月 · 自 ${fmt.esc(c.plan_fee_start_month || '—')} 起</span>`
              : '<span class="text-slate-400">未启用</span>'
          }</dd></div>
          <div class="flex justify-between"><dt class="text-slate-500">TG chat_id</dt><dd class="font-mono text-xs">${fmt.esc(c.tg_chat_id || '（使用全局）')}</dd></div>
          <div class="pt-2 border-t border-slate-100"><dt class="text-slate-500 mb-1">备注</dt><dd class="text-slate-700 whitespace-pre-wrap">${fmt.esc(c.remark || '—')}</dd></div>
        </dl>
      </div>
    </div>

    <div class="mt-6 bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div class="px-4 py-3 border-b border-slate-100 section-title m-0">月度账单</div>
      <table class="w-full text-sm">
        <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
          <tr><th class="text-left px-4 py-2">月份</th>
              <th class="text-right px-4 py-2">天数</th>
              <th class="text-right px-4 py-2">流量（TB）</th>
              <th class="text-right px-4 py-2">域名数<small class="text-slate-400">（本月峰值）</small></th>
              <th class="text-right px-4 py-2">域名费</th>
              <th class="text-right px-4 py-2">保底计费</th>
              <th class="text-right px-4 py-2">套餐月费</th>
              <th class="text-right px-4 py-2">营收（USDT）</th>
              <th class="text-right px-4 py-2">平台成本</th>
              <th class="text-right px-4 py-2">资源成本</th>
              <th class="text-right px-4 py-2">毛利</th></tr>
        </thead>
        <tbody>
          ${(c.monthly || []).map(m => {
            const profit = Number(m.gross_profit ?? (Number(m.revenue ?? m.amount) - Number(m.platform_cost || 0) - Number(m.resource_cost || 0)));
            const mcFee = Number(m.min_commit_fee || 0);
            const mcCommit = Number(m.min_commit_gb || 0);
            const mcActual = Number(m.min_commit_actual_gb || 0);
            const mcShort = Number(m.min_commit_shortfall_gb || 0);
            const mcMode = m.min_commit_mode;
            const usedFloor = mcShort > 0; // actual < commit → billed at commit floor
            // The min-commit knob is edited in TB (default 3 TB); surface it
            // in TB here too for consistency with the rest of the UI.
            const mcCommitTB = mcCommit / GB_PER_TB;
            const mcActualTB = mcActual / GB_PER_TB;
            const mcCell = mcFee > 0
              ? `<div class="leading-tight" title="计费公式：max(保底 ${mcCommitTB.toFixed(4)}TB, 实际 ${mcActualTB.toFixed(4)}TB) × 单价 = ${mcFee.toFixed(2)} USDT（${mcMode==='final'?'最终结算':'预结算'}${usedFloor?'，按保底计费':'，按实际计费'}）">
                    <div class="num ${usedFloor?'text-amber-600':'text-slate-600'}">$ ${fmt.money(mcFee)}</div>
                    <div class="text-[10px] text-slate-400 num">${usedFloor?`保底 ${mcCommitTB.toFixed(2)} TB`:`实际 ${mcActualTB.toFixed(2)} TB`} · ${mcMode==='final'?'最终':'预结算'}</div>
                  </div>`
              : (mcMode ? `<span class="text-slate-400 text-xs" title="已结算但费用为 0">—</span>` : `<span class="text-slate-300">—</span>`);
            return `
            <tr class="border-t border-slate-100">
              <td class="px-4 py-2 font-medium">${fmt.esc(m.month)}</td>
              <td class="px-4 py-2 text-right num">${m.days}</td>
              <td class="px-4 py-2 text-right num">${fmt.traffic(m.traffic_gb)}</td>
              <td class="px-4 py-2 text-right num" title="本月域名数峰值（MAX(domain_count)）">${Number(m.domain_count ?? 0).toFixed(0)}</td>
              <td class="px-4 py-2 text-right num text-slate-500" title="域名费 = 域名数峰值 × 域名单价">$ ${fmt.money(m.domain_revenue_fee ?? 0)}</td>
              <td class="px-4 py-2 text-right num text-slate-600">${mcCell}</td>
              <td class="px-4 py-2 text-right num text-slate-600" title="套餐月费收入">${Number(m.plan_revenue || 0) > 0 ? `$ ${fmt.money(m.plan_revenue)}` : '<span class="text-slate-300">—</span>'}</td>
              <td class="px-4 py-2 text-right num">$ ${fmt.money(m.revenue ?? m.amount)}</td>
              <td class="px-4 py-2 text-right num text-slate-500">$ ${fmt.money(m.platform_cost)}</td>
              <td class="px-4 py-2 text-right num text-slate-500"${Number(m.plan_cost || 0) > 0 ? ` title="含平台套餐月费分摊 $ ${fmt.money(m.plan_cost)}"` : ''}>$ ${fmt.money(m.resource_cost)}</td>
              <td class="px-4 py-2 text-right num font-semibold ${profit >= 0 ? 'text-emerald-700' : 'text-rose-600'}">$ ${fmt.money(profit)}</td>
            </tr>`;
          }).join('') || `<tr><td colspan="11" class="text-center text-slate-400 py-6">暂无用量记录</td></tr>`}
        </tbody>
      </table>
    </div>
  `;

  const monthly = c.monthly || [];
  if (state.chart) {
    try { state.chart.destroy(); } catch (_) {}
    state.chart = null;
  }
  const ctx = document.getElementById('chart-monthly').getContext('2d');
  state.chart = new Chart(ctx, {
    data: {
      labels: monthly.map(m => m.month),
      datasets: [
        { type: 'bar',  label: '流量（TB）', data: monthly.map(m => Number(m.traffic_gb || 0) / GB_PER_TB), backgroundColor: 'rgba(99,102,241,.6)', yAxisID: 'y' },
        { type: 'line', label: '营收（USDT）',   data: monthly.map(m => Number(m.revenue ?? m.amount ?? 0)), borderColor: '#10b981', backgroundColor: '#10b98122', yAxisID: 'y1', tension: .3 },
        { type: 'line', label: '成本（USDT）',   data: monthly.map(m => Number(m.platform_cost || 0) + Number(m.resource_cost || 0)), borderColor: '#f97316', backgroundColor: '#f9731622', borderDash: [5,4], yAxisID: 'y1', tension: .3 },
        { type: 'line', label: '毛利（USDT）',   data: monthly.map(m => Number(m.gross_profit ?? (Number(m.revenue ?? m.amount ?? 0) - Number(m.platform_cost || 0) - Number(m.resource_cost || 0)))), borderColor: '#8b5cf6', backgroundColor: '#8b5cf622', yAxisID: 'y1', tension: .3 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        y:  { type: 'linear', position: 'left',  title: { display: true, text: 'TB' } },
        y1: { type: 'linear', position: 'right', title: { display: true, text: 'USDT' }, grid: { drawOnChartArea: false } },
      },
    },
  });
}

// ----- usage tab -----
function renderUsage(el) {
  const { usage } = state.detail;
  el.innerHTML = `
    <form id="form-usage" class="bg-slate-50 border border-slate-200 rounded-lg p-3 mb-4 flex flex-wrap items-end gap-3">
      <div><label class="block text-xs text-slate-500 mb-1">日期 *</label>
        <input name="usage_date" type="date" required value="${fmt.ymdNow()}" class="px-3 py-2 border border-slate-300 rounded-lg text-sm" /></div>
      <div><label class="block text-xs text-slate-500 mb-1">流量（TB） *</label>
        <input name="traffic_tb" type="number" step="0.0001" min="0" required class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-32" /></div>
      <div><label class="block text-xs text-slate-500 mb-1">指定单价（USDT/TB）</label>
        <input name="unit_price_tb" type="number" step="0.01" min="0" placeholder="默认快照" class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-32" /></div>
      <div class="flex-1 min-w-[200px]"><label class="block text-xs text-slate-500 mb-1">备注</label>
        <input name="remark" class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-full" /></div>
      <button class="px-4 py-2 text-sm rounded-lg bg-indigo-600 text-white hover:bg-indigo-700">+ 新增 / 更新</button>
    </form>
    <div class="text-xs text-slate-500 mb-2">当前查看 <b>${state.range === 'all' ? '全区间' : fmt.esc(state.month)}</b> 的用量记录，可在顶部切换月份。</div>
    <table class="w-full text-sm border border-slate-200 rounded-lg overflow-hidden">
      <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
        <tr><th class="text-left px-4 py-2">日期</th>
            <th class="text-right px-4 py-2">流量（TB）</th>
            <th class="text-right px-4 py-2">单价（USDT/TB）</th>
            <th class="text-right px-4 py-2">金额（USDT）</th>
            <th class="text-left px-4 py-2">备注</th>
            <th class="text-right px-4 py-2">操作</th></tr>
      </thead>
      <tbody>
        ${usage.map(r => `
          <tr class="border-t border-slate-100">
            <td class="px-4 py-2 font-medium">${fmt.esc(r.usage_date)}</td>
            <td class="px-4 py-2 text-right num">${fmt.traffic(r.traffic_gb)}</td>
            <td class="px-4 py-2 text-right num text-slate-500">${fmt.pricePerTB(r.unit_price)}</td>
            <td class="px-4 py-2 text-right num">$ ${fmt.money(r.amount)}</td>
            <td class="px-4 py-2 text-slate-600 text-xs">${fmt.esc(r.remark || '—')}</td>
            <td class="px-4 py-2 text-right"><button class="btn-link btn-danger" onclick="delUsage(${r.id})">删除</button></td>
          </tr>`).join('') || `<tr><td colspan="6" class="text-center text-slate-400 py-6">${state.range === 'all' ? '全区间' : fmt.esc(state.month)} 暂无用量记录，可点击「立即同步」获取。</td></tr>`}
      </tbody>
    </table>
  `;
  document.getElementById('form-usage').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    // UI inputs are in TB / USDT-per-TB; convert back to the GB-based
    // values the backend understands.
    const tbVal = parseFloat(f.traffic_tb.value);
    const payload = {
      usage_date: f.usage_date.value,
      traffic_gb: Number.isFinite(tbVal) ? tbVal * GB_PER_TB : 0,
      remark: f.remark.value || null,
    };
    if (f.unit_price_tb.value) {
      const tbPrice = parseFloat(f.unit_price_tb.value);
      if (Number.isFinite(tbPrice)) payload.unit_price = tbPrice / GB_PER_TB;
    }
    try {
      await API.post(`/api/customers/${state.view.id}/usage`, payload);
      UI.toast('用量已保存');
      await reloadCurrent();
    } catch (err) { UI.toast(err.message, 'error'); }
  });
}

// ----- recharges tab -----
function renderRecharges(el) {
  const { c, recharges } = state.detail;
  const isTerminated = c && c.status === 'terminated';
  el.innerHTML = `
    ${isTerminated
      ? `<div class="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg px-3 py-2 mb-4 text-sm">客户已清退，不能再充值，记录不可删除。</div>`
      : `<form id="form-recharge" class="bg-slate-50 border border-slate-200 rounded-lg p-3 mb-4 flex flex-wrap items-end gap-3">
      <div><label class="block text-xs text-slate-500 mb-1">金额（USDT） *</label>
        <input name="amount" type="number" step="0.01" min="0.01" required class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-32" /></div>
      <div><label class="block text-xs text-slate-500 mb-1">充值方式</label>
        <input name="method" placeholder="转账 / USDT / 其他" class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-44" /></div>
      <div class="flex-1 min-w-[200px]"><label class="block text-xs text-slate-500 mb-1">备注</label>
        <input name="remark" class="px-3 py-2 border border-slate-300 rounded-lg text-sm w-full" /></div>
      <button class="px-4 py-2 text-sm rounded-lg bg-emerald-600 text-white hover:bg-emerald-700">+ 新增充值</button>
    </form>`}
    <table class="w-full text-sm border border-slate-200 rounded-lg overflow-hidden">
      <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
        <tr><th class="text-left px-4 py-2">时间</th>
            <th class="text-right px-4 py-2">金额（USDT）</th>
            <th class="text-left px-4 py-2">方式</th>
            <th class="text-left px-4 py-2">备注</th>
            <th class="text-right px-4 py-2">操作</th></tr>
      </thead>
      <tbody>
        ${recharges.map(r => {
          const isRefund = r.method === 'refund';
          return `
          <tr class="border-t border-slate-100 ${isRefund ? 'bg-rose-50/40' : ''}">
            <td class="px-4 py-2 text-slate-600">${fmt.esc(r.created_at)}</td>
            <td class="px-4 py-2 text-right font-semibold num ${Number(r.amount) < 0 ? 'text-rose-600' : 'text-emerald-700'}">${Number(r.amount) < 0 ? '−' : ''}$ ${fmt.money(Math.abs(Number(r.amount)))}</td>
            <td class="px-4 py-2">${isRefund ? '<span class="badge badge-red">清退退款</span>' : fmt.esc(r.method || '—')}</td>
            <td class="px-4 py-2 text-slate-600">${fmt.esc(r.remark || '—')}</td>
            <td class="px-4 py-2 text-right">${isTerminated ? '<span class="text-slate-300">—</span>' : `<button class="btn-link btn-danger" onclick="delRecharge(${r.id})">删除</button>`}</td>
          </tr>`;
        }).join('') || `<tr><td colspan="5" class="text-center text-slate-400 py-6">暂无充值记录</td></tr>`}
      </tbody>
    </table>
  `;
  const formRecharge = document.getElementById('form-recharge');
  if (!formRecharge) return;
  formRecharge.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await API.post(`/api/customers/${state.view.id}/recharges`, {
        amount: parseFloat(f.amount.value),
        method: f.method.value || null,
        remark: f.remark.value || null,
      });
      UI.toast('充值记录已添加');
      await reloadCurrent();
    } catch (err) { UI.toast(err.message, 'error'); }
  });
}

// ----- alerts tab -----
function renderAlerts(el) {
  const { alerts } = state.detail;
  el.innerHTML = `
    <div class="flex items-center gap-2 mb-3">
      <button class="px-3 py-1.5 text-xs rounded-lg bg-amber-100 text-amber-800 hover:bg-amber-200" onclick="checkAlertOne(${state.view.id}, false)">检查告警</button>
      <button class="px-3 py-1.5 text-xs rounded-lg bg-rose-100 text-rose-800 hover:bg-rose-200" onclick="checkAlertOne(${state.view.id}, true)">强制发送（跳过冷却）</button>
      <button class="px-3 py-1.5 text-xs rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200" onclick="testTGForCustomer()">发送 TG 测试消息</button>
    </div>
    <table class="w-full text-sm border border-slate-200 rounded-lg overflow-hidden">
      <thead class="bg-slate-50 text-xs text-slate-500 uppercase">
        <tr><th class="text-left px-4 py-2">时间</th>
            <th class="text-left px-4 py-2">类型</th>
            <th class="text-right px-4 py-2">余额</th>
            <th class="text-right px-4 py-2">阈值</th>
            <th class="text-left px-4 py-2">内容</th></tr>
      </thead>
      <tbody>
        ${alerts.map(a => {
          const typeLabel = a.type === 'low_balance' ? '余额不足' : a.type;
          return `
          <tr class="border-t border-slate-100">
            <td class="px-4 py-2 text-slate-600">${fmt.esc(a.sent_at)}</td>
            <td class="px-4 py-2"><span class="badge badge-amber">${fmt.esc(typeLabel)}</span></td>
            <td class="px-4 py-2 text-right num">$ ${fmt.money(a.balance)}</td>
            <td class="px-4 py-2 text-right num">$ ${fmt.money(a.threshold)}</td>
            <td class="px-4 py-2 text-xs text-slate-500"><pre class="whitespace-pre-wrap font-sans">${fmt.esc(a.message || '')}</pre></td>
          </tr>`;}).join('') || `<tr><td colspan="5" class="text-center text-slate-400 py-6">暂无告警记录</td></tr>`}
      </tbody>
    </table>
  `;
}

// ============================================================
// Customer create/edit modal
// ============================================================
function openCustomerModal(id) {
  const form = document.getElementById('form-customer');
  form.reset();
  form.id.value = '';
  document.getElementById('customer-modal-title').textContent = id ? '编辑客户' : '新建客户';
  document.getElementById('api-key-hint').textContent = '';
  const _k2Hint = document.getElementById('api-key2-hint');
  if (_k2Hint) _k2Hint.textContent = '';
  syncProviderFieldsVisibility();

  if (id) {
    API.get(`/api/customers/${id}`).then(c => {
      form.id.value           = c.id;
      form.name.value         = c.name || '';
      form.contact.value      = c.contact || '';
      form.status.value       = c.status || 'active';
      form.provider.value     = c.provider || 'source1';
      if (form.scene) form.scene.value = c.scene || 'download';
      form.api_user.value     = c.api_user || '';
      if (form.api_user2) form.api_user2.value = c.api_user2 || '';
      form.api_base_url.value = c.api_base_url || '';
      // zone_ids comes back as an array (or null) from the API.
      if (form.zone_ids) {
        form.zone_ids.value = Array.isArray(c.zone_ids) ? c.zone_ids.join(', ') : '';
      }
      // EO single resource tag.
      if (form.tag_key)   form.tag_key.value   = c.tag_key   || '';
      if (form.tag_value) form.tag_value.value = c.tag_value || '';
      const _tagHint = document.getElementById('eo-tag-hint');
      if (_tagHint) _tagHint.textContent = '';
      // Backend stores USDT/GB (traffic), USDT/次 (request), USDT/个 (domain);
      // the form asks for USDT/TB, USDT/万次, USDT/个 respectively.
      const priceTrafficGb = Number(c.unit_price_traffic ?? c.unit_price ?? 0);
      const priceRequest   = Number(c.unit_price_request ?? 0);
      const priceDomain    = Number(c.unit_price_domain  ?? 0);
      if (form.unit_price_traffic_tb) {
        form.unit_price_traffic_tb.value  = Number((priceTrafficGb * GB_PER_TB).toFixed(2));
      }
      if (form.unit_price_request_wan) {
        form.unit_price_request_wan.value = Number((priceRequest * 10000).toFixed(4));
      }
      if (form.unit_price_domain_cnt) {
        form.unit_price_domain_cnt.value  = Number(priceDomain.toFixed(2));
      }
      form.alert_threshold.value = c.alert_threshold ?? 0;
      // Calibration: pct stored as-is; absolute delta stored in GB but
      // displayed in TB to match the rest of the UI's units.
      if (form.traffic_adjust_pct) {
        form.traffic_adjust_pct.value = Number(c.traffic_adjust_pct || 0);
      }
      if (form.traffic_adjust_delta_tb) {
        const deltaGb = Number(c.traffic_adjust_delta_gb || 0);
        form.traffic_adjust_delta_tb.value = deltaGb / GB_PER_TB;
      }
      if (form.traffic_adjust_anchor_month) {
        form.traffic_adjust_anchor_month.value = c.traffic_adjust_anchor_month || '';
      }
      if (form.min_commit_tb) {
        // Backend stores GB, form asks for TB.
        const storedGb = Number(c.min_commit_gb || 0);
        form.min_commit_tb.value = storedGb > 0
          ? Number((storedGb / GB_PER_TB).toFixed(4))
          : 0;
      }
      if (form.min_commit_start_month) {
        form.min_commit_start_month.value = c.min_commit_start_month || '';
      }
      if (form.plan_monthly_fee) {
        form.plan_monthly_fee.value = Number(c.plan_monthly_fee || 0);
      }
      if (form.plan_fee_start_month) {
        form.plan_fee_start_month.value = c.plan_fee_start_month || '';
      }
      form.tg_chat_id.value   = c.tg_chat_id || '';
      form.remark.value       = c.remark || '';
      document.getElementById('api-key-hint').textContent = c.has_api_key
        ? `当前密钥：${c.api_key_masked}`
        : '尚未设置 API 密钥。';
      const k2Hint = document.getElementById('api-key2-hint');
      if (k2Hint) {
        k2Hint.textContent = c.has_api_key2
          ? `当前备用密钥：${c.api_key2_masked}（留空保留；输入 "-" 清空）`
          : '未设置备用密钥。';
      }
      syncProviderFieldsVisibility();
    }).catch(e => UI.toast(e.message, 'error'));
  }
  UI.openModal('modal-customer');
}

/**
 * Show/hide provider-specific fields (currently: EO Zone IDs row).
 * Called whenever the provider <select> value changes or modal opens.
 */
function syncProviderFieldsVisibility() {
  const form = document.getElementById('form-customer');
  if (!form) return;
  const provider = form.provider && form.provider.value;
  const isEO   = provider === 'eo';
  const isEsa  = provider === 'esa';
  const isCcdn = provider === 'source2';
  // EO and ESA share the site-scope rows (zone_ids + single resource tag).
  const hasScope = isEO || isEsa;
  const rowZone = document.getElementById('row-zone-ids');
  if (rowZone) rowZone.classList.toggle('hidden', !hasScope);
  const rowTag  = document.getElementById('row-eo-tag');
  if (rowTag)  rowTag.classList.toggle('hidden', !hasScope);
  form.querySelectorAll('[data-provider-only]').forEach(el => {
    el.classList.toggle('hidden', el.getAttribute('data-provider-only') !== provider);
  });
  if (form.zone_ids) {
    form.zone_ids.placeholder = isEsa
      ? '1150376036xxxxx, example.com（留空 = 账号下全部站点）'
      : 'zone-2smdfso9dr58, zone-30hqppzribht 或 *';
  }
  // Secondary API key/user are CCDN-only capabilities. Hide the rows for
  // other providers so operators don't accidentally fill them (the backend
  // would store them, but sync wouldn't consume them).
  const rowKey2 = document.getElementById('row-api-key2');
  if (rowKey2) rowKey2.classList.toggle('hidden', !isCcdn);
  const rowUser2 = document.getElementById('row-api-user2');
  if (rowUser2) rowUser2.classList.toggle('hidden', !isCcdn);
}

// Toggle provider-specific fields whenever the operator switches providers.
document.querySelector('#form-customer [name=provider]')
  .addEventListener('change', syncProviderFieldsVisibility);

// "测试标签解析" button — only meaningful when editing an existing EO
// customer (we need the saved SecretId/SecretKey to call Tencent Cloud).
// Calls POST /api/customers/:id/eo/resolve-tag with the CURRENT tag_key /
// tag_value typed in the form (not necessarily the saved ones) so the
// operator can experiment before clicking save.
const _btnResolveTag = document.getElementById('btn-eo-resolve-tag');
if (_btnResolveTag) {
  _btnResolveTag.addEventListener('click', async () => {
    const form = document.getElementById('form-customer');
    const hint = document.getElementById('eo-tag-hint');
    if (!form) return;
    const id = form.id && form.id.value;
    if (!id) {
      if (hint) hint.textContent = '请先保存客户（需要使用已保存的云厂商 API 密钥）';
      return;
    }
    const provider = form.provider && form.provider.value;
    if (provider !== 'eo' && provider !== 'esa') return;
    const tk = (form.tag_key   && form.tag_key.value   || '').trim();
    const tv = (form.tag_value && form.tag_value.value || '').trim();
    if (!tk || !tv) {
      if (hint) hint.textContent = '请先填写标签 Key 与 Value';
      return;
    }
    if (hint) hint.textContent = '解析中…';
    _btnResolveTag.disabled = true;
    try {
      const r = await API.post(`/api/customers/${id}/${provider}/resolve-tag`, { tag_key: tk, tag_value: tv });
      const preview = (r.preview || []).join(', ');
      const trunc   = r.truncated ? '（仅显示前 50 个）' : '';
      if (hint) {
        hint.innerHTML = `命中 <b>${fmt.esc(r.zone_count)}</b> 个站点${trunc}` +
          (preview ? `<div class="mt-1 text-slate-400 font-mono text-[11px] break-all">${fmt.esc(preview)}</div>` : '');
      }
    } catch (e) {
      if (hint) hint.innerHTML = `<span class="text-rose-500">解析失败：${fmt.esc((e && e.message) || e)}</span>`;
    } finally {
      _btnResolveTag.disabled = false;
    }
  });
}

document.getElementById('form-customer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const editing = !!f.id.value;
  const apiKeyVal = f.api_key.value.trim();

  // Form: traffic in USDT/TB → backend USDT/GB
  //       request in USDT/万次 → backend USDT/次
  //       domain  in USDT/个   (same on both sides)
  const priceTrafficTB    = parseFloat((f.unit_price_traffic_tb  && f.unit_price_traffic_tb.value)  || '0');
  const priceRequestWan   = parseFloat((f.unit_price_request_wan && f.unit_price_request_wan.value) || '0');
  const priceDomainCnt    = parseFloat((f.unit_price_domain_cnt  && f.unit_price_domain_cnt.value)  || '0');
  const priceTrafficGb = Number.isFinite(priceTrafficTB)  ? priceTrafficTB  / GB_PER_TB : 0;
  const priceRequestPer = Number.isFinite(priceRequestWan) ? priceRequestWan / 10000     : 0;
  const priceDomainPer  = Number.isFinite(priceDomainCnt)  ? priceDomainCnt              : 0;
  // Calibration: pct passes through as-is; UI delta is TB but backend
  // stores GB to match the traffic_gb column.
  const adjPctVal   = parseFloat((f.traffic_adjust_pct && f.traffic_adjust_pct.value) || '0');
  const adjDeltaTb  = parseFloat((f.traffic_adjust_delta_tb && f.traffic_adjust_delta_tb.value) || '0');
  const adjAnchorMonth = (f.traffic_adjust_anchor_month && f.traffic_adjust_anchor_month.value || '').trim();
  const payload = {
    name: f.name.value.trim(),
    contact: f.contact.value.trim() || null,
    status: f.status.value,
    provider: f.provider.value,
    scene: (f.scene && f.scene.value) || 'download',
    api_user: f.api_user.value.trim() || null,
    // Secondary api_user pairs with api_key2. Send only when the CCDN row
    // is visible; otherwise we would risk overwriting to null on other
    // providers. Empty string → null (clear); non-empty → trimmed value.
    ...(f.provider.value === 'source2' && f.api_user2
      ? { api_user2: (f.api_user2.value || '').trim() || null }
      : {}),
    api_base_url: f.api_base_url.value.trim() || null,
    unit_price:         priceTrafficGb,   // legacy alias for back-compat
    unit_price_traffic: priceTrafficGb,
    unit_price_request: priceRequestPer,
    unit_price_domain:  priceDomainPer,
    alert_threshold: parseFloat(f.alert_threshold.value || '0'),
    tg_chat_id: f.tg_chat_id.value.trim() || null,
    remark: f.remark.value.trim() || null,
    traffic_adjust_pct:      Number.isFinite(adjPctVal)  ? adjPctVal  : 0,
    traffic_adjust_delta_gb: Number.isFinite(adjDeltaTb) ? adjDeltaTb * GB_PER_TB : 0,
    traffic_adjust_anchor_month: adjAnchorMonth || null,
    // Monthly min-commit (any scene). UI edits TB, backend stores GB.
    min_commit_gb: Math.max(0, (parseFloat((f.min_commit_tb && f.min_commit_tb.value) || '0') || 0) * GB_PER_TB),
    min_commit_start_month: (f.min_commit_start_month && f.min_commit_start_month.value) || null,
    // Monthly plan fee revenue (套餐月费收入), USDT / month.
    plan_monthly_fee: Math.max(0, parseFloat((f.plan_monthly_fee && f.plan_monthly_fee.value) || '0') || 0),
    plan_fee_start_month: (f.plan_fee_start_month && f.plan_fee_start_month.value) || null,
  };
  // EO / ESA use site scoping (zone_ids + tag); only send for those
  // providers so we don't accidentally overwrite the field on others.
  if (f.provider.value === 'eo' || f.provider.value === 'esa') {
    const raw = (f.zone_ids && f.zone_ids.value || '').trim();
    payload.zone_ids = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
    // Single resource tag (key=value). Empty => null (clear).
    const tk = (f.tag_key   && f.tag_key.value   || '').trim();
    const tv = (f.tag_value && f.tag_value.value || '').trim();
    payload.tag_key   = tk || null;
    payload.tag_value = tv || null;
  }
  // For update, only send api_key if user typed a new value
  if (!editing || apiKeyVal) payload.api_key = apiKeyVal || null;

  // Secondary API key (CCDN-only). Sent only when the user actually types
  // something. Sentinel: a single '-' means "clear the stored value" so
  // operators can drop the backup key without exposing the primary one.
  const apiKey2Field = f.api_key2;
  if (apiKey2Field && f.provider.value === 'source2') {
    const raw2 = (apiKey2Field.value || '').trim();
    if (raw2 === '-') payload.api_key2 = null;
    else if (raw2) payload.api_key2 = raw2;
    // else: leave untouched on update (undefined ⇒ keep existing);
    // for create the DB column defaults to NULL so nothing to do.
  }

  try {
    const r = editing
      ? await API.put(`/api/customers/${f.id.value}`, payload)
      : await API.post('/api/customers', payload);
    const filled = (r && r.min_commit_backfilled) || [];
    const base = editing ? '客户已更新' : '客户已创建';
    UI.toast(filled.length ? `${base}，已补结算保底月份：${filled.join('、')}` : base);
    UI.closeModal('modal-customer');
    await reloadAndRender();
  } catch (err) {
    UI.toast(err.message, 'error');
  }
});

async function deleteCustomer(id, name) {
  if (!confirm(`确定删除客户「${name}」吗？其充值与用量记录将一并删除，且不可恢复。`)) return;
  try {
    const r = await API.del(`/api/customers/${id}`);
    const extra = (r.deleted_usage_records || 0) + (r.deleted_recharges || 0);
    UI.toast(extra ? `客户已删除（含 ${extra} 条关联记录）` : '客户已删除');
    if (state.view.type === 'customer' && state.view.id === id) state.view = { type: 'overview' };
    await reloadAndRender();
  } catch (e) { UI.toast(e.message, 'error'); }
}

// ============================================================
// Sync / alert / per-customer actions
// ============================================================
/**
 * 「立即同步」= 全量重置同步。
 * 从系统配置的起始日期（默认 2026-03-01，服务端 FULL_SYNC_START_DATE）到今天
 * 重新拉取该客户全部流量：窗口内旧记录先清空再用上游最新数据重写，随后按客户
 * 当前最新配置（三档单价 / 流量校准）重刷全部历史行。
 */
async function syncCustomer(id) {
  const name = (state.detail?.c?.id === id && state.detail.c.name)
    || (state.customers || []).find(c => c.id === id)?.name
    || `客户 #${id}`;
  if (!confirm(
    `将对「${name}」执行全量同步：\n\n` +
    `· 重新拉取起始日期（默认 2026-03-01）至今的全部流量；\n` +
    `· 清空该区间原有记录后用最新数据重写；\n` +
    `· 按当前最新配置重刷该客户全部账单（单价 / 校准）。\n\n` +
    `区间较长，可能需要几十秒，确定继续？`
  )) return;
  UI.toast('全量同步已启动，正在拉取历史流量…', 'info');
  try {
    const r = await API.post(`/api/customers/${id}/sync`, { full: true });
    UI.toast(
      `已全量同步 ${r.days} 天（${fmt.esc(r.startDate)} ~ ${fmt.esc(r.endDate)}），` +
      `${(Number(r.traffic_gb || 0) / GB_PER_TB).toFixed(4)} TB；` +
      `重置 ${r.reset_deleted || 0} 条、按当前配置重刷 ${r.recomputed_rows || 0} 条`
    );
    await reloadCurrent();
    await loadCustomers();
    renderTopTabs();
  } catch (e) { UI.toast('同步失败：' + e.message, 'error'); }
}

async function recomputeCustomer(id) {
  if (!confirm('将重新加载该客户的全部设置（含套餐月费、保底流量与生效月份），按当前配置重算全部历史账单、保底结算与余额，确定继续？')) return;
  try {
    const r = await API.post(`/api/customers/${id}/recompute`, {});
    const mc = r.min_commit || {};
    const parts = [`已重算 ${r.rows} 条用量`];
    if (Number(mc.deleted || 0) > 0)   parts.push(`清理保底记录 ${mc.deleted} 条`);
    if (Number(mc.resettled || 0) > 0) parts.push(`保底重算 ${mc.resettled} 条`);
    if (Number(mc.backfilled || 0) > 0) parts.push(`补结算 ${mc.backfilled} 个月`);
    if (Number(mc.previewed || 0) > 0) parts.push(`当月保底预结算 ${mc.previewed} 条`);
    UI.toast(parts.join('，'));
    // Overwrite the cached customer row with the settings the server just
    // reloaded, then re-render so the form/config panels show current values.
    if (r.customer) {
      const i = state.customers.findIndex(x => x.id === id);
      if (i >= 0) state.customers[i] = { ...state.customers[i], ...r.customer };
      if (state.detail && state.detail.c && state.detail.c.id === id) {
        state.detail.c = { ...state.detail.c, ...r.customer };
      }
    }
    await reloadAndRender();
  } catch (e) { UI.toast('重算失败：' + e.message, 'error'); }
}

async function checkAlertOne(id, force) {
  try {
    const r = await API.post('/api/alerts/check', { customer_id: id, force: !!force });
    UI.toast(`已检查：${r.checked}，已告警：${r.alerted}`);
    await reloadCurrent();
  } catch (e) { UI.toast(e.message, 'error'); }
}

async function testTGForCustomer() {
  const c = state.detail.c;
  const chatId = c.tg_chat_id || '';
  try {
    await API.post('/api/alerts/test', {
      chat_id: chatId || undefined,
      text: `🔔 BCDN 测试：客户「${c.name}」 Bot 连通正常。`,
    });
    UI.toast('测试消息已发送。');
  } catch (e) { UI.toast(e.message, 'error'); }
}

async function delUsage(id) {
  if (!confirm('确定删除这条用量记录？')) return;
  try {
    await API.del(`/api/usage/${id}`);
    UI.toast('已删除');
    await reloadCurrent();
  } catch (e) { UI.toast(e.message, 'error'); }
}
async function delRecharge(id) {
  if (!confirm('确定删除这条充值记录？')) return;
  try {
    await API.del(`/api/recharges/${id}`);
    UI.toast('已删除');
    await reloadCurrent();
  } catch (e) { UI.toast(e.message, 'error'); }
}

// ----- Quick recharge (modal triggered from list / customer header) -----
function openRechargeModal(customerId) {
  const c = state.customers.find(x => x.id === customerId)
         || (state.detail && state.detail.c && state.detail.c.id === customerId ? state.detail.c : null);
  if (!c) { UI.toast('客户不存在', 'error'); return; }

  const f = document.getElementById('form-quick-recharge');
  f.reset();
  f.customer_id.value = c.id;
  document.getElementById('recharge-customer-name').textContent =
    `${c.name}（当前余额 $ ${fmt.money(c.balance)} USDT）`;
  UI.openModal('modal-recharge');
  setTimeout(() => f.amount.focus(), 50);
}

document.getElementById('form-quick-recharge').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const id = parseInt(f.customer_id.value, 10);
  const amount = parseFloat(f.amount.value);
  if (!id || !(amount > 0)) {
    UI.toast('请输入有效的充值金额', 'error');
    return;
  }
  try {
    await API.post(`/api/customers/${id}/recharges`, {
      amount,
      method: f.method.value.trim() || null,
      remark: f.remark.value.trim() || null,
    });
    UI.closeModal('modal-recharge');
    UI.toast(`充值成功：+ $ ${amount.toFixed(2)} USDT`);
    await reloadAndRender();
  } catch (err) {
    UI.toast('充值失败：' + err.message, 'error');
  }
});

// ----- Customer termination (客户清退) -----
async function openTerminateModal(customerId) {
  const f = document.getElementById('form-terminate');
  f.reset();
  f.customer_id.value = customerId;
  const summary = document.getElementById('terminate-summary');
  summary.innerHTML = `<div class="col-span-3 text-slate-400">加载余额中…</div>`;
  document.getElementById('terminate-customer-name').textContent = '';
  UI.openModal('modal-terminate');
  try {
    const p = await API.get(`/api/customers/${customerId}/terminate/preview`);
    document.getElementById('terminate-customer-name').textContent = p.name;
    const cell = (label, val, cls = '') =>
      `<div class="bg-slate-50 border border-slate-200 rounded-lg px-2 py-2">
         <div class="text-slate-500">${label}</div>
         <div class="num font-semibold ${cls}">$ ${fmt.money(val)}</div></div>`;
    summary.innerHTML =
      cell('累计充值', p.total_recharge) +
      cell('累计消费', p.total_revenue) +
      cell('应退余额', p.refund_amount, 'text-rose-600') +
      (p.arrears > 0
        ? `<div class="col-span-3 text-amber-700">客户当前欠款 $ ${fmt.money(p.arrears)}，清退不退款，欠款将记录在清退信息中。</div>`
        : `<div class="col-span-3 text-slate-400">以上为当前数据；若勾选「先同步」，将以同步后的最终余额为准。</div>`);
  } catch (e) {
    summary.innerHTML = `<div class="col-span-3 text-rose-600">加载失败：${fmt.esc(e.message)}</div>`;
  }
}

document.getElementById('form-terminate').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const id = parseInt(f.customer_id.value, 10);
  if (!id) return;
  const name = document.getElementById('terminate-customer-name').textContent || `客户 #${id}`;
  if (!confirm(`确认清退「${name}」并退回剩余余额？此操作不可撤销。`)) return;
  const btn = f.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const r = await API.post(`/api/customers/${id}/terminate`, {
      sync_first: f.sync_first.checked,
      remark: f.remark.value.trim() || null,
    });
    UI.closeModal('modal-terminate');
    UI.toast(r.arrears > 0
      ? `已清退，客户欠款 $ ${fmt.money(r.arrears)}，未退款`
      : `已清退，退款 $ ${fmt.money(r.refund_amount)} USDT，余额已归零`);
    await reloadAndRender();
  } catch (err) {
    UI.toast('清退失败：' + err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/** Re-fetch the data needed for the currently shown page. */
async function reloadCurrent() {
  await Promise.all([loadCustomers(), loadProviderSummaries(), loadProfitWithdrawn()]);
  await renderPage();
}

// ============================================================
// Top-bar actions
// ============================================================
document.getElementById('btn-add-customer').addEventListener('click', () => openCustomerModal());

document.getElementById('btn-check-alert').addEventListener('click', async () => {
  try {
    const r = await API.post('/api/alerts/check', {});
    UI.toast(`告警检查完成：共 ${r.checked} 个客户，${r.alerted} 个触发告警`);
    await reloadAndRender();
  } catch (e) { UI.toast(e.message, 'error'); }
});

document.getElementById('btn-sync-all').addEventListener('click', async () => {
  UI.toast('全量同步已启动…', 'info');
  try {
    const r = await API.post('/api/sync/all', {});
    const okCount = r.results.filter(x => x.ok).length;
    UI.toast(`已同步 ${okCount}/${r.total} 个客户`);
    await reloadAndRender();
  } catch (e) { UI.toast('同步失败：' + e.message, 'error'); }
});

document.getElementById('btn-provider-costs').addEventListener('click', () => openProviderCostModal());
document.getElementById('btn-revenue-report').addEventListener('click', () => openRevenueReport());
document.getElementById('btn-profit-withdraw').addEventListener('click', () => openProfitWithdrawModal());
document.getElementById('btn-tg-settings').addEventListener('click', () => openTgSettingsModal());

// ============================================================
// Telegram settings (Bot Token / default chat_id)
//
// Values are persisted in `app_settings` via `/api/settings/telegram`.
// Convention for the form inputs:
//   - empty string  → DON'T send the field (keep existing value)
//   - single "-"    → clear the DB override and fall back to .env
//   - anything else → store as new override
// This matches the "留空 = 不修改" / "填 - = 清除" hint shown in the UI.
// ============================================================
async function openTgSettingsModal() {
  UI.openModal('modal-tg-settings');
  const form = document.getElementById('form-tg-settings');
  if (form) form.reset();
  const testInput = document.getElementById('tg-test-chat-id');
  if (testInput) testInput.value = '';
  await refreshTgSettingsUI();
}

function _renderTgStatus(meta) {
  const root = document.getElementById('tg-settings-status');
  if (!root) return;
  const tagClass = (src) => {
    if (src === 'db')  return 'bg-indigo-100 text-indigo-700';
    if (src === 'env') return 'bg-amber-100 text-amber-700';
    return 'bg-slate-200 text-slate-500';
  };
  const tagText = (src) => {
    if (src === 'db')  return '面板';
    if (src === 'env') return '.env';
    return '未配置';
  };

  const tokMask   = root.querySelector('[data-slot="token-masked"]');
  const tokSrc    = root.querySelector('[data-slot="token-source"]');
  const chatVal   = root.querySelector('[data-slot="chat-value"]');
  const chatSrc   = root.querySelector('[data-slot="chat-source"]');

  const tk = meta.token || {};
  const cc = meta.chat_id || {};
  if (tokMask) tokMask.textContent = tk.masked || '（未设置）';
  if (tokSrc)  { tokSrc.textContent  = tagText(tk.source); tokSrc.className  = 'ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold ' + tagClass(tk.source); }
  if (chatVal) chatVal.textContent = cc.value || '（未设置）';
  if (chatSrc) { chatSrc.textContent = tagText(cc.source); chatSrc.className = 'ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold ' + tagClass(cc.source); }
}

async function refreshTgSettingsUI() {
  try {
    const meta = await API.get('/api/settings/telegram');
    _renderTgStatus(meta);
  } catch (e) {
    UI.toast('加载 TG 设置失败：' + e.message, 'error');
  }
}

/**
 * Translate a form input value to the API body semantics.
 *   ''  → undefined (field will be omitted → keep current)
 *   '-' → null      (clear DB override)
 *   x   → x
 */
function _tgFieldValue(raw) {
  const s = (raw == null ? '' : String(raw)).trim();
  if (s === '') return undefined;
  if (s === '-') return null;
  return s;
}

document.getElementById('form-tg-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {};
  const tok = _tgFieldValue(f.token.value);
  const chat = _tgFieldValue(f.chat_id.value);
  if (tok !== undefined)  body.token   = tok;
  if (chat !== undefined) body.chat_id = chat;

  if (Object.keys(body).length === 0) {
    UI.toast('无改动', 'info');
    return;
  }
  try {
    const meta = await API.put('/api/settings/telegram', body);
    _renderTgStatus(meta);
    f.token.value = '';
    f.chat_id.value = '';
    UI.toast('已保存，当前进程立即生效');
  } catch (err) {
    UI.toast('保存失败：' + err.message, 'error');
  }
});

document.getElementById('btn-tg-test-send').addEventListener('click', async () => {
  const chatIdInput = document.getElementById('tg-test-chat-id');
  const chatId = (chatIdInput && chatIdInput.value.trim()) || '';
  try {
    const r = await API.post('/api/alerts/test', {
      chat_id: chatId || undefined,
      text: '✅ BCDN 测试：Telegram Bot 配置正常。',
    });
    UI.toast(`测试消息已发送 → chat_id=${r.chat_id || '(默认)'}`);
  } catch (e) {
    UI.toast('发送失败：' + e.message, 'error');
  }
});

// ============================================================
// Profit withdrawal (毛利提取)
//
// Bookkeeping-only ledger. `POST /api/profit-withdrawals` inserts a row;
// the overview page then subtracts SUM(amount) from 累计毛利 to show the
// 可提取余额, while surfacing the historical 累计毛利 in the card footer.
// ============================================================
async function openProfitWithdrawModal() {
  UI.openModal('modal-profit-withdraw');
  const form = document.getElementById('form-profit-withdraw');
  if (form) form.reset();
  await refreshProfitWithdrawUI();
  setTimeout(() => {
    const amt = form && form.amount;
    if (amt) amt.focus();
  }, 50);
}

async function refreshProfitWithdrawUI() {
  // Always show 全区间 累计毛利 & 已提取 so the picture is consistent no
  // matter which month the dashboard is currently viewing.
  const summaryBox = document.getElementById('profit-withdraw-summary');
  const listBox    = document.getElementById('profit-withdraw-list');
  if (!summaryBox || !listBox) return;

  // If the customer list isn't loaded yet (e.g. modal opened before boot
  // finished), fall back to whatever we already have; the totals will
  // repopulate on next reloadAndRender.
  const historicalTotal = (state.customers || [])
    .reduce((s, c) => s + Number(c.total_gross_profit || 0), 0);

  listBox.innerHTML = `<tr><td colspan="4" class="text-center text-slate-400 py-6">加载中…</td></tr>`;

  let summary = state.profitWithdrawn || { total_withdrawn: 0, count: 0, latest_at: null };
  let list = [];
  try {
    [summary, list] = await Promise.all([
      API.get('/api/profit-withdrawals/summary?month=all'),
      API.get('/api/profit-withdrawals?limit=200'),
    ]);
    state.profitWithdrawn = summary;
  } catch (e) {
    UI.toast('加载提取记录失败：' + e.message, 'error');
    list = [];
  }

  const withdrawn = Number(summary.total_withdrawn || 0);
  const available = historicalTotal - withdrawn;
  const availClass = available >= 0 ? 'text-emerald-600' : 'text-rose-600';
  const slots = {
    total:     summaryBox.querySelector('[data-slot=total]'),
    withdrawn: summaryBox.querySelector('[data-slot=withdrawn]'),
    available: summaryBox.querySelector('[data-slot=available]'),
  };
  if (slots.total)     slots.total.innerHTML     = `$ ${fmt.money(historicalTotal)} <span class="text-base text-slate-400">USDT</span>`;
  if (slots.withdrawn) slots.withdrawn.innerHTML = `$ ${fmt.money(withdrawn)} <span class="text-base text-slate-400">USDT</span>`;
  if (slots.available) {
    slots.available.className = `stat-value num ${availClass}`;
    slots.available.innerHTML = `$ ${fmt.money(available)} <span class="text-base text-slate-400">USDT</span>`;
  }

  listBox.innerHTML = list.length
    ? list.map(r => `
        <tr class="border-t border-slate-100">
          <td class="px-4 py-2 text-slate-600">${fmt.esc(r.created_at)}</td>
          <td class="px-4 py-2 text-right font-semibold num text-teal-700">$ ${fmt.money(r.amount)}</td>
          <td class="px-4 py-2 text-slate-600">${fmt.esc(r.remark || '—')}</td>
          <td class="px-4 py-2 text-right"><button class="btn-link btn-danger" onclick="delProfitWithdraw(${r.id})">删除</button></td>
        </tr>`).join('')
    : `<tr><td colspan="4" class="text-center text-slate-400 py-6">暂无提取记录</td></tr>`;
}

async function delProfitWithdraw(id) {
  if (!confirm('确定删除这条提取记录？删除后可提取余额将回滚。')) return;
  try {
    await API.del(`/api/profit-withdrawals/${id}`);
    UI.toast('已删除');
    await refreshProfitWithdrawUI();
    // Also refresh the overview card in the background so the big number
    // stays in sync when the modal is closed.
    await loadProfitWithdrawn();
    if (state.view.type === 'overview') await renderPage();
  } catch (e) {
    UI.toast('删除失败：' + e.message, 'error');
  }
}

document.getElementById('form-profit-withdraw').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const amount = parseFloat(f.amount.value);
  if (!(amount > 0)) {
    UI.toast('请输入有效的提取金额', 'error');
    return;
  }
  try {
    await API.post('/api/profit-withdrawals', {
      amount,
      remark: (f.remark.value || '').trim() || null,
    });
    f.reset();
    UI.toast(`已记录提取：$ ${amount.toFixed(2)} USDT`);
    await refreshProfitWithdrawUI();
    // Keep the overview card in sync without closing the modal.
    await loadProfitWithdrawn();
    if (state.view.type === 'overview') await renderPage();
  } catch (err) {
    UI.toast('提取失败：' + err.message, 'error');
  }
});

// ============================================================
// Provider-cost modal (keyed by provider × scene)
//   GET  /api/scene-costs             -> list of (provider, scene) cost rows
//   PUT  /api/scene-costs/:provider/:scene -> upsert {platform_cost_ratio,
//        traffic_unit_price, request_unit_price, domain_unit_price}
//
// Prices are stored in canonical units on the server but edited in
// display units in the UI (traffic USDT/TB, request USDT/万次, domain
// USDT/个), matching the customer unit-price convention.
// ============================================================
async function openProviderCostModal() {
  UI.openModal('modal-provider-costs');
  const body = document.getElementById('provider-costs-body');
  body.innerHTML = `<div class="text-center text-slate-400 py-10">加载中…</div>`;
  let rows, planRows = [];
  try {
    [rows, planRows] = await Promise.all([
      API.get('/api/scene-costs?with_stats=1'),
      API.get('/api/provider-costs'),
    ]);
  } catch (e) {
    body.innerHTML = `<div class="text-center text-rose-600 py-10">加载失败：${fmt.esc(e.message)}</div>`;
    return;
  }
  if (!rows || !rows.length) {
    body.innerHTML = `<div class="text-center text-slate-500 py-10">暂无可配置的成本组合。</div>`;
    return;
  }
  const planByProvider = new Map((planRows || []).map(p => [p.provider, p]));

  // Group by provider, then render each (provider, scene) as a sub-card.
  const byProvider = new Map();
  for (const r of rows) {
    if (!byProvider.has(r.provider)) byProvider.set(r.provider, []);
    byProvider.get(r.provider).push(r);
  }

  // Platform-level monthly plan fee (套餐月费成本), split evenly across the
  // platform's active customers each month.
  const planCard = (provider, scenes) => {
    const p = planByProvider.get(provider) || {};
    const fee = Number(p.plan_monthly_fee || 0).toFixed(2);
    const allocated = scenes.reduce((s, r) => s + Number(r.total_plan_cost || 0), 0);
    return `
      <div class="border border-violet-200 bg-violet-50/40 rounded-lg p-3 mb-3" data-plan-provider="${fmt.esc(provider)}">
        <div class="flex flex-wrap items-end gap-3">
          <div class="w-48">
            <label class="block text-xs font-medium text-slate-600 mb-1">套餐月费成本 <span class="text-slate-400 font-normal">USDT/月</span></label>
            <input class="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm num bg-white"
                   name="plan_monthly_fee" type="number" step="0.01" min="0" value="${fee}" />
          </div>
          <div class="w-40">
            <label class="block text-xs font-medium text-slate-600 mb-1">起始月份</label>
            <input class="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
                   name="plan_start_month" type="month" value="${fmt.esc(p.plan_start_month || '')}" />
          </div>
          <div class="flex-1 min-w-[10rem]">
            <label class="block text-xs font-medium text-slate-600 mb-1">备注</label>
            <input class="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
                   name="plan_remark" value="${fmt.esc(p.remark || '')}" />
          </div>
          <div class="text-xs text-slate-500 pb-2">累计已分摊 <span class="num text-slate-700">$ ${fmt.money(allocated)}</span></div>
        </div>
        <div class="text-xs text-slate-400 mt-1.5">每月按该平台当月在服客户数平均分摊，计入客户资源成本；留空起始月份则从本月开始。</div>
      </div>`;
  };

  const sceneCard = (r) => {
    const provider = r.provider, scene = r.scene;
    const platPct = (Number(r.platform_cost_ratio) * 100).toFixed(2);
    // Traffic stored USDT/GB → display USDT/TB; request stored USDT/万次; domain USDT/个.
    const tTB  = (Number(r.traffic_unit_price) * GB_PER_TB).toFixed(2);
    const rWan = (Number(r.request_unit_price) * 10000).toFixed(2);
    const dCnt = (Number(r.domain_unit_price)).toFixed(2);
    const cnt     = Number(r.customer_count || 0);
    const traffic = fmt.traffic(r.total_traffic_gb);
    const revenue = fmt.money(r.total_revenue);
    const platCost = fmt.money(r.total_platform_cost);
    const resCost  = fmt.money(r.total_resource_cost);
    const profit   = Number(r.total_gross_profit || 0);
    const profitClass = profit >= 0 ? 'text-emerald-700' : 'text-rose-600';
    const margin = (r.margin != null) ? `${(Number(r.margin) * 100).toFixed(1)}%` : '—';
    // Traffic floor (流量保底) is stored in GB, edited in TB like elsewhere.
    const floorTB = (Number(r.min_commit_gb || 0) / GB_PER_TB).toFixed(4);
    const floorFee = fmt.money(r.total_traffic_floor_fee || 0);
    return `
      <div class="border border-slate-200 rounded-lg p-4" data-provider="${fmt.esc(provider)}" data-scene="${fmt.esc(scene)}">
        <div class="flex items-center justify-between mb-3">
          <div class="font-semibold text-slate-800">${fmt.esc(SCENE_LABEL[scene] || scene)} <span class="text-xs text-slate-400 font-normal">（${fmt.esc(scene)}）</span></div>
          <span class="badge badge-slate text-xs">${cnt} 客户</span>
        </div>

        <div class="bg-slate-50 border border-slate-100 rounded-lg p-3 mb-3 text-xs">
          <div class="text-slate-500 mb-1.5">该组合累计指标</div>
          <div class="grid grid-cols-2 gap-x-4 gap-y-1">
            <div class="flex items-baseline justify-between"><span class="text-slate-500">流量</span><span class="num text-slate-800">${traffic} TB</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">营收</span><span class="num text-slate-800">$ ${revenue}</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">平台成本</span><span class="num text-slate-500">$ ${platCost}</span></div>
            <div class="flex items-baseline justify-between"><span class="text-slate-500">资源成本</span><span class="num text-slate-500">$ ${resCost}</span></div>
            ${Number(r.total_traffic_floor_fee || 0) > 0
              ? `<div class="flex items-baseline justify-between col-span-2"><span class="text-slate-500">其中流量保底补差</span><span class="num text-amber-600">$ ${floorFee}</span></div>`
              : ''}
            <div class="flex items-baseline justify-between col-span-2 border-t border-slate-200 mt-1 pt-1">
              <span class="text-slate-500">毛利 <span class="text-slate-400">(${margin})</span></span>
              <span class="num font-semibold ${profitClass}">$ ${fmt.money(profit)}</span>
            </div>
          </div>
        </div>

        <div class="space-y-3">
          <div>
            <label class="block text-xs font-medium text-slate-600 mb-1">平台成本比例（%）</label>
            <div class="relative">
              <input class="w-full px-3 py-2 pr-8 border border-slate-300 rounded-lg text-sm num"
                     name="platform_pct" type="number" step="0.01" min="0" max="100" value="${platPct}" />
              <span class="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 text-sm">%</span>
            </div>
            <div class="text-xs text-slate-400 mt-1">按营收百分比计费，例如 30 表示 30%</div>
          </div>
          <div class="space-y-2">
            <div class="flex items-center gap-2">
              <label class="text-xs font-medium text-slate-600 shrink-0 w-28">流量 <span class="text-slate-400 font-normal">USDT/TB</span></label>
              <input class="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-sm num"
                     name="traffic_tb" type="number" step="0.01" min="0" value="${tTB}" />
            </div>
            <div class="flex items-center gap-2">
              <label class="text-xs font-medium text-slate-600 shrink-0 w-28">请求 <span class="text-slate-400 font-normal">USDT/万次</span></label>
              <input class="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-sm num"
                     name="request_wan" type="number" step="0.0001" min="0" value="${rWan}" />
            </div>
            <div class="flex items-center gap-2">
              <label class="text-xs font-medium text-slate-600 shrink-0 w-28">域名 <span class="text-slate-400 font-normal">USDT/个</span></label>
              <input class="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-sm num"
                     name="domain_cnt" type="number" step="0.01" min="0" value="${dCnt}" />
            </div>
            <div class="flex items-center gap-2">
              <label class="text-xs font-medium text-slate-600 shrink-0 w-28">流量保底 <span class="text-slate-400 font-normal">TB/月</span></label>
              <input class="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-sm num"
                     name="floor_tb" type="number" step="0.01" min="0" value="${floorTB}"
                     placeholder="0 = 不启用" title="每月不足该流量时按保底流量结算成本（max(保底, 实际) × 流量单价）" />
            </div>
            <div class="flex items-center gap-2">
              <label class="text-xs font-medium text-slate-600 shrink-0 w-28">保底生效</label>
              <input class="flex-1 min-w-0 px-3 py-2 border border-slate-300 rounded-lg text-sm"
                     name="floor_start_month" type="month" value="${fmt.esc(r.min_commit_start_month || '')}"
                     title="留空则从本月开始；不会追溯统计到更早月份" />
            </div>
          </div>
          <div class="text-xs text-slate-400 -mt-1">
            当月实际流量低于保底时，成本按 <span class="text-slate-500">max(保底, 实际) × 流量单价</span> 计算，差额按月分摊给该组合的客户。
          </div>
          <div>
            <label class="block text-xs font-medium text-slate-600 mb-1">备注</label>
            <input class="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm"
                   name="remark" value="${fmt.esc(r.remark || '')}" />
          </div>
        </div>
        <div class="text-xs text-slate-400 mt-2">最近更新：${fmt.esc(r.updated_at || '—')}</div>
      </div>`;
  };

  body.innerHTML = `
    <form id="form-provider-costs" class="space-y-6">
      ${Array.from(byProvider.entries()).map(([provider, scenes]) => `
        <div>
          <div class="flex items-center gap-2 mb-2">
            <div class="font-semibold text-slate-700">${fmt.esc(PROVIDER_LABEL[provider] || provider)}</div>
            <span class="badge badge-slate text-xs">${fmt.esc(provider)}</span>
          </div>
          ${planCard(provider, scenes)}
          <div class="grid grid-cols-1 lg:grid-cols-3 gap-3">${scenes.map(sceneCard).join('')}</div>
        </div>`).join('')}
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="px-4 py-2 text-sm rounded-lg border border-slate-300 hover:bg-slate-50" onclick="UI.closeModal('modal-provider-costs')">取消</button>
        <button type="submit" class="px-4 py-2 text-sm rounded-lg bg-violet-600 text-white hover:bg-violet-700">保存全部</button>
      </div>
    </form>
  `;

  document.getElementById('form-provider-costs').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cards = e.target.querySelectorAll('[data-provider][data-scene]');
    try {
      for (const card of cards) {
        const provider = card.dataset.provider;
        const scene    = card.dataset.scene;
        const platPct = parseFloat(card.querySelector('[name=platform_pct]').value || '0');
        const tTB     = parseFloat(card.querySelector('[name=traffic_tb]').value || '0');
        const rWan    = parseFloat(card.querySelector('[name=request_wan]').value || '0');
        const dCnt    = parseFloat(card.querySelector('[name=domain_cnt]').value || '0');
        const floorTb = parseFloat(card.querySelector('[name=floor_tb]').value || '0');
        const floorStart = card.querySelector('[name=floor_start_month]').value || null;
        const remark  = card.querySelector('[name=remark]').value.trim() || null;
        await API.put(`/api/scene-costs/${encodeURIComponent(provider)}/${encodeURIComponent(scene)}`, {
          // platform_cost_ratio is stored as a 0~1 ratio.
          platform_cost_ratio:  Number.isFinite(platPct) ? platPct / 100       : 0,
          // traffic_unit_price stored USDT/GB (UI uses USDT/TB).
          traffic_unit_price:   Number.isFinite(tTB)   ? tTB   / GB_PER_TB     : 0,
          // request_unit_price stored USDT/次 → UI is USDT/万次.
          request_unit_price:   Number.isFinite(rWan)  ? rWan  / 10000         : 0,
          // domain_unit_price stored USDT/域名, UI is the same unit.
          domain_unit_price:    Number.isFinite(dCnt)  ? dCnt                 : 0,
          // Traffic floor: UI edits TB, stored GB.
          min_commit_gb:        Number.isFinite(floorTb) ? Math.max(0, floorTb) * GB_PER_TB : 0,
          min_commit_start_month: floorStart,
          remark,
        });
      }
      for (const card of e.target.querySelectorAll('[data-plan-provider]')) {
        const fee = parseFloat(card.querySelector('[name=plan_monthly_fee]').value || '0');
        await API.put(`/api/provider-costs/${encodeURIComponent(card.dataset.planProvider)}`, {
          plan_monthly_fee: Number.isFinite(fee) ? Math.max(0, fee) : 0,
          plan_start_month: card.querySelector('[name=plan_start_month]').value || null,
          remark:           card.querySelector('[name=plan_remark]').value.trim() || null,
        });
      }
      UI.closeModal('modal-provider-costs');
      UI.toast('成本设置已保存');
      await reloadAndRender();
    } catch (err) {
      UI.toast('保存失败：' + err.message, 'error');
    }
  });
}

const monthPicker = document.getElementById('month-picker');
monthPicker.value = state.month;
monthPicker.addEventListener('change', () => {
  state.month = monthPicker.value || fmt.monthNow();
  // Picking a month implicitly leaves "全区间" mode.
  if (state.range !== 'month') {
    state.range = 'month';
    syncRangeButton();
  }
  reloadAndRender();
});

// ---- range toggle (按月份 ↔ 全区间) ----
const rangeBtn = document.getElementById('btn-range-all');
function syncRangeButton() {
  const isAll = state.range === 'all';
  rangeBtn.textContent = isAll ? '📅 按月份' : '📅 全区间';
  rangeBtn.title = isAll
    ? '当前：全区间 — 点击切回按月份'
    : '当前：按月份 — 点击查看全区间';
  rangeBtn.classList.toggle('bg-indigo-600', isAll);
  rangeBtn.classList.toggle('text-white',    isAll);
  rangeBtn.classList.toggle('hover:bg-indigo-700', isAll);
  rangeBtn.classList.toggle('bg-slate-100',  !isAll);
  rangeBtn.classList.toggle('text-slate-700', !isAll);
  rangeBtn.classList.toggle('hover:bg-slate-200', !isAll);
  monthPicker.disabled = isAll;
  monthPicker.classList.toggle('opacity-50', isAll);
  monthPicker.classList.toggle('cursor-not-allowed', isAll);
}
rangeBtn.addEventListener('click', () => {
  state.range = state.range === 'all' ? 'month' : 'all';
  syncRangeButton();
  reloadAndRender();
});
syncRangeButton();

// ============================================================
// Revenue report (preview + export to PDF via print)
// ============================================================
const reportState = {
  range: 'month',          // 'month' | 'all'
  month: fmt.monthNow(),   // YYYY-MM
  data:  null,
};

function openRevenueReport() {
  // Initialise the toolbar with the dashboard's current period so the
  // preview is immediately familiar.
  reportState.range = state.range;
  reportState.month = state.month;
  const sel  = document.getElementById('report-range');
  const inp  = document.getElementById('report-month');
  sel.value  = reportState.range;
  inp.value  = reportState.month;
  inp.disabled = (reportState.range === 'all');
  inp.classList.toggle('opacity-50', reportState.range === 'all');
  UI.openModal('modal-revenue-report');
  loadRevenueReport();
}

async function loadRevenueReport() {
  const body = document.getElementById('report-body');
  body.innerHTML = `<div class="text-center text-slate-400 py-20">加载中…</div>`;
  const period = reportState.range === 'all' ? 'all' : reportState.month;
  try {
    reportState.data = await API.get(`/api/reports/revenue?month=${encodeURIComponent(period)}`);
    renderRevenueReport();
  } catch (e) {
    body.innerHTML = `<div class="text-center text-rose-600 py-20">加载失败：${fmt.esc(e.message)}</div>`;
  }
}

function renderRevenueReport() {
  const d = reportState.data;
  if (!d) return;
  const body = document.getElementById('report-body');
  const t = d.totals || {};
  const periodTxt = d.label || d.period;
  const generated = (() => {
    try { return new Date(d.generated_at).toLocaleString('zh-CN', { hour12: false }); }
    catch (_) { return d.generated_at; }
  })();

  const profitClass = Number(t.gross_profit || 0) >= 0 ? 'pos' : 'neg';
  const marginTxt = t.margin != null ? (Number(t.margin) * 100).toFixed(1) + '%' : '—';
  const totalCost = Number(t.total_cost ?? (Number(t.platform_cost || 0) + Number(t.resource_cost || 0)));

  // Provider section
  const providers = d.providers || [];
  const providerRows = providers.length
    ? providers.map(p => {
        const label = PROVIDER_LABEL[p.provider] || p.provider;
        const cost  = Number(p.month_platform_cost || 0) + Number(p.month_resource_cost || 0);
        const prof  = Number(p.month_gross_profit || 0);
        const marg  = p.month_margin != null ? (Number(p.month_margin) * 100).toFixed(1) + '%' : '—';
        const cls   = prof >= 0 ? 'pos' : 'neg';
        return `
          <tr>
            <td>${fmt.esc(label)} <span class="text-slate-400 text-[10px]">(${fmt.esc(p.provider)})</span></td>
            <td>${fmt.esc(SCENE_LABEL[p.scene] || p.scene)}</td>
            <td class="num">${p.customer_count}</td>
            <td class="num">${fmt.traffic(p.month_traffic_gb)}</td>
            <td class="num">$ ${fmt.money(p.month_revenue)}</td>
            <td class="num">$ ${fmt.money(p.month_platform_cost)}</td>
            <td class="num">$ ${fmt.money(p.month_resource_cost)}</td>
            <td class="num">$ ${fmt.money(cost)}</td>
            <td class="num ${cls}">$ ${fmt.money(prof)}</td>
            <td class="num">${marg}</td>
          </tr>`;
      }).join('')
    : `<tr><td colspan="10" class="text-center text-slate-400 py-4">暂无平台数据</td></tr>`;

  // Customer section
  const customers = d.customers || [];
  const customerRows = customers.length
    ? customers.map(c => {
        const prof = Number(c.month_gross_profit || 0);
        const rev  = Number(c.month_revenue || 0);
        const marg = rev > 0 ? (prof / rev * 100).toFixed(1) + '%' : '—';
        const cls  = prof >= 0 ? 'pos' : 'neg';
        return `
          <tr>
            <td>${fmt.esc(c.name)}</td>
            <td>${fmt.esc(PROVIDER_LABEL[c.provider] || c.provider || '—')}</td>
            <td>${fmt.esc(SCENE_LABEL[c.scene] || c.scene)}</td>
            <td class="num">${fmt.priceTriple(c)}</td>
            <td class="num">${fmt.traffic(c.month_traffic_gb)}</td>
            <td class="num">$ ${fmt.money(c.month_revenue)}</td>
            <td class="num">$ ${fmt.money(Number(c.month_platform_cost || 0) + Number(c.month_resource_cost || 0))}</td>
            <td class="num ${cls}">$ ${fmt.money(prof)}</td>
            <td class="num">${marg}</td>
            <td class="num">$ ${fmt.money(c.balance)}</td>
          </tr>`;
      }).join('')
    : `<tr><td colspan="10" class="text-center text-slate-400 py-4">暂无客户数据</td></tr>`;

  body.innerHTML = `
    <article class="report-doc">
      <header class="flex items-start justify-between mb-4">
        <div>
          <h1>📡 BCDN 融合控制台 · 营收报表</h1>
          <div class="meta mt-1">
            报表期间：<strong>${fmt.esc(periodTxt)}</strong>
            &nbsp;·&nbsp; 生成时间：${fmt.esc(generated)}
            &nbsp;·&nbsp; 客户数：${t.customers || 0}
          </div>
        </div>
        <div class="text-right text-[11px] text-slate-400">
          单位：流量 TB · 金额 USDT<br/>
          计费口径：营收 = Σ(流量 × 单价)
        </div>
      </header>

      <section>
        <h2>整体概览</h2>
        <div class="kpi-grid">
          <div class="kpi"><div class="l">总流量</div><div class="v">${fmt.traffic(t.traffic_gb)} TB</div><div class="f">${t.customers || 0} 个客户</div></div>
          <div class="kpi"><div class="l">总营收</div><div class="v">$ ${fmt.money(t.revenue)}</div><div class="f">毛利率 ${marginTxt}</div></div>
          <div class="kpi"><div class="l">总成本</div><div class="v">$ ${fmt.money(totalCost)}</div><div class="f">平台 $${fmt.money(t.platform_cost)} · 资源 $${fmt.money(t.resource_cost)}</div></div>
          <div class="kpi"><div class="l">毛利</div><div class="v ${profitClass}">$ ${fmt.money(t.gross_profit)}</div><div class="f">营收 − 平台 − 资源</div></div>
        </div>
        <div class="kpi-grid" style="grid-template-columns: repeat(2, minmax(0,1fr));">
          <div class="kpi"><div class="l">累计充值（全部客户）</div><div class="v">$ ${fmt.money(t.total_recharge)}</div></div>
          <div class="kpi"><div class="l">当前余额（全部客户）</div><div class="v">$ ${fmt.money(t.total_balance)}</div></div>
        </div>
      </section>

      <section>
        <h2>按融合平台汇总</h2>
        <table>
          <thead>
            <tr>
              <th>平台</th>
              <th>场景</th>
              <th class="num">客户数</th>
              <th class="num">流量(TB)</th>
              <th class="num">营收</th>
              <th class="num">平台成本</th>
              <th class="num">资源成本</th>
              <th class="num">总成本</th>
              <th class="num">毛利</th>
              <th class="num">毛利率</th>
            </tr>
          </thead>
          <tbody>${providerRows}</tbody>
        </table>
      </section>

      <section>
        <h2>客户明细</h2>
        <table>
          <thead>
            <tr>
              <th>客户</th>
              <th>融合平台</th>
              <th>场景</th>
              <th class="num">单价(USDT/TB)</th>
              <th class="num">流量(TB)</th>
              <th class="num">营收</th>
              <th class="num">成本</th>
              <th class="num">毛利</th>
              <th class="num">毛利率</th>
              <th class="num">余额</th>
            </tr>
          </thead>
          <tbody>${customerRows}</tbody>
          <tfoot>
            <tr>
              <td colspan="4">合计</td>
              <td class="num">${fmt.traffic(t.traffic_gb)}</td>
              <td class="num">$ ${fmt.money(t.revenue)}</td>
              <td class="num">$ ${fmt.money(totalCost)}</td>
              <td class="num ${profitClass}">$ ${fmt.money(t.gross_profit)}</td>
              <td class="num">${marginTxt}</td>
              <td class="num">$ ${fmt.money(t.total_balance)}</td>
            </tr>
          </tfoot>
        </table>
      </section>

      <footer class="mt-6 text-[10.5px] text-slate-400 leading-relaxed border-t border-slate-200 pt-3">
        本报表由 BCDN 融合控制台自动生成。营收 = Σ(流量 × 客户单价)；平台成本 = 营收 × 平台成本比例；资源成本 = 流量费(流量×流量单价) + 请求费(请求数×请求单价) + 域名费(域名数×域名单价)，三项合计；毛利 = 营收 − 平台成本 − 资源成本。<br/>
        数值精度：流量保留 4 位小数（TB），金额保留 2 位小数（USDT）。
      </footer>
    </article>
  `;
}

// Toolbar bindings (set up once at boot).
document.getElementById('report-range').addEventListener('change', (e) => {
  reportState.range = e.target.value === 'all' ? 'all' : 'month';
  const inp = document.getElementById('report-month');
  inp.disabled = (reportState.range === 'all');
  inp.classList.toggle('opacity-50', reportState.range === 'all');
  loadRevenueReport();
});
document.getElementById('report-month').addEventListener('change', (e) => {
  reportState.month = e.target.value || fmt.monthNow();
  if (reportState.range !== 'all') loadRevenueReport();
});
document.getElementById('btn-report-refresh').addEventListener('click', loadRevenueReport);
document.getElementById('btn-report-print').addEventListener('click', () => {
  // Tiny delay lets the browser finish any pending layout (toolbar
  // hide etc.) before showing the print dialog.
  setTimeout(() => window.print(), 50);
});

// Boot
reloadAndRender();

// Expose for inline handlers
window.openCustomerModal     = openCustomerModal;
window.deleteCustomer        = deleteCustomer;
window.goOverview            = goOverview;
window.goCustomer            = goCustomer;
window.switchDetailTab       = switchDetailTab;
window.delRecharge           = delRecharge;
window.delUsage              = delUsage;
window.deleteCustomer        = deleteCustomer;
window.checkAlertOne         = checkAlertOne;
window.testTGForCustomer     = testTGForCustomer;
window.syncCustomer          = syncCustomer;
window.recomputeCustomer     = recomputeCustomer;
window.openRechargeModal     = openRechargeModal;
window.openTerminateModal    = openTerminateModal;
window.openProviderCostModal = openProviderCostModal;
window.openRevenueReport     = openRevenueReport;
window.UI                    = UI;
