import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

export const q = (text, params) => pool.query(text, params);

export async function migrate() {
  await q(`
  CREATE TABLE IF NOT EXISTS plans(
    code TEXT PRIMARY KEY, name TEXT NOT NULL, speed TEXT NOT NULL,
    feat BOOLEAN DEFAULT FALSE, features JSONB NOT NULL,
    daily INT NOT NULL, weekly INT NOT NULL, monthly INT NOT NULL);

  CREATE TABLE IF NOT EXISTS zones(
    name TEXT PRIMARY KEY, covered BOOLEAN NOT NULL, node TEXT);

  CREATE TABLE IF NOT EXISTS subscriptions(
    id BIGSERIAL PRIMARY KEY,
    ref TEXT UNIQUE NOT NULL,
    phone TEXT NOT NULL,
    plan TEXT NOT NULL REFERENCES plans(code),
    cycle TEXT NOT NULL CHECK (cycle IN ('daily','weekly','monthly')),
    amount INT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('MTN_MOMO','AIRTEL_MONEY')),
    provider_txn_id TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT'
      CHECK (status IN ('PENDING_PAYMENT','ACTIVE','FAILED','EXPIRED','CANCELLED')),
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now());

  CREATE TABLE IF NOT EXISTS waitlist(
    id BIGSERIAL PRIMARY KEY,
    area TEXT NOT NULL, phone TEXT,
    created_at TIMESTAMPTZ DEFAULT now());

  CREATE TABLE IF NOT EXISTS events(
    id BIGSERIAL PRIMARY KEY,
    type TEXT NOT NULL,
    payload JSONB NOT NULL,
    at TIMESTAMPTZ DEFAULT now());

  CREATE INDEX IF NOT EXISTS idx_subs_status ON subscriptions(status);
  CREATE INDEX IF NOT EXISTS idx_subs_phone  ON subscriptions(phone);
  CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
  `);

  const { rows } = await q(`SELECT COUNT(*)::int c FROM plans`);
  if (!rows[0].c) {
    await q(`INSERT INTO plans VALUES
      ('LITE','LAZULI LITE','5Mbps',false,
       '["YouTube","Light browsing","Social media","1–3 devices"]',1500,8000,30000),
      ('PLUS','LAZULI PLUS','10Mbps',true,
       '["Smooth streaming","Zoom meetings","Online classes","3–7 devices"]',2500,13000,50000),
      ('PRO','LAZULI PRO','20Mbps',false,
       '["Multiple HD streams","CCTV remote viewing","Office systems","7–15 devices"]',3500,18000,70000)`);
    await q(`INSERT INTO zones VALUES
      ('mutungo',true,'NODE-MTG-HILL'),('luzira',true,'NODE-MTG-HILL'),
      ('butabika',true,'NODE-MTG-HILL'),('biina',true,'NODE-MTG-HILL'),
      ('kirombe',true,'NODE-MTG-HILL'),('port bell',true,'NODE-PB-LAKE'),
      ('kitintale',false,'PLANNED-P2'),('mbuya',false,'PLANNED-P3'),
      ('bugolobi',false,'PLANNED-P3')`);
  }
}

export const audit = (type, payload) =>
  q(`INSERT INTO events(type,payload) VALUES($1,$2)`, [type, payload]);