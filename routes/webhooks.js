// Webhooks from Flutterwave. No login here (the providers call us),
// so NOTHING in a webhook body is trusted: we always re-check with the provider.

const express = require('express');
const crypto = require('crypto');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const User = require('../models/User');
const { settleFunding, creditReservedDeposit } = require('../services/funding');
const asbify = require('../services/asbify');
const { logEvent } = require('../utils/log');
const { notifyWithdrawal, alertAdmin } = require('../services/notify');

const router = express.Router();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---- Flutterwave: set URL + secret hash in Flutterwave dashboard -> Settings -> Webhooks ----
router.post('/flutterwave', async (req, res) => {
  if (!process.env.FLW_SECRET_HASH || !safeEqual(req.headers['verif-hash'], process.env.FLW_SECRET_HASH)) {
    logEvent({ category: 'payment', level: 'error', action: 'webhook.rejected', message: 'Flutterwave webhook rejected: secret hash missing or does not match FLW_SECRET_HASH', req });
    alertAdmin({ key: 'webhook-rejected', level: 'critical', title: 'A payment webhook was rejected', message: 'Someone called your Flutterwave webhook with a wrong or missing secret hash. If you just changed the hash, make sure Flutterwave and FLW_SECRET_HASH match. Otherwise this could be someone probing your site.', rows: [['IP address', String(req.ip || '')]], throttleMs: 60 * 60 * 1000 });
    return res.status(401).end();
  }
  res.status(200).end();

  try {
    const event = req.body?.event || req.body?.['event.type'];
    const data = req.body?.data || {};

    if (event === 'charge.completed' && data.tx_ref) {
      logEvent({ category: 'payment', action: 'webhook.charge', message: `Flutterwave webhook: charge ${data.tx_ref}`, meta: { status: data.status, amount: data.amount } });
      await settleFunding(data.tx_ref); // re-verifies with Flutterwave before crediting
    }

    if (event === 'transfer.completed' && data.reference) {
      const w = await Withdrawal.findOne({ payoutRef: data.reference });
      if (!w || w.status !== 'pending') return;
      const status = String(data.status || '').toUpperCase();

      if (status === 'SUCCESSFUL') {
        const flipped = await Withdrawal.findOneAndUpdate({ id: w.id, status: 'pending' }, { status: 'success', adminNote: 'Paid via Flutterwave' });
        if (flipped && w.transactionId) await Transaction.updateOne({ id: w.transactionId }, { status: 'success' });
        if (flipped) {
          const owner = await User.findOne({ id: w.userId });
          if (owner) notifyWithdrawal(owner, { state: 'success', amount: w.amount, bankName: w.bankName, accountNumber: w.accountNumber, accountName: w.accountName, balance: owner.walletBalance });
        }
      } else if (status === 'FAILED') {
        const flipped = await Withdrawal.findOneAndUpdate({ id: w.id, status: 'pending' }, { status: 'failed', adminNote: 'Payout failed at Flutterwave. Wallet refunded.' });
        if (flipped) {
          const owner = await User.findOneAndUpdate({ id: w.userId }, { $inc: { walletBalance: Number(w.amount) } }, { new: true });
          if (w.transactionId) await Transaction.updateOne({ id: w.transactionId }, { status: 'failed' });
          if (owner) notifyWithdrawal(owner, { state: 'failed', amount: w.amount, bankName: w.bankName, accountNumber: w.accountNumber, accountName: w.accountName, balance: owner.walletBalance });
        }
      }
    }
  } catch (err) {
    console.error('Flutterwave webhook error:', err.message);
  }
});

// ---- Asbify: set this URL as the webhook in the Asbify dashboard: <API_PUBLIC_URL>/api/webhooks/asbify ----
// Permanent accounts also send it automatically (we give it when creating each account).
router.post('/asbify', async (req, res) => {
  if (!asbify.validWebhook(req.headers)) {
    logEvent({ category: 'payment', level: 'error', action: 'webhook.rejected', message: 'Asbify webhook rejected: x-wiaxy-signature missing or not the MD5 of ASBIFY_SECRET_KEY', req, meta: { headers: Object.keys(req.headers || {}), event: req.body?.event, type: req.body?.data?.type, amount: req.body?.data?.amount, reference: req.body?.data?.reference } });
    alertAdmin({ key: 'asbify-webhook-rejected', level: 'critical', title: 'An Asbify webhook was rejected', message: 'Someone called your Asbify webhook with a wrong or missing signature. If you just changed your Asbify secret key, update ASBIFY_SECRET_KEY on the server. Otherwise this could be someone probing your site.', rows: [['IP address', String(req.ip || '')]], throttleMs: 60 * 60 * 1000 });
    return res.status(401).json({ status: false });
  }
  res.status(200).json({ status: true });

  // Every notice is written to Admin -> Activity log (category: payment), so a transfer that
  // didn't reach a wallet can always be traced.
  const event = String(req.body?.event || '');
  const data = req.body?.data || {};
  const type = String(data.type || '').toUpperCase();
  const summary = `event ${event || '(none)'}, type ${type || '(none)'}, amount ${data.amount ?? '?'}, reference ${data.reference || '?'}, account ${data.account?.account_number || data.merchant_reference || '?'}`;
  const record = (level, action, message) => logEvent({ category: 'payment', level, action, message, meta: { body: req.body } });

  try {
    if (!/PAYMENT/i.test(event)) {
      record('warn', 'webhook.asbify.ignored', `Asbify notice ignored (not a payment): ${summary}`);
      return;
    }
    const isCheckout = type.includes('CHECKOUT');
    const isReserved = type.includes('RESERVED') || (!isCheckout && /^EDH-/.test(String(data.merchant_reference || '')));

    if (isCheckout && data.merchant_reference) {
      const r = await settleFunding(String(data.merchant_reference)); // re-checks with Asbify before crediting
      record('info', 'webhook.asbify.checkout', `Asbify checkout notice: ${r.state} (${summary})`);
      return;
    }
    if (isReserved) {
      const r = await creditReservedDeposit(data);
      if (r.state === 'credited') record('info', 'webhook.asbify.deposit', `Asbify deposit credited to ${r.email}: ₦${r.credit} (${summary})`);
      else if (r.state === 'duplicate') record('info', 'webhook.asbify.duplicate', `Asbify notice repeated, already credited as ${r.reference} (${summary})`);
      else {
        record('error', 'reserved.ignored', `Asbify deposit NOT credited: ${r.reason} (${summary})`);
        alertAdmin({ key: `reserved-ignored-${data.reference}`, level: 'warning', title: 'A bank transfer could not be matched to a customer', message: `Asbify reported a deposit we could not credit (${r.reason}). Check it in your Asbify dashboard and credit the customer with Admin -> Users -> Adjust wallet if it is genuine.`, rows: [['Amount', String(data.amount)], ['Account', String(data.account?.account_number || '')], ['Asbify reference', String(data.reference || '')]] });
      }
      return;
    }
    record('warn', 'webhook.asbify.ignored', `Asbify notice ignored (unknown type): ${summary}`);
    alertAdmin({ key: `asbify-unknown-${type}`, level: 'warning', title: 'Asbify sent a notice the site did not understand', message: 'A payment notice from Asbify had a type the site does not handle, so nothing was credited. Open Admin -> Activity log and send the entry to your developer.', rows: [['Type', type || '(none)'], ['Amount', String(data.amount ?? '')]], throttleMs: 60 * 60 * 1000 });
  } catch (err) {
    console.error('Asbify webhook error:', err.message);
    record('error', 'webhook.asbify.error', `Asbify notice failed: ${err.message} (${summary})`);
  }
});

module.exports = router;
