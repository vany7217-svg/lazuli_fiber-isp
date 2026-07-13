import express from "express";
import { migrate, q, audit } from "./db.js";
import * as momo from "./providers/momo.js";
import * as airtel from "./providers/airtel.js";

const app = express();
app.use(express.json());
app.use(express.static("public"));

/* ---------- helpers ---------- */
const MTN_PREFIX = /^0(77|78|76)\d{7}$/;
const AIRTEL_PREFIX = /^0(70|75|74|72)\d{7}$/;
const toIntl = (p) => "256" + p.slice(1);
const toLocalAirtel = (p) => p.slice(1);
const newRef = () => "LZL" + Date.now().toString(36).toUpperCase()
                     + Math.random().toString(36).slice(2, 6).toUpperCase();

function detectProvider(phone) {
  if (MTN_PREFIX.test(phone)) return "MTN_MOMO";
  if (AIRTEL_PREFIX.test(phone)) return "AIRTEL_MONEY";
  return null;
}

/* ---------- public API ---------- */
app.get("/api/plans", async (_, res) => {
  const { rows } = await q(`SELECT * FROM plans ORDER BY daily`);
  res.json(rows.map(p => ({
    code: p.code, name: p.name, speed: p.speed, feat: p.feat,
    features: p.features,
    prices: { daily: p.daily, weekly: p.weekly, monthly: p.monthly },
  })));
});

app.get("/api/coverage", async (req, res) => {
  const query = (req.query.area || "").toLowerCase().trim();
  const { rows } = await q(`SELECT * FROM zones`);
  const zone = rows.find(z => query.includes(z.name));
  await audit("COVERAGE_CHECK", { query, hit: zone?.name ?? null });
  if (!zone || !zone.covered)
    await q(`INSERT INTO waitlist(area) VALUES($1)`, [query]);
  res.json({ covered: !!zone?.covered, zone: zone?.name ?? null,
             node: zone?.covered ? zone.node : null });
});

/* ---------- subscribe ---------- */
app.post("/api/subscribe", async (req, res) => {
  const { plan, cycle, phone } = req.body || {};
  const provider = detectProvider(phone || "");

  if (!provider)
    return res.status(400).json({ message:
      "Enter a valid MTN (077/078/076) or Airtel (070/075/074) number." });
  if (!["daily","weekly","monthly"].includes(cycle))
    return res.status(400).json({ message: "Invalid billing cycle." });

  const { rows } = await q(`SELECT * FROM plans WHERE code=$1`, [plan]);
  if (!rows.length) return res.status(400).json({ message: "Unknown plan." });

  const amount = rows[0][cycle];
  const ref = newRef();

  await q(`INSERT INTO subscriptions(ref,phone,plan,cycle,amount,provider)
           VALUES($1,$2,$3,$4,$5,$6)`,
          [ref, phone, plan, cycle, amount, provider]);
  await audit("SUBSCRIPTION_REQUESTED", { ref, phone, plan, cycle, amount, provider });

  try {
    let providerTxnId;
    if (provider === "MTN_MOMO") {
      providerTxnId = await momo.requestToPay({
        msisdn: toIntl(phone), amount, ref, planName: rows[0].name });
    } else {
      providerTxnId = await airtel.requestPayment({
        msisdn: toLocalAirtel(phone), amount, ref });
    }
    await q(`UPDATE subscriptions SET provider_txn_id=$1, updated_at=now()
             WHERE ref=$2`, [providerTxnId, ref]);
    await audit("PAYMENT_PUSH_SENT", { ref, provider, providerTxnId });

    schedulePoll(ref);

    res.json({
      ref,
      message: `UGX ${amount.toLocaleString()} request sent to ${phone} via ${
        provider === "MTN_MOMO" ? "MTN MoMo" : "Airtel Money"
      }. Enter your PIN on the prompt to activate instantly.`,
    });
  } catch (err) {
    await q(`UPDATE subscriptions SET status='FAILED', updated_at=now()
             WHERE ref=$1`, [ref]);
    await audit("PAYMENT_PUSH_FAILED", { ref, provider, error: String(err.message) });
    res.status(502).json({ message:
      "Payment service is unreachable right now. Nothing was charged — please try again." });
  }
});

/* ---------- status polling ---------- */
const activePolls = new Map();

function schedulePoll(ref, attempt = 0) {
  if (attempt >= 24) return finalize(ref, "EXPIRED");
  const t = setTimeout(async () => {
    try {
      const { rows } = await q(
        `SELECT * FROM subscriptions WHERE ref=$1 AND status='PENDING_PAYMENT'`, [ref]);
      if (!rows.length) return activePolls.delete(ref);
      const sub = rows[0];
      const status = sub.provider === "MTN_MOMO"
        ? await momo.getStatus(sub.provider_txn_id)
        : await airtel.getStatus(sub.ref);
      if (status === "SUCCESSFUL") return finalize(ref, "ACTIVE");
      if (status === "FAILED")     return finalize(ref, "FAILED");
      schedulePoll(ref, attempt + 1);
    } catch { schedulePoll(ref, attempt + 1); }
  }, 5000);
  activePolls.set(ref, t);
}

async function finalize(ref, status) {
  activePolls.delete(ref);
  await q(`UPDATE subscriptions SET status=$1, updated_at=now()
           WHERE ref=$2 AND status='PENDING_PAYMENT'`, [status, ref]);
  await audit("PAYMENT_FINALIZED", { ref, status });
  if (status === "ACTIVE") {
    await audit("SERVICE_PROVISIONED", { ref });
  }
}

app.get("/api/subscribe/:ref/status", async (req, res) => {
  const { rows } = await q(
    `SELECT ref, status, plan, cycle, amount FROM subscriptions WHERE ref=$1`,
    [req.params.ref]);
  if (!rows.length) return res.status(404).json({ message: "Unknown reference." });
  res.json(rows[0]);
});

/* ---------- provider callbacks ---------- */
app.post("/api/payments/momo/callback", async (req, res) => {
  await audit("MOMO_CALLBACK", req.body || {});
  const ext = req.body?.externalId;
  if (ext && req.body?.status === "SUCCESSFUL") await finalize(ext, "ACTIVE");
  if (ext && req.body?.status === "FAILED")     await finalize(ext, "FAILED");
  res.json({ ok: true });
});

app.post("/api/payments/airtel/callback", async (req, res) => {
  await audit("AIRTEL_CALLBACK", req.body || {});
  const txn = req.body?.transaction;
  if (txn?.id && txn?.status_code === "TS") await finalize(txn.id, "ACTIVE");
  if (txn?.id && txn?.status_code === "TF") await finalize(txn.id, "FAILED");
  res.json({ ok: true });
});

/* ---------- admin API ---------- */
function adminAuth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (token !== process.env.ADMIN_TOKEN)
    return res.status(401).json({ message: "Unauthorized" });
  next();
}

app.get("/api/admin/summary", adminAuth, async (_, res) => {
  const [subs, rev, wait, ev] = await Promise.all([
    q(`SELECT status, COUNT(*)::int c FROM subscriptions GROUP BY status`),
    q(`SELECT COALESCE(SUM(amount),0)::int total FROM subscriptions WHERE status='ACTIVE'`),
    q(`SELECT COUNT(*)::int c FROM waitlist`),
    q(`SELECT COUNT(*)::int c FROM events`),
  ]);
  res.json({ byStatus: subs.rows, revenue: rev.rows[0].total,
             waitlist: wait.rows[0].c, events: ev.rows[0].c });
});

app.get("/api/admin/subscriptions", adminAuth, async (req, res) => {
  const { status, phone, limit = 50, offset = 0 } = req.query;
  const conds = [], params = [];
  if (status) { params.push(status); conds.push(`status=$${params.length}`); }
  if (phone)  { params.push(`%${phone}%`); conds.push(`phone LIKE $${params.length}`); }
  params.push(Math.min(+limit, 200), +offset);
  const { rows } = await q(
    `SELECT * FROM subscriptions ${conds.length ? "WHERE " + conds.join(" AND ") : ""}
     ORDER BY created_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`, params);
  res.json(rows);
});

app.get("/api/admin/waitlist", adminAuth, async (_, res) => {
  const { rows } = await q(
    `SELECT area, COUNT(*)::int demand, MAX(created_at) latest
     FROM waitlist GROUP BY area ORDER BY demand DESC`);
  res.json(rows);
});

app.get("/api/admin/events", adminAuth, async (req, res) => {
  const { type, limit = 100 } = req.query;
  const params = [], cond = type ? (params.push(type), `WHERE type=$1`) : "";
  params.push(Math.min(+limit, 500));
  const { rows } = await q(
    `SELECT * FROM events ${cond} ORDER BY at DESC LIMIT $${params.length}`, params);
  res.json(rows);
});

app.get("/api/health", (_, res) =>
  res.json({ ok: true, brand: "LAZULI FIBER", db: "postgres",
             rails: ["MTN_MOMO", "AIRTEL_MONEY"] }));

/* ---------- boot ---------- */
migrate().then(() =>
  app.listen(process.env.PORT || 3000,
    () => console.log("LAZULI FIBER live — payments wired")));