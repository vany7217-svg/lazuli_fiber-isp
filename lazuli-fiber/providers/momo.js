import { randomUUID } from "crypto";

const BASE = process.env.MOMO_BASE_URL;
const KEY  = process.env.MOMO_SUBSCRIPTION_KEY;
const ENV  = process.env.MOMO_TARGET_ENV;
const CUR  = process.env.MOMO_CURRENCY;

let cachedToken = null, tokenExpiry = 0;

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiry - 60_000) return cachedToken;
  const basic = Buffer.from(
    `${process.env.MOMO_API_USER}:${process.env.MOMO_API_KEY}`).toString("base64");
  const r = await fetch(`${BASE}/collection/token/`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Ocp-Apim-Subscription-Key": KEY,
    },
  });
  if (!r.ok) throw new Error(`MoMo token failed: ${r.status} ${await r.text()}`);
  const j = await r.json();
  cachedToken = j.access_token;
  tokenExpiry = Date.now() + j.expires_in * 1000;
  return cachedToken;
}

export async function requestToPay({ msisdn, amount, ref, planName }) {
  const token = await getToken();
  const referenceId = randomUUID();
  const r = await fetch(`${BASE}/collection/v1_0/requesttopay`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Reference-Id": referenceId,
      "X-Target-Environment": ENV,
      "Ocp-Apim-Subscription-Key": KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: String(amount),
      currency: CUR,
      externalId: ref,
      payer: { partyIdType: "MSISDN", partyId: msisdn },
      payerMessage: `LAZULI FIBER ${planName}`,
      payeeNote: ref,
    }),
  });
  if (r.status !== 202)
    throw new Error(`MoMo RTP rejected: ${r.status} ${await r.text()}`);
  return referenceId;
}

export async function getStatus(referenceId) {
  const token = await getToken();
  const r = await fetch(`${BASE}/collection/v1_0/requesttopay/${referenceId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Target-Environment": ENV,
      "Ocp-Apim-Subscription-Key": KEY,
    },
  });
  if (!r.ok) throw new Error(`MoMo status failed: ${r.status}`);
  return (await r.json()).status;
}