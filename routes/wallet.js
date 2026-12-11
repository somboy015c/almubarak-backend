const express = require('express');
const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const Funding = require('../models/Funding');
const { requireAuth } = require('../middleware/auth');
const { requireService } = require('../middleware/services');
const { publicUser, generateRef } = require('../utils/helpers');
const { getSettings, isServiceOn, paymentMethods, reservedBanks, manualFunding, reservedFee, RESERVED_BANKS } = require('../models/Settings');
const { settleFunding } = require('../services/funding');
const { startGatewayPayment } = require('../services/payments');
const asbify = require('../services/asbify');
const { logEvent } = require('../utils/log');
const { alertAdmin, money } = require('../services/notify');

const router = express.Router();

const MAX_FUNDING = 1000000;

// Creates any missing permanent accounts for the banks that are switched on.
// Runs one bank at a time; a bank that failed is retried at most every 10 minutes.
const RETRY_FAILED_MS = 10 * 60 * 1000;
const creating = new Map(); // userId -> promise (stops double creation when the page loads twice)

async function ensureReservedAccounts(userId, banks) {
  if (creating.has(userId)) return creating.get(userId);
  const job = (async () => {
    let user = await User.findOne({ id: userId });
    const have = new Set((user.reservedAccounts || []).map((a) => a.bank));
    const errors = { ...(user.reservedAccountErrors || {}) };
    for (const bank of banks) {
      if (have.has(bank)) continue;
      const last = errors[bank];
      if (last && Date.now() - new Date(last.at).getTime() < RETRY_FAILED_MS) continue;
      const r = await asbify.reserveAccount(bank, user);
      if (r.ok) {
        await User.updateOne({ id: userId, 'reservedAccounts.bank': { $ne: bank } }, { $push: { reservedAccounts: r.account } });
        delete errors[bank];
        logEvent({ category: 'payment', action: 'reserved.created', message: `${r.account.bankName} account ${r.account.accountNumber} created for ${user.email}`, user: { id: user.id, email: user.email } });
      } else {
        errors[bank] = { message: r.message, at: new Date() };
        logEvent({ category: 'payment', level: 'warn', action: 'reserved.failed', message: `Could not create a ${bank} account for ${user.email}: ${r.message}`, user: { id: user.id, email: user.email } });
      }
    }
    await User.updateOne({ id: userId }, { $set: { reservedAccountErrors: Object.keys(errors).length ? errors : null } });
    return User.findOne({ id: userId });
  })().finally(() => creating.delete(userId));
  creating.set(userId, job);
  return job;
}

// Everything the Fund screen needs: which methods are on, the customer's permanent
// accounts (created the first time they are needed) and the manual funding details.
router.get('/options', requireAuth, async (req, res) => {
  const s = await getSettings();
  const fundingOn = isServiceOn(s, 'funding');
  const pm = paymentMethods(s);
  const banks = Object.entries(reservedBanks(s)).filter(([, on]) => on).map(([b]) => b);

  let reserved = null;
  if (fundingOn && pm.reserved && banks.length) {
    let user = req.user;
    const missing = banks.filter((b) => !(user.reservedAccounts || []).some((a) => a.bank === b));
    if (missing.length) user = await ensureReservedAccounts(user.id, banks);
    const fee = reservedFee(s);
    reserved = {
      accounts: (user.reservedAccounts || []).filter((a) => banks.includes(a.bank)).map((a) => ({ bank: a.bank, bankName: a.bankName || RESERVED_BANKS[a.bank], accountNumber: a.accountNumber, accountName: a.accountName })),
      pending: banks.filter((b) => !(user.reservedAccounts || []).some((a) => a.bank === b)).map((b) => RESERVED_BANKS[b]),
      fee
    };
  }

  const mf = manualFunding(s);
  res.json({
    funding: fundingOn,
    online: fundingOn ? ['asbify', 'flutterwave'].filter((g) => pm[g]) : [],
    reserved,
    manual: fundingOn && pm.manual
      ? {
        accounts: mf.accounts.filter((a) => a.on !== false).map((a) => ({ id: a.id, bankName: a.bankName, accountName: a.accountName, accountNumber: a.accountNumber })),
        instructions: mf.instructions,
        feeNote: mf.feeNote,
        whatsapp: mf.whatsapp,
        minAmount: Number(mf.minAmount) || 100
      }
      : null
  });
});

router.post('/fund/initialize', requireAuth, requireService('funding'), async (req, res) => {
  const amount = Number(req.body.amount);
  if (!amount || amount < 100) return res.status(400).json({ error: 'Enter an amount of at least ₦100.' });
  if (amount > MAX_FUNDING) return res.status(400).json({ error: 'Maximum single funding is ₦1,000,000.' });

  const out = await startGatewayPayment({ gateway: req.body.gateway, user: req.user, amount });
  res.status(out.status).json(out.body);
});

// Called by the payment screen after paying, or when the customer comes back from a
// payment page. The gateway webhook credits the wallet independently as a backup.
router.post('/fund/verify', requireAuth, async (req, res) => {
  const { reference } = req.body;
  if (!reference) return res.status(400).json({ error: 'A payment reference is required.' });

  const funding = await Funding.findOne({ reference });
  if (!funding) return res.status(404).json({ error: 'We could not find that payment.' });
  if (funding.userId !== req.user.id) return res.status(403).json({ error: 'This payment does not belong to your account.' });

  const result = await settleFunding(reference);
  const user = await User.findOne({ id: req.user.id });

  if (result.state === 'success') {
    return res.json({
      message: result.order ? (result.order.message || 'Payment received.') : result.alreadyCredited ? 'Payment already credited.' : 'Wallet funded successfully.',
      state: 'success',
      order: result.order || null,
      user: publicUser(user)
    });
  }
  if (result.state === 'pending') {
    return res.status(202).json({
      message: result.partial
        ? 'We received less than the amount due, so your wallet has not been credited yet. Please contact support.'
        : 'We have not received confirmation of this payment yet. If you paid, your wallet will be credited automatically within a few minutes.',
      state: 'pending',
      partial: !!result.partial,
      user: publicUser(user)
    });
  }
  return res.status(402).json({ error: 'This payment was not successful, so your wallet was not credited.', state: 'failed' });
});

// ---- Manual funding: the customer pays into your bank account, then tells you here ----
router.post('/fund/manual', requireAuth, requireService('funding'), async (req, res) => {
  const s = await getSettings();
  if (!paymentMethods(s).manual) return res.status(503).json({ error: 'Manual funding is currently unavailable.', code: 'SERVICE_DISABLED' });
  const mf = manualFunding(s);

  const amount = Math.round(Number(req.body.amount) * 100) / 100;
  const min = Number(mf.minAmount) || 100;
  if (!amount || amount < min) return res.status(400).json({ error: `Enter the amount you sent (at least ${money(min)}).` });
  if (amount > MAX_FUNDING) return res.status(400).json({ error: 'For more than ₦1,000,000, please contact support.' });
  const senderName = String(req.body.senderName || '').trim().slice(0, 100);
  if (senderName.length < 3) return res.status(400).json({ error: 'Enter the name on the account you sent the money from.' });
  const to = mf.accounts.find((a) => a.id === req.body.accountId && a.on !== false);
  if (!to) return res.status(400).json({ error: 'Choose the account you paid into.' });

  const open = await Funding.countDocuments({ userId: req.user.id, gateway: 'manual', status: 'pending' });
  if (open >= 3) return res.status(429).json({ error: 'You already have 3 notices waiting for approval. Please wait for them to be checked.' });

  const funding = await Funding.create({
    id: uuidv4(),
    userId: req.user.id,
    reference: generateRef('MAN'),
    amount,
    status: 'pending',
    gateway: 'manual',
    senderName,
    toAccount: { id: to.id, bankName: to.bankName, accountName: to.accountName, accountNumber: to.accountNumber }
  });

  logEvent({ category: 'payment', action: 'manual.notice', message: `Manual funding notice: ${money(amount)} from ${senderName} to ${to.bankName}`, user: { id: req.user.id, email: req.user.email }, meta: { reference: funding.reference } });
  alertAdmin({
    level: 'info',
    title: 'New manual funding notice',
    message: `${req.user.fullName || req.user.email} says they sent ${money(amount)}. Check your ${to.bankName} account, then approve or reject it in the admin panel under Manual funding.`,
    rows: [['Customer', `${req.user.fullName || ''} (${req.user.email})`], ['Amount', money(amount)], ['Sent from (name)', senderName], ['Paid into', `${to.bankName} ${to.accountNumber}`], ['Reference', funding.reference]]
  });

  res.status(201).json({ message: 'Notice sent. Your wallet will be credited once we confirm the payment.', notice: noticeOut(funding) });
});

const noticeOut = (f) => ({
  reference: f.reference, amount: f.amount, amountCredited: f.amountCredited, status: f.status, senderName: f.senderName,
  bankName: f.toAccount?.bankName || '', adminNote: f.adminNote || '', createdAt: f.createdAt, reviewedAt: f.reviewedAt
});

router.get('/fund/manual', requireAuth, async (req, res) => {
  const list = await Funding.find({ userId: req.user.id, gateway: 'manual' }).sort({ createdAt: -1 }).limit(20);
  res.json({ notices: list.map(noticeOut) });
});

// The refresh button on the wallet card: rechecks this customer's online payments that are
// still pending (last 2 days) with the gateway, then returns the up-to-date balance.
const lastRefresh = new Map(); // userId -> time, so the button can't be used to hammer the gateways
router.post('/refresh', requireAuth, async (req, res) => {
  const now = Date.now();
  let credited = 0;
  let pending = 0;
  if (now - (lastRefresh.get(req.user.id) || 0) > 10 * 1000) {
    lastRefresh.set(req.user.id, now);
    const since = new Date(now - 48 * 60 * 60 * 1000);
    const list = await Funding.find({ userId: req.user.id, status: 'pending', gateway: { $in: ['asbify', 'flutterwave'] }, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(10);
    for (const f of list) {
      const r = await settleFunding(f.reference).catch(() => ({ state: 'pending' }));
      if (r.state === 'success') credited += 1;
      else if (r.state === 'pending') pending += 1;
    }
  } else {
    pending = await Funding.countDocuments({ userId: req.user.id, status: 'pending', gateway: { $in: ['asbify', 'flutterwave'] }, createdAt: { $gte: new Date(now - 48 * 60 * 60 * 1000) } });
  }
  const user = await User.findOne({ id: req.user.id });
  res.json({ user: publicUser(user), credited, pending });
});

router.get('/balance', requireAuth, (req, res) => {
  res.json({ walletBalance: req.user.walletBalance });
});

module.exports = router;
