# BCDN Fusion · CDN Customer Console

A lightweight, self-hosted **CDN fusion product** management console.
Manage customers (one per upstream API key), pull daily traffic from
multiple CDN providers, track monthly bills / balance / recharges, and
get **Telegram group alerts** when balance drops below threshold.

> Single-process Node.js + SQLite. No Docker, no Redis, no external DB.

---

## ✨ Features

- **One customer = one API key** — each customer maps to a single upstream
  provider + API key. Add as many as you want.
- **Five upstream providers built-in**:
  - `source1` — built-in CDN (`/api/v1.0/domain/domain-statistics`,
    docs in [`data/md/CDN2.md`](data/md/CDN2.md))
  - `source2` — CDNetworks `/api/report/traffic`
    ([account-level traffic summary](https://docs.cdnetworks.com/));
    HMAC-SHA1 signed Basic auth (needs **username + apiKey**);
    docs in [`data/md/CDN1.pdf`](data/md/CDN1.pdf)
  - `eo` — Tencent Cloud EdgeOne
  - `esa` — Alibaba Cloud ESA 边缘安全加速 (API 2024-09-10, official SDK
    `@alicloud/esa20240910`); AccessKey ID → `api_user`, AccessKey Secret →
    `api_key`; scoped by site tag / site ids, traffic from
    `DescribeSiteTimeSeriesData`, domain count from `ListRecords`
  - `supernet` — SuperNet CDN (`https://admin.supernetcdn.com`,
    `/api/v1.0/cdn/domain/domain-statistics`, header `Authorization: <ApiKey>`,
    read-only key is enough); domain count from `/api/v1.0/cdn/domain/list`.
    Docs: console → API Key 管理 → 下载 API 文档
- **Top tab bar UI** — `Overview` (totals across all customers) plus one
  tab per customer, each with its own page (sub-tabs: Overview / Usage /
  Recharges / Alerts).
- **Auto sync** — cron pulls daily traffic from upstream into SQLite
  (`SYNC_CRON`, default every hour at :15). Manual *Sync now* in the UI.
- **Per-customer unit price** (USDT/GB) and **balance threshold**.
- **Per-customer Telegram chat_id** so different clients alert into
  different groups (falls back to global `TELEGRAM_CHAT_ID`).
- **Cron alerting** — checks balance vs. threshold, with cooldown to avoid
  spamming the group.
- **Modern UI** — Tailwind + Chart.js, no build step.

---

## 🚀 Quick start

```bash
# 1. install
npm install

# 2. configure (Telegram is optional but recommended)
cp .env.example .env
#   → fill TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
#   → set SOURCE1_BASE_URL to your real CDN open-API host

# 3. (optional) seed two demo customers (one per source) with the
#    API keys baked in
npm run seed

# 4. run
npm start
```

Open <http://localhost:3000>.

In the UI:
1. Click **+ New customer** to add a customer (choose provider + paste API key).
2. Click **🔄 Sync all** (or *Sync now* in the customer page) to pull traffic.
3. Each customer has its own tab in the top bar — open it to see the
   monthly chart, bills, recharges, and alert history.

---

## 🤖 Telegram setup

1. Talk to **@BotFather** → `/newbot` → copy the token to `TELEGRAM_BOT_TOKEN`.
2. Add the bot to your group, give it permission to send messages.
3. Send any message in the group, then visit
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the chat id
   (negative number) into `TELEGRAM_CHAT_ID`.
4. Per-customer override: each customer can specify its own `tg_chat_id`
   (different customers' alerts go to different groups).

Test from the UI: open any customer → **Alerts** tab → *Send test TG message*.

---

## 📐 Data model

| Table          | Purpose |
|----------------|---------|
| `customers`    | name, contact, **provider**, **api_key**, **api_user** (for source2 Basic auth), **api_base_url**, **unit_price**, **alert_threshold**, optional `tg_chat_id`, status, `last_sync_at` |
| `recharges`    | top-up history per customer |
| `usage_records`| daily traffic (`traffic_gb`, snapshot `unit_price`, computed `amount`); UPSERT on `(customer_id, usage_date)` |
| `alert_logs`   | every alert sent (used for cooldown) |
| `sync_logs`    | every upstream pull (used for debugging) |

Balance is **derived** in real time:

```
balance = Σ recharges.amount − Σ usage_records.amount
```

API keys are stored only on the server; the UI shows them masked
(`ApiKey_…cdef`) and never returns the raw value.

---

## 🚪 客户清退

客户页 **🚪 客户清退**：

1. （默认）先做一次最终同步，确保未入账流量先扣费；上游失败则中止清退（可取消勾选后重试）。
2. 计算余额 `Σ recharges − 营收`，在**同一事务**中写入一笔负数充值记录
   （`method='refund'`，金额 = `max(0, 余额)`），余额归零；欠款客户不退款，欠款记录在清退信息中。
3. 客户标记 `status='terminated'`，并记录 `terminated_at / terminate_refund / terminate_balance / terminate_remark`。
4. 清退后：停止同步 / 告警 / 保底结算；拒绝充值、手工用量、删除用量/充值记录、重算账单；
   编辑客户不能把状态改回启用，保底配置也被冻结。事务内二次校验状态，防止并发重复退款。

---

## 📦 每月保底流量（全部场景）

客户设置中的 **每月保底流量（TB）** 与 **保底起始月份（YYYY-MM）** 对下载 / 点播 / CN2 全部场景生效：

- 当月流量费 = `max(保底流量, 实际流量) × 客户流量单价`；每月 1 日即开始预结算当月（mid），1 日同时最终结算上月（final）。
- **起始月份之前不收保底**：不会结算，已存在的早于起始月的结算记录也不计入营收；改起始月份即时生效。留空 = 不限制。
- 起始月份早于本月时，保存客户会**自动补结算**已结束、且还没有最终结算的月份（已有 final 记录的月份不会被改写）。

---

## 🌐 REST API

All endpoints respond with `{ "ok": true|false, "data"|"error": ... }`.

If `ADMIN_TOKEN` is set, send it via the `x-admin-token` header.

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/customers?month=YYYY-MM` | List + current-month stats (api_key masked) |
| `GET`  | `/api/customers/:id`           | Customer detail + monthly bills |
| `POST` | `/api/customers`               | Create customer (incl. provider/api_key) |
| `PUT`  | `/api/customers/:id`           | Update — empty `api_key` keeps the existing one |
| `DEL`  | `/api/customers/:id`           | Delete (cascades) |
| `GET`  | `/api/customers/:id/terminate/preview` | 清退预览：当前余额 / 应退金额 / 欠款（无副作用） |
| `POST` | `/api/customers/:id/terminate` | 客户清退 `{sync_first?=true, remark?}`：退回剩余余额并标记 `status='terminated'` |
| `POST` | `/api/customers/:id/sync`      | Pull traffic from upstream `{start_date?, end_date?, full?}` — `full: true` = full-reset sync (see below) |
| `POST` | `/api/sync/all`                | Pull every active customer (same body, incl. `full`) |
| `GET`  | `/api/sync/logs?customer_id=:id` | Sync history |
| `GET`  | `/api/customers/:id/recharges` | List recharges |
| `POST` | `/api/customers/:id/recharges` | Add recharge `{amount, method, remark}` |
| `DEL`  | `/api/recharges/:rid`          | Delete a recharge |
| `GET`  | `/api/customers/:id/usage?month=YYYY-MM` | List usage |
| `POST` | `/api/customers/:id/usage`     | Manual upsert `{usage_date, traffic_gb, [unit_price], [remark]}` |
| `DEL`  | `/api/usage/:uid`              | Delete a usage row |
| `GET`  | `/api/customers/:id/bills`     | Monthly aggregated bills |
| `GET`  | `/api/alerts/logs?customer_id=:id` | Alert history |
| `POST` | `/api/alerts/check`            | Run balance check now `{force?, customer_id?}` |
| `POST` | `/api/alerts/test`             | Send a test TG message |

---

## ⏰ Schedulers

- **Alert** (`ALERT_CRON`, default `0 * * * *`): for every active
  customer with `alert_threshold > 0`, send a TG alert if
  `balance < threshold` and last alert was ≥ `ALERT_COOLDOWN_MIN` ago.
- **Sync** (`SYNC_CRON`, default `15 * * * *`): pull daily traffic from
  each customer's upstream provider.

Manually trigger from the UI (*🔄 Sync all* / *⚡️ Check alerts*) or:

```bash
curl -X POST http://localhost:3000/api/sync/all  -H 'x-admin-token: ...'
curl -X POST http://localhost:3000/api/alerts/check -H 'x-admin-token: ...'
```

---

## 🔄 立即同步 = 全量重置同步

客户页的 **🔄 立即同步** 不是增量补数，而是**全量重置**：

1. **窗口** = `FULL_SYNC_START_DATE`（默认 `2026-03-01`，见 `.env`）~ 今天。
2. **先清空**该窗口内该客户的 `usage_records`，再用上游最新拉取的数据重写
   —— 上游已不再返回的天、以及手工改过的行都会被清掉，而不是叠加残留。
3. **按当前最新配置重刷全部账单**：写入时使用客户当前的三档单价与流量校准
   （百分比 / 绝对值 / 基准月份），写完后还会对**该客户全部历史行**
   （含窗口之外）按当前单价重新盖章，保证没有残留旧价。
4. **安全**：清库 + 写入在同一个事务里，并且发生**在上游拉取成功之后**——
   上游失败时不会动任何已有数据。
5. **域名峰值保留**：域名按月 `MAX(domain_count) × 单价` 计费，重置不会让
   今天的快照把历史已观测到的月峰值抹低，也不会凭空抬高。

可观测性：返回值 `{ full, startDate, endDate, days, traffic_gb,
reset_deleted, recomputed_rows }`，同时写一条 `sync_logs` 记录
（`full-reset: cleared N rows, restamped M rows @current config`）。

单个客户：

```bash
curl -X POST http://localhost:3000/api/customers/1/sync \
  -H 'x-admin-token: ...' -H 'content-type: application/json' \
  -d '{"full": true}'
```

---

## 🛠 Project layout

```
.
├── package.json
├── .env.example
├── data/md/CDN2(1).md         # source1 API doc
├── public/                    # static UI (no build step)
│   ├── index.html
│   ├── css/app.css
│   └── js/app.js
└── src/
    ├── server.js              # express + cron bootstrap
    ├── db/index.js            # SQLite schema + tiny migrations
    ├── routes/api.js          # REST endpoints
    ├── services/
    │   ├── stats.js           # balance / monthly aggregation
    │   ├── telegram.js        # TG Bot API
    │   ├── alert.js           # threshold check + cooldown
    │   ├── sync.js            # pull→upsert pipeline
    │   └── providers/
    │       ├── http.js        # tiny HTTPS helper
    │       ├── source1.js     # /api/v1.0/domain/domain-statistics
    │       ├── source2.js     # CDNetworks usage2
    │       ├── eo.js          # Tencent Cloud EdgeOne
    │       ├── esa.js         # Alibaba Cloud ESA
    │       └── supernet.js    # SuperNet CDN /api/v1.0/cdn/...
    └── scripts/
        ├── init-db.js
        └── seed.js            # demo customers (with the user's API keys)
```

---

## 🔒 Notes

- API keys are stored as plaintext in SQLite — protect the DB file.
- Default admin token in `.env.example` is `change-me-please`; change it
  before exposing the service.
- For production: put behind nginx/Caddy with HTTPS; firewall the port.
