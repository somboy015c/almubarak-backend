// Asbify: checkout (one-time bank transfer accounts) and permanent customer accounts.
//
// Docs: https://asbify.gitbook.io/asbify-docs  and  https://merchant.asbify.com/developers/checkout
//
// Keys (from the Asbify merchant dashboard):
//   ASBIFY_PUBLIC_KEY   safe in the browser, opens the checkout popup
//   ASBIFY_SECRET_KEY   server only: creates checkouts, checks payments, creates permanent accounts
// Optional overrides if Asbify gives you different addresses:
//   ASBIFY_CHECKOUT_API (default https://merch-sna-api.asbify.com/v1)
//   ASBIFY_ACCOUNTS_API (default https://api-v1.asbify.com)
//
// PROVIDER_MODE=mock -> nothing is sent to Asbify; payments succeed and accounts are made up.

const axios = require('axios');
const crypto = require('crypto');
const { generateRef } = require('../utils/helpers');
const { frontendUrl } = require('../utils/urls');

const isLive = () => process.env.PROVIDER_MODE === 'live';
const checkoutApi = () => (process.env.ASBIFY_CHECKOUT_API || 'https://merch-sna-api.asbify.com/v1').replace(/\/+$/, '');
const accountsApi = () => (process.env.ASBIFY_ACCOUNTS_API || 'https://api-v1.asbify.com').replace(/\/+$/, '');
const configured = () => Boolean(process.env.ASBIFY_SECRET_KEY);

const client = (baseURL) =>
  axios.create({
    baseURL,
    timeout: 30000,
    headers: { Authorization: `Bearer ${process.env.ASBIFY_SECRET_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' }
  });

function logError(label, err) {
  console.error(`Asbify ${label}:`, err.response?.status, JSON.stringify(err.response?.data) || err.message);
}

function splitName(fullName, email) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  const first = parts[0] || String(email || 'Customer').split('@')[0];
  const last = parts.slice(1).join(' ') || first;
  return { first, last };
}

// ---------------- Checkout ----------------

// Creates the checkout on the server (so the amount can't be changed in the browser).
// Returns { ok, reference, checkoutId, checkoutUrl, inline } or { ok: false, message }.
async function createCheckout({ email, amount, name, phone, purpose = 'Wallet funding' }) {
  const reference = generateRef('ASB');
  const { first, last } = splitName(name, email);

  if (!isLive()) return { ok: true, reference, mock: true };
  if (!configured()) return { ok: false, message: 'Bank transfer checkout is not set up yet. Please use another payment method.' };

  try {
    const { data } = await client(checkoutApi()).post('/checkouts', {
      amount,
      email,
      first_name: first,
      last_name: last,
      phone: phone || undefined,
      reference,
      redirect_url: `${frontendUrl()}/dashboard.html?fund=1&gateway=asbify&ref=${encodeURIComponent(reference)}`,
      metadata: { purpose }
    });
    const d = data?.data || {};
    const checkoutId = d.asbify_reference || d.checkout || d.id || null;
    if (!checkoutId && !d.checkout_url) {
      console.error('Asbify checkout: unexpected response', JSON.stringify(data));
      return { ok: false, message: 'Could not start payment. Please try again.' };
    }
    return {
      ok: true,
      reference,
      checkoutUrl: d.checkout_url || null,
      inline: { key: process.env.ASBIFY_PUBLIC_KEY || undefined, checkout: checkoutId }
    };
  } catch (err) {
    logError('create checkout', err);
    return { ok: false, message: 'Could not start payment. Please try again.' };
  }
}

// Returns { state: 'success' | 'pending' | 'failed', raw }.
// Only "paid" gives value. "partial" (customer sent less) stays pending for an admin to look at.
async function verifyCheckout(reference, expectedAmount) {
  if (!isLive()) return { state: 'success', raw: { mock: true } };
  try {
    const { data } = await client(checkoutApi()).get(`/checkouts/${encodeURIComponent(reference)}`);
    const d = data?.data || {};
    const status = String(d.status || '').toLowerCase();
    // "paid" is Asbify's own statement that the checkout was paid in full. We trust it: the amount
    // was fixed when our server created the checkout, and the amount Asbify reports may be after its
    // own fees. A shortfall is still logged for you to see.
    if (status === 'paid') {
      const paid = Number(d.amount_paid ?? d.paid_amount ?? d.amount);
      if (Number.isFinite(paid) && paid > 0 && paid + 0.01 < Number(expectedAmount)) {
        console.warn(`Asbify checkout ${reference}: marked paid, reported amount ${paid} is below ${expectedAmount} (probably fees). Credited in full.`);
      }
      return { state: 'success', raw: d };
    }
    if (status === 'expired' || status === 'failed' || status === 'cancelled') return { state: 'failed', raw: d };
    return { state: 'pending', raw: d, partial: status === 'partial' };
  } catch (err) {
    if (err.response?.status === 404) return { state: 'pending', raw: null };
    logError('verify checkout', err);
    return { state: 'pending', raw: null };
  }
}

// ---------------- Permanent (reserved) accounts ----------------

const RESERVE_PATHS = { palmpay: '/reserve-palmpay/', paga: '/reserve-paga/', safehaven: '/reserve-account/' };
const BANK_NAMES = { palmpay: 'Palmpay', paga: 'Paga', safehaven: 'Safe Haven' };

const accountReference = (bank, userId) => `EDH-${bank}-${userId}`;
const webhookUrl = () => `${String(process.env.API_PUBLIC_URL || '').replace(/\/+$/, '')}/api/webhooks/asbify`;

// Returns { ok, account: { bank, bankName, accountNumber, accountName, reference } } or { ok: false, message }.
async function reserveAccount(bank, user) {
  const path = RESERVE_PATHS[bank];
  if (!path) return { ok: false, message: 'Unknown bank.' };
  const reference = accountReference(bank, user.id);
  const { first, last } = splitName(user.fullName, user.email);

  if (!isLive()) {
    const digits = String(parseInt(crypto.createHash('md5').update(reference).digest('hex').slice(0, 12), 16)).slice(-10).padStart(10, '0');
    return { ok: true, account: { bank, bankName: BANK_NAMES[bank], accountNumber: digits, accountName: `Elmubarak-${first} ${last}`, reference } };
  }
  if (!configured()) return { ok: false, message: 'Permanent accounts are not set up yet.' };
  if (!process.env.API_PUBLIC_URL) return { ok: false, message: 'API_PUBLIC_URL is not set on the server, so Asbify cannot tell us about payments.' };

  try {
    const { data } = await client(accountsApi()).post(path, {
      email: user.email,
      reference,
      firstName: first,
      lastName: last,
      webhookUrl: webhookUrl(),
      phone: user.phone
    });
    const a = data?.data?.account;
    if (!data?.status || !a?.account_number) {
      console.error(`Asbify reserve ${bank}: unexpected response`, JSON.stringify(data));
      return { ok: false, message: data?.message || data?.error || 'Could not create the account.' };
    }
    return {
      ok: true,
      account: { bank, bankName: a.bank_name || BANK_NAMES[bank], accountNumber: String(a.account_number), accountName: a.account_name || `${first} ${last}`, reference }
    };
  } catch (err) {
    logError(`reserve ${bank}`, err);
    const msg = err.response?.data?.message || err.response?.data?.error;
    return { ok: false, message: msg ? String(msg).slice(0, 200) : 'Could not create the account right now.' };
  }
}

// ---------------- Webhooks ----------------

// Asbify sends x-wiaxy-signature = MD5 of your secret key. It is a fixed value, not a
// signature of the message, so we also check every payment against our own records.
function validWebhook(headers) {
  const got = String(headers['x-wiaxy-signature'] || headers['x-asbify-signature'] || '').toLowerCase();
  if (!got) return false;
  const secrets = [process.env.ASBIFY_SECRET_KEY, process.env.ASBIFY_WEBHOOK_SECRET].filter(Boolean);
  return secrets.some((s) => {
    const want = crypto.createHash('md5').update(s).digest('hex');
    return want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
  });
}

module.exports = { createCheckout, verifyCheckout, reserveAccount, validWebhook, accountReference, BANK_NAMES, isLive, configured };
