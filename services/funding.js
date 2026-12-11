// Settles a payment made through Flutterwave. Used by BOTH the browser "verify" call
// and the Flutterwave webhook, so a payment is credited exactly once even if both
// arrive at the same moment (or the customer closes the tab after paying).
//
// A payment can be a plain wallet top-up, or a payment for one specific order
// ("pay with Flutterwave" at checkout). For the second kind the wallet is credited
// with the amount paid and the order then runs straight away.

const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const Funding = require('../models/Funding');
const Transaction = require('../models/Transaction');
const { executePurchase } = require('./orders');
const { logEvent } = require('../utils/log');
const { notifyPayment } = require('./notify');

// Runs the order attached to a payment, once. Returns a small result object or null.
async function fulfilOrder(funding) {
  if (!funding.order) return null;
  if (funding.orderStatus === 'done') return funding.orderResult;
  if (funding.orderStatus === 'processing') return { state: 'pending', message: 'Your order is being processed.' };

  const claimed = await Funding.findOneAndUpdate(
    { reference: funding.reference, orderStatus: 'queued' },
    { orderStatus: 'processing' },
    { new: true }
  );
  if (!claimed) return null;

  const o = claimed.order;
  const r = await executePurchase({
    userId: claimed.userId,
    kind: o.kind,
    price: o.price,
    description: o.description,
    payload: o.payload,
    via: claimed.gateway || 'flutterwave'
  });

  const result = {
    state: r.state,
    message: r.state === 'failed'
      ? `${r.body.error || 'The order could not be completed.'} Your payment was added to your wallet balance.`
      : r.body.message,
    reference: r.body.reference || null,
    token: r.body.token || null,
    cards: r.body.cards || null,
    description: o.description,
    amount: o.price
  };
  await Funding.updateOne({ reference: claimed.reference }, { orderStatus: 'done', orderResult: result });
  return result;
}

// Returns { state: 'success' | 'pending' | 'failed' | 'not-found', alreadyCredited?, order? }
async function settleFunding(reference) {
  const funding = await Funding.findOne({ reference });
  if (!funding) return { state: 'not-found' };

  if (funding.status === 'success') {
    // Paid earlier. If its order never finished (e.g. the server restarted), finish it now.
    const order = funding.order ? await fulfilOrder(funding) : null;
    return { state: 'success', alreadyCredited: true, funding, order };
  }

  // Manual notices are approved by an admin and permanent-account deposits are credited by
  // the webhook: neither is checked with a gateway here.
  if (funding.gateway === 'manual' || funding.gateway === 'reserved') {
    return { state: funding.status === 'failed' ? 'failed' : 'pending', funding };
  }

  // Required here (not at the top) because services/payments.js needs this file's neighbours first.
  const result = await require('./payments').verifyWithGateway(funding);

  if (result.state === 'failed') {
    const flipped = await Funding.findOneAndUpdate({ reference, status: { $nin: ['success', 'failed'] } }, { status: 'failed' });
    if (flipped) {
      const owner = await User.findOne({ id: funding.userId });
      if (owner) notifyPayment(owner, { state: 'failed', amount: funding.amount, reference });
    }
    logEvent({ category: 'payment', level: 'warn', action: 'payment.failed', message: `Payment ${reference} failed or amount did not match`, user: { id: funding.userId }, meta: { reference, amount: funding.amount, gateway: funding.gateway || 'flutterwave', response: result.raw } });
    return { state: 'failed', funding };
  }
  if (result.state !== 'success') {
    if (result.underpaid || result.partial) {
      logEvent({ category: 'payment', level: 'warn', action: 'payment.partial', message: `Payment ${reference}: the customer paid less than ${funding.amount}. Not credited; check it in the Asbify dashboard.`, user: { id: funding.userId }, meta: { reference, response: result.raw } });
    }
    return { state: 'pending', funding, partial: !!(result.underpaid || result.partial) };
  }

  // Atomically claim the credit: only one caller can flip it to success.
  const claimed = await Funding.findOneAndUpdate(
    { reference, status: { $ne: 'success' } },
    { status: 'success' },
    { new: true }
  );
  if (!claimed) return { state: 'success', alreadyCredited: true, funding, order: funding.order ? await fulfilOrder(await Funding.findOne({ reference })) : null };

  const credited = await User.findOneAndUpdate({ id: claimed.userId }, { $inc: { walletBalance: Number(claimed.amount) } }, { new: true });
  await Transaction.create({
    id: uuidv4(),
    userId: claimed.userId,
    type: 'wallet-funding',
    description: claimed.order ? `Payment for ${claimed.order.description}` : `Wallet funding (${claimed.gateway === 'asbify' ? 'bank transfer' : 'Flutterwave'})`,
    amount: Number(claimed.amount),
    status: 'success',
    reference: claimed.reference
  });
  logEvent({ category: 'payment', action: 'payment.success', message: `Payment of ${claimed.amount} confirmed (${reference})`, user: { id: claimed.userId, email: credited?.email }, meta: { reference, amount: claimed.amount, forOrder: !!claimed.order } });

  // A plain top-up gets a "wallet funded" email. A payment for an order gets that order's own email instead.
  if (!claimed.order && credited) notifyPayment(credited, { state: 'success', amount: claimed.amount, reference, balance: credited.walletBalance });

  const order = claimed.order ? await fulfilOrder(claimed) : null;
  return { state: 'success', funding: claimed, order };
}

// A transfer into a customer's permanent Asbify account (from the webhook).
// Credited once per Asbify transaction reference. Returns { state, reason? }.
async function creditReservedDeposit(data, { source = 'webhook', actor = null } = {}) {
  const { getSettings, reservedFee } = require('../models/Settings');
  const { round2 } = require('../utils/helpers');

  const txRef = String(data.reference || '').trim();
  const amount = round2(Number(String(data.amount ?? '').replace(/,/g, '')));
  const accountRef = String(data.merchant_reference || '').trim();
  const accountNumber = String(data.account?.account_number || '').trim();
  if (!txRef || !Number.isFinite(amount) || amount <= 0) return { state: 'ignored', reason: 'the notice has no reference or amount' };

  // The account must be one we created, and the reference and account number must agree.
  const user = await User.findOne(accountRef ? { 'reservedAccounts.reference': accountRef } : { 'reservedAccounts.accountNumber': accountNumber });
  const account = user && user.reservedAccounts.find((a) => (accountRef ? a.reference === accountRef : a.accountNumber === accountNumber));
  if (!account || (accountNumber && account.accountNumber !== accountNumber)) return { state: 'ignored', reason: accountRef || accountNumber ? `no customer has this account (${accountRef || accountNumber})` : 'no account number in the notice' };

  const fee = reservedFee(await getSettings());
  let charge = round2((amount * fee.percent) / 100 + fee.flat);
  if (fee.cap > 0) charge = Math.min(charge, fee.cap);
  charge = Math.min(Math.max(charge, 0), amount);
  const credit = round2(amount - charge);
  const payer = [data.payer?.first_name, data.payer?.last_name].map((x) => String(x || '').trim()).filter(Boolean).join(' ');

  // One record per Asbify transaction: a repeated notice for the same transfer is a no-op.
  // Asbify's docs say data.reference is unique per transfer. In case it is ever reused,
  // a notice whose Asbify ref, amount or time differs from the stored one is treated as a new transfer.
  const asbRef = String(data.aspfiy_ref || data.asbify_ref || '').trim();
  const at = String(data.created_at || '').trim();
  const meta = { bank: account.bank, accountNumber: account.accountNumber, payer, payerAccount: data.payer?.account_number || '', fee: charge, asbifyRef: asbRef, txRef, createdAt: at };
  let reference = `ASBR-${txRef}`;
  const existing = await Funding.findOne({ reference });
  if (existing) {
    const em = existing.meta || {};
    const sameTransfer = Number(existing.amount) === amount && (!asbRef || !em.asbifyRef || em.asbifyRef === asbRef) && (!at || !em.createdAt || em.createdAt === at);
    if (sameTransfer) return { state: 'duplicate', reference, userId: user.id };
    reference = `ASBR-${txRef}-${(asbRef || at || String(amount)).replace(/[^\w-]/g, '').slice(0, 40)}`;
  }
  try {
    await Funding.create({ id: uuidv4(), userId: user.id, reference, amount, amountCredited: credit, status: 'success', gateway: 'reserved', meta: { ...meta, source, recordedBy: actor } });
  } catch (err) {
    if (err.code === 11000) return { state: 'duplicate', reference };
    throw err;
  }

  const credited = await User.findOneAndUpdate({ id: user.id }, { $inc: { walletBalance: credit } }, { new: true });
  await Transaction.create({
    id: uuidv4(),
    userId: user.id,
    type: 'wallet-funding',
    description: `Bank transfer to your ${account.bankName} account${payer ? ` from ${payer}` : ''}${charge > 0 ? ` (fee ₦${charge.toLocaleString('en-NG')})` : ''}`,
    amount: credit,
    status: 'success',
    reference,
    meta: { via: 'reserved', received: amount, fee: charge, source }
  });
  logEvent({ category: 'payment', action: 'reserved.deposit', message: `₦${amount} received in ${account.bankName} ${account.accountNumber}; credited ₦${credit}`, user: { id: user.id, email: user.email }, meta: { reference, payer } });
  if (credited) notifyPayment(credited, { state: 'success', amount: credit, reference, balance: credited.walletBalance });
  return { state: 'credited', credit, reference, email: user.email, userId: user.id };
}

// Rechecks online payments that are still pending, in case the customer closed the payment
// screen and the gateway's notice was missed (for example while the server was asleep).
// Runs every 2 minutes from server.js. Only the last 2 days, oldest first, a few at a time.
let sweeping = false;
async function settlePendingFundings() {
  if (sweeping) return;
  sweeping = true;
  try {
    const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const list = await Funding.find({ status: 'pending', gateway: { $in: ['asbify', 'flutterwave'] }, createdAt: { $gte: since } }).sort({ createdAt: 1 }).limit(25);
    for (const f of list) {
      // Give the customer's own payment screen the first minute.
      if (Date.now() - new Date(f.createdAt).getTime() < 60 * 1000) continue;
      const r = await settleFunding(f.reference).catch((e) => ({ state: 'error', error: e.message }));
      if (r.state === 'success') logEvent({ category: 'payment', action: 'payment.recovered', message: `Pending payment ${f.reference} confirmed by the background check and credited`, user: { id: f.userId }, meta: { amount: f.amount, gateway: f.gateway } });
    }
  } finally {
    sweeping = false;
  }
}

module.exports = { settleFunding, creditReservedDeposit, settlePendingFundings };
