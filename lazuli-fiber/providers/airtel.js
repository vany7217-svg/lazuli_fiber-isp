const BASE = process.env.AIRTEL_BASE_URL;
const COUNTRY = process.env.AIRTEL_COUNTRY;
const CURRENCY = process.env.AIRTEL_CURRENCY;

let cachedToken = null, tokenExpiry = 0;

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiry - 60_000) return cachedToken;
  const r = await fetch(`${BASE}/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env.AIRTEL_CLIENT_ID,
      client_secret: process.env.AIRTEL_CLIENT_SECRET,
      grant_type: "client_credentials",
    }),
  });
  if (!r.ok) throw new Error(`Airtel token failed: ${r.status} ${await r.text()}`);
  const j = await r.json();
  cachedToken = j.access_token;
  tokenExpiry = Date.now() + (j.expires_in ?? 180) * 1000;
  return cachedToken;
}

export async function requestPayment({ msisdn, amount, ref }) {
  const token = await getToken();
  const r = await fetch(`${BASE}/merchant/v1/payments/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Country": COUNTRY,
      "X-Currency": CURRENCY,
    },
    body: JSON.stringify({
      reference: ref,
      subscriber: { country: COUNTRY, currency: CURRENCY, msisdn },
      transaction: { amount, country: COUNTRY, currency: CURRENCY, id: ref },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.status?.success === false)
    throw new Error(`Airtel push rejected: ${r.status} ${JSON.stringify(j)}`);
  return ref;
}

export async function getStatus(ref) {
  const token = await getToken();
  const r = await fetch(`${BASE}/standard/v1/payments/${ref}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Country": COUNTRY,
      "X-Currency": CURRENCY,
    },
  });
  if (!r.ok) throw new Error(`Airtel status failed: ${r.status}`);
  const j = await r.json();
  const code = j?.data?.transaction?.status;
  if (code === "TS") return "SUCCESSFUL";
  if (code === "TF") return "FAILED";
  return "PENDING";
}