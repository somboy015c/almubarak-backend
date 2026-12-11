const express = require('express');
const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const AirtimeToCash = require('../models/AirtimeToCash');
const Log = require('../models/Log');
const { getOrCreatePricing, Pricing, planPrice, planKey, PLAN_KINDS } = require('../models/Pricing');
const { Settings, getSettings, clearSettingsCache, SERVICES, PAYMENT_METHODS, RESERVED_BANKS, paymentMethods, reservedBanks, manualFunding, reservedFee } = require('../models/Settings');
const { notifyPayment } = require('../services/notify');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { publicUser, round2, applyMarkup } = require('../utils/helpers');
const { logEvent } = require('../utils/log');
const { frontendUrl } = require('../utils/urls');
const provider = require('../services/arrifqubundle');
const Announcement = require('../models/Announcement');
const Notification = require('../models/Notification');
const { sendBrandedMany } = require('../services/email');
const Funding = require('../models/Funding');
const { settleFunding } = require('../services/funding');
const { notifyWalletAdjust, notifyAccountStatus, notifyWithdrawal, notifyA2C, alertAdmin, money } = require('../services/notify');

const router = express.Router();
router.use(requireAuth, requireAdmin);

const SERVICE_TYPES = ['airtime', 'data', 'electricity', 'cable', 'exam'];
const NETWORKS = ['mtn', 'glo', 'airtel', '9mobile'];
const CABLES = ['dstv', 'gotv', 'startimes'];
const SERVICE_LABELS = {
  airtime: 'Airtime', data: 'Data', electricity: 'Electricity', cable: 'Cable TV', exam: 'Exam PINs',
  funding: 'Wallet funding and online payments (every method)', transfer: 'Wallet transfers', withdrawal: 'Withdrawals (paid manually)',
  'airtime-to-cash': 'Airtime to cash (manual review)', 'airtime-to-cash-auto': 'Airtime to cash: automatic verification'
};

const actorOf = (req) => ({ id: req.user.id, email: req.user.email });
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function paging(req, def = 25) {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || def, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
}

function dateRange(req, field = 'createdAt') {
  const out = {};
  if (req.query.from) {
    const d = new Date(req.query.from);
    if (!Number.isNaN(d.getTime())) out.$gte = d;
  }
  if (req.query.to) {
    const d = new Date(req.query.to);
    if (!Number.isNaN(d.getTime())) { d.setHours(23, 59, 59, 999); out.$lte = d; }
  }
  return Object.keys(out).length ? { [field]: out } : {};
}

function csvCell(v) {
  const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}
function sendCsv(res, filename, header, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send([header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n'));
}

// ============================================================ Overview ============
router.get('/stats', async (req, res) => {
  const now = Date.now();
  const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
  const d7 = new Date(now - 7 * 864e5);
  const d14 = new Date(now - 14 * 864e5);
  const d30 = new Date(now - 30 * 864e5);
  const d1 = new Date(now - 864e5);

  const salesFor = (since) =>
    Transaction.aggregate([
      { $match: { type: { $in: SERVICE_TYPES }, status: 'success', createdAt: { $gte: since } } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          sales: { $sum: '$amount' },
          // Profit is only counted for orders where the provider's charge was recorded.
          knownSales: { $sum: { $cond: [{ $gt: [{ $ifNull: ['$meta.providerCost', 0] }, 0] }, '$amount', 0] } },
          knownCost: { $sum: { $ifNull: ['$meta.providerCost', 0] } }
        }
      }
    ]);

  const [
    totalUsers, newUsers7, floatAgg, today, week, month, byService, daily,
    pendingOrders, pendingWithdrawals, pendingA2C, failed24h, totalTransactions
  ] = await Promise.all([
    User.countDocuments(),
    User.countDocuments({ createdAt: { $gte: d7 } }),
    User.aggregate([{ $group: { _id: null, total: { $sum: '$walletBalance' } } }]),
    salesFor(startToday), salesFor(d7), salesFor(d30),
    Transaction.aggregate([
      { $match: { type: { $in: SERVICE_TYPES }, status: 'success', createdAt: { $gte: d30 } } },
      { $group: { _id: '$type', count: { $sum: 1 }, sales: { $sum: '$amount' } } }
    ]),
    Transaction.aggregate([
      { $match: { type: { $in: SERVICE_TYPES }, status: 'success', createdAt: { $gte: d14 } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Africa/Lagos' } }, count: { $sum: 1 }, sales: { $sum: '$amount' } } },
      { $sort: { _id: 1 } }
    ]),
    Transaction.countDocuments({ status: 'pending', type: { $in: SERVICE_TYPES } }),
    Withdrawal.countDocuments({ status: { $in: ['pending', 'processing'] } }),
    AirtimeToCash.countDocuments({ status: 'pending' }),
    Transaction.countDocuments({ status: 'failed', type: { $in: SERVICE_TYPES }, createdAt: { $gte: d1 } }),
    Transaction.countDocuments()
  ]);

  const pack = (a) => {
    const r = a[0] || { count: 0, sales: 0, knownSales: 0, knownCost: 0 };
    return { orders: r.count, sales: round2(r.sales), profit: round2(r.knownSales - r.knownCost), profitCoverage: r.sales ? Math.round((r.knownSales / r.sales) * 100) : 100 };
  };

  res.json({
    totalUsers,
    newUsers7d: newUsers7,
    totalTransactions,
    walletFloat: round2(floatAgg[0]?.total || 0),
    today: pack(today), week: pack(week), month: pack(month),
    byService: byService.map((r) => ({ type: r._id, orders: r.count, sales: round2(r.sales) })).sort((a, b) => b.sales - a.sales),
    daily: daily.map((r) => ({ date: r._id, orders: r.count, sales: round2(r.sales) })),
    attention: { pendingOrders, pendingWithdrawals, pendingA2C, failedOrders24h: failed24h }
  });
});

// Live provider wallet balance (the money that actually pays for airtime/data/etc.)
router.get('/provider-balance', async (req, res) => {
  const result = await provider.getBalance();
  const threshold = Number(process.env.PROVIDER_LOW_BALANCE_ALERT || 10000);
  if (!result.ok) {
    return res.status(502).json({ error: result.message || 'Could not fetch the provider balance.' });
  }
  res.json({
    provider: 'Arrifqubundle',
    balance: result.balance,
    mock: !!result.mock,
    threshold,
    low: result.balance < threshold,
    dashboardUrl: 'https://www.arrifqubundle.com/',
    checkedAt: new Date().toISOString()
  });
});

// Forget remembered prices and read the supplier's current lists again. Use it after the supplier changes your
// account (for example moving it to the API plan) or changes its prices.
router.post('/provider/refresh', async (req, res) => {
  try {
    const r = await provider.refreshCatalogue();
    logEvent({ category: 'admin', action: 'provider.refresh', message: `Prices refreshed from the supplier (${r.plans} data plans, account type ${r.accountType})`, actor: actorOf(req), meta: r });
    res.json({
      message: r.mock ? 'Mock mode: nothing to refresh.' : `Refreshed. The supplier reports your account type as "${r.accountType || 'unknown'}" and ${r.plans} data plans. Prices are read from the ${r.priceField}.${r.pageError ? ` Warning: ${r.pageError}` : ''}`,
      ...r
    });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach the supplier to refresh. Please try again.' });
  }
});

// What the provider actually returns (IDs, plans, balance) with personal data hidden.
router.get('/provider-check', async (req, res) => {
  res.json(await provider.diagnostics());
});

// Is everything configured? (true/false only. Secrets are never shown.)
router.get('/system', async (req, res) => {
  const live = process.env.PROVIDER_MODE === 'live';
  const raw = process.env.FRONTEND_URL || '';
  const api = (process.env.API_PUBLIC_URL || '').replace(/\/+$/, '');
  const checks = [
    { label: 'Mode', value: live ? 'LIVE (real money)' : 'MOCK (nothing real)', ok: live },
    { label: 'Provider API key (ARRIFQU_API_KEY)', value: process.env.ARRIFQU_API_KEY ? 'set' : 'missing', ok: !!process.env.ARRIFQU_API_KEY },
    { label: 'Email (RESEND_API_KEY)', value: process.env.RESEND_API_KEY ? 'set' : 'missing: emails are only printed in the server log', ok: !!process.env.RESEND_API_KEY },
    { label: 'Flutterwave secret key', value: process.env.FLW_SECRET_KEY ? 'set' : 'missing', ok: !!process.env.FLW_SECRET_KEY },
    { label: 'Flutterwave webhook secret hash', value: process.env.FLW_SECRET_HASH ? 'set' : 'missing: payments will not auto-credit', ok: !!process.env.FLW_SECRET_HASH },
    { label: 'JWT secret strength', value: (process.env.JWT_SECRET || '').length >= 32 ? 'ok' : 'too short, use 32+ random characters', ok: (process.env.JWT_SECRET || '').length >= 32 },
    { label: 'Website address used in emails (FRONTEND_URL)', value: frontendUrl() + (/[,\s]/.test(raw.trim()) ? '  FIX: the FRONTEND_URL setting contains more than one address. Edit it in your hosting settings so it holds only https://elmubarak.com.ng (no comma, no spaces), save, and let the server restart.' : ''), ok: !/[,\s]/.test(raw.trim()) && /^https:\/\//.test(frontendUrl()) },
    { label: 'Flutterwave webhook URL to paste in Flutterwave', value: api ? `${api}/api/webhooks/flutterwave` : 'set API_PUBLIC_URL first', ok: !!api }
  ];
  res.json({ checks });
});

// ============================================================ Transactions ========
async function transactionFilter(req) {
  const filter = { ...dateRange(req) };
  const { type, status, q } = req.query;
  if (type === 'services') filter.type = { $in: SERVICE_TYPES };
  else if (type) filter.type = type;
  if (status) filter.status = status;
  if (q) {
    const rx = new RegExp(esc(String(q).trim()), 'i');
    const users = await User.find({ $or: [{ email: rx }, { fullName: rx }, { phone: rx }] }).select('id').limit(200);
    filter.$or = [{ description: rx }, { reference: rx }, { id: String(q).trim() }, { userId: { $in: users.map((u) => u.id) } }];
  }
  return filter;
}

async function withUsers(transactions) {
  const ids = [...new Set(transactions.map((t) => t.userId))];
  const users = await User.find({ id: { $in: ids } }).select('id fullName email phone');
  const map = Object.fromEntries(users.map((u) => [u.id, u]));
  return transactions.map((t) => {
    const o = t.toObject ? t.toObject() : t;
    const u = map[o.userId];
    return { ...o, userName: u ? u.fullName : 'Unknown user', userEmail: u ? u.email : '', userPhone: u ? u.phone : '' };
  });
}

router.get('/transactions', async (req, res) => {
  const { page, limit, skip } = paging(req);
  const filter = await transactionFilter(req);
  const [total, rows] = await Promise.all([
    Transaction.countDocuments(filter),
    Transaction.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
  ]);
  res.json({ transactions: await withUsers(rows), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.get('/transactions.csv', async (req, res) => {
  const filter = await transactionFilter(req);
  const rows = await withUsers(await Transaction.find(filter).sort({ createdAt: -1 }).limit(5000));
  sendCsv(res, 'transactions.csv',
    ['Date', 'Reference', 'Type', 'Description', 'Amount', 'Status', 'Customer', 'Email', 'Provider cost', 'Paid via'],
    rows.map((t) => [new Date(t.createdAt).toISOString(), t.reference, t.type, t.description, t.amount, t.status, t.userName, t.userEmail, t.meta?.providerCost ?? '', t.meta?.via ?? '']));
});

router.get('/transactions/:id', async (req, res) => {
  const tx = await Transaction.findOne({ id: req.params.id });
  if (!tx) return res.status(404).json({ error: 'Transaction not found.' });
  const [row] = await withUsers([tx]);
  res.json({ transaction: row });
});

// Resolve an order that is stuck "pending" and could not be looked up automatically.
router.post('/transactions/:id/resolve', async (req, res) => {
  const { action } = req.body; // 'success' | 'refund'
  const tx = await Transaction.findOne({ id: req.params.id });
  if (!tx) return res.status(404).json({ error: 'Transaction not found.' });
  if (tx.status !== 'pending') return res.status(400).json({ error: 'This transaction is not pending.' });
  if (!SERVICE_TYPES.includes(tx.type)) return res.status(400).json({ error: 'Only service orders can be resolved here.' });

  if (action === 'success') {
    await Transaction.updateOne({ id: tx.id, status: 'pending' }, { status: 'success' });
    logEvent({ category: 'admin', action: 'order.resolve.success', message: `Marked ${tx.reference} as delivered`, actor: actorOf(req), user: { id: tx.userId }, meta: { transaction: tx.id, amount: tx.amount } });
    return res.json({ message: 'Marked as successful.' });
  }
  if (action === 'refund') {
    const flipped = await Transaction.findOneAndUpdate({ id: tx.id, status: 'pending' }, { status: 'failed' });
    if (flipped) await User.updateOne({ id: tx.userId }, { $inc: { walletBalance: Number(tx.amount) } });
    logEvent({ category: 'admin', action: 'order.resolve.refund', message: `Refunded ${tx.reference}`, actor: actorOf(req), user: { id: tx.userId }, meta: { transaction: tx.id, amount: tx.amount } });
    return res.json({ message: 'Marked as failed and the customer was refunded.' });
  }
  res.status(400).json({ error: 'Choose "success" or "refund".' });
});

// ============================================================ Users ===============
router.get('/users', async (req, res) => {
  const { page, limit, skip } = paging(req, 20);
  const filter = {};
  if (req.query.q) {
    const rx = new RegExp(esc(String(req.query.q).trim()), 'i');
    filter.$or = [{ fullName: rx }, { email: rx }, { phone: rx }];
  }
  if (req.query.status === 'suspended') filter.suspended = true;
  const [total, users] = await Promise.all([
    User.countDocuments(filter),
    User.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
  ]);
  res.json({ users: users.map(publicUser), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.get('/users/:id', async (req, res) => {
  const user = await User.findOne({ id: req.params.id });
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const [recent, orders, spent] = await Promise.all([
    Transaction.find({ userId: user.id }).sort({ createdAt: -1 }).limit(20),
    Transaction.countDocuments({ userId: user.id, type: { $in: SERVICE_TYPES }, status: 'success' }),
    Transaction.aggregate([{ $match: { userId: user.id, type: { $in: SERVICE_TYPES }, status: 'success' } }, { $group: { _id: null, total: { $sum: '$amount' } } }])
  ]);
  res.json({ user: publicUser(user), recent, orders, totalSpent: round2(spent[0]?.total || 0) });
});

// Manually credit or debit a user's wallet (e.g. reversing a failed provider charge)
router.post('/users/:id/wallet-adjust', async (req, res) => {
  const { amount, reason } = req.body;
  const numericAmount = Number(amount);
  if (!numericAmount) return res.status(400).json({ error: 'A non-zero amount is required.' });

  const filter = { id: req.params.id };
  if (numericAmount < 0) filter.walletBalance = { $gte: -numericAmount }; // never push a wallet below zero
  const user = await User.findOneAndUpdate(filter, { $inc: { walletBalance: numericAmount } }, { new: true });
  if (!user) return res.status(numericAmount < 0 ? 400 : 404).json({ error: numericAmount < 0 ? 'User not found or the wallet balance is too low for this debit.' : 'User not found.' });

  await Transaction.create({
    id: uuidv4(),
    userId: req.params.id,
    type: 'admin-adjustment',
    description: reason || 'Manual wallet adjustment by admin',
    amount: numericAmount,
    status: 'success',
    reference: `ADJ-${Date.now()}`
  });
  logEvent({ category: 'admin', level: 'warn', action: 'wallet.adjust', message: `Wallet ${numericAmount > 0 ? 'credited' : 'debited'} ${Math.abs(numericAmount)}: ${reason || 'no reason given'}`, actor: actorOf(req), user: { id: user.id, email: user.email }, meta: { amount: numericAmount, newBalance: user.walletBalance } });

  notifyWalletAdjust(user, { amount: numericAmount, reason, balance: user.walletBalance });
  alertAdmin({ level: 'info', title: `Wallet ${numericAmount > 0 ? 'credited' : 'debited'} by an admin: ${money(Math.abs(numericAmount))}`, message: `${req.user.fullName} changed a customer's wallet by hand. This email is your audit trail.`, rows: [['Admin', req.user.email], ['Customer', user.email], ['Amount', `${numericAmount > 0 ? '+' : '-'}${money(Math.abs(numericAmount))}`], ['Reason', reason || 'none given'], ['New balance', money(user.walletBalance)]] });
  res.json({ message: 'Wallet updated.', user: publicUser(user) });
});

router.post('/users/:id/suspend', async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot suspend your own account.' });
  const suspended = !!req.body.suspended;
  const user = await User.findOneAndUpdate(
    { id: req.params.id },
    { suspended, suspendedReason: suspended ? String(req.body.reason || '').slice(0, 200) : '' },
    { new: true }
  );
  if (!user) return res.status(404).json({ error: 'User not found.' });
  logEvent({ category: 'admin', level: 'warn', action: suspended ? 'user.suspend' : 'user.unsuspend', message: `${suspended ? 'Suspended' : 'Reactivated'} ${user.email}`, actor: actorOf(req), user: { id: user.id, email: user.email }, meta: { reason: req.body.reason || null } });
  notifyAccountStatus(user, suspended, req.body.reason);
  alertAdmin({ level: 'info', title: `Account ${suspended ? 'suspended' : 'reactivated'}: ${user.email}`, message: `${req.user.fullName} ${suspended ? 'suspended' : 'reactivated'} a customer account.`, rows: [['Admin', req.user.email], ['Customer', user.email], ['Reason', req.body.reason || '']] });
  res.json({ message: suspended ? 'Account suspended.' : 'Account reactivated.', user: publicUser(user) });
});

router.post('/users/:id/admin', async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot change your own admin access.' });
  const isAdmin = !!req.body.isAdmin;
  const user = await User.findOneAndUpdate({ id: req.params.id }, { isAdmin }, { new: true });
  if (!user) return res.status(404).json({ error: 'User not found.' });
  logEvent({ category: 'admin', level: 'warn', action: isAdmin ? 'user.make-admin' : 'user.remove-admin', message: `${isAdmin ? 'Granted' : 'Removed'} admin access for ${user.email}`, actor: actorOf(req), user: { id: user.id, email: user.email } });
  alertAdmin({ level: 'warning', title: `Admin access ${isAdmin ? 'GRANTED to' : 'REMOVED from'} ${user.email}`, message: `${req.user.fullName} ${isAdmin ? 'gave full admin access to' : 'removed admin access from'} ${user.email}. If you did not expect this, secure your admin accounts now.`, rows: [['Changed by', req.user.email], ['Account', user.email]] });
  res.json({ message: isAdmin ? 'User is now an admin.' : 'Admin access removed.', user: publicUser(user) });
});

// ============================================================ Withdrawals =========
async function enrich(list) {
  const userIds = [...new Set(list.map((w) => w.userId))];
  const users = await User.find({ id: { $in: userIds } });
  const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
  return list.map((w) => {
    const obj = w.toObject();
    const u = userMap[w.userId];
    obj.userName = u ? u.fullName : 'Unknown user';
    obj.userEmail = u ? u.email : '';
    return obj;
  });
}

router.get('/withdrawals', async (req, res) => {
  res.json({ withdrawals: await enrich(await Withdrawal.find().sort({ createdAt: -1 }).limit(300)) });
});

const OPEN = { $in: ['pending', 'processing'] };
const bankOf = (w) => ({ bankName: w.bankName, accountNumber: w.accountNumber, accountName: w.accountName });

// Step 2 (optional): "I am sending it now". The customer is told it is on its way.
router.post('/withdrawals/:id/processing', async (req, res) => {
  const w = await Withdrawal.findOneAndUpdate(
    { id: req.params.id, status: 'pending' },
    { status: 'processing', updatedAt: new Date(), processedBy: actorOf(req) },
    { new: true }
  );
  if (!w) return res.status(400).json({ error: 'Request not found, or it is no longer waiting.' });
  const owner = await User.findOne({ id: w.userId });
  if (owner) notifyWithdrawal(owner, { state: 'processing', amount: w.amount, ...bankOf(w), balance: owner.walletBalance });
  logEvent({ category: 'admin', action: 'withdrawal.processing', message: `Withdrawal of ${w.amount} marked as processing`, actor: actorOf(req), user: { id: w.userId, email: owner?.email }, meta: { withdrawal: w.id } });
  alertAdmin({ level: 'info', title: `Withdrawal being processed: ${money(w.amount)}`, message: `${req.user.fullName} started paying a withdrawal. The customer has been told it is on its way.`, rows: [['Customer', owner ? owner.email : ''], ['Amount', money(w.amount)], ['By', req.user.email]], button: { text: 'Open withdrawals', url: `${frontendUrl()}/admin.html#withdrawals` } });
  res.json({ message: 'Marked as processing. The customer has been emailed.', withdrawal: w });
});

// Final step: the money has been sent. note = payment reference (shown to the customer).
router.post('/withdrawals/:id/approve', async (req, res) => {
  const note = String(req.body.note || '').slice(0, 200);
  const w = await Withdrawal.findOneAndUpdate(
    { id: req.params.id, status: OPEN },
    { status: 'success', adminNote: note, updatedAt: new Date(), processedBy: actorOf(req) },
    { new: true }
  );
  if (!w) return res.status(400).json({ error: 'Request not found or already settled.' });
  if (w.transactionId) await Transaction.findOneAndUpdate({ id: w.transactionId }, { status: 'success' });
  const owner = await User.findOne({ id: w.userId });
  if (owner) notifyWithdrawal(owner, { state: 'success', amount: w.amount, ...bankOf(w), balance: owner.walletBalance, note });
  logEvent({ category: 'admin', action: 'withdrawal.approve', message: `Withdrawal of ${w.amount} marked paid`, actor: actorOf(req), user: { id: w.userId, email: owner?.email }, meta: { withdrawal: w.id, note } });
  alertAdmin({ level: 'info', title: `Withdrawal paid: ${money(w.amount)}`, message: `${req.user.fullName} marked this withdrawal as paid. The customer has been emailed.`, rows: [['Customer', owner ? owner.email : ''], ['Amount', money(w.amount)], ['Bank', `${w.bankName} ${w.accountNumber}`], ['Reference / note', note], ['Paid by', req.user.email]], button: { text: 'Open withdrawals', url: `${frontendUrl()}/admin.html#withdrawals` } });
  res.json({ message: 'Marked as paid. The customer has been emailed.', withdrawal: w });
});

// Refuse it: the full amount goes back to the customer's wallet. note = the reason (shown to the customer).
router.post('/withdrawals/:id/reject', async (req, res) => {
  const note = String(req.body.note || '').slice(0, 200);
  const w = await Withdrawal.findOneAndUpdate(
    { id: req.params.id, status: OPEN },
    { status: 'failed', adminNote: note || 'Rejected', updatedAt: new Date(), processedBy: actorOf(req) },
    { new: true }
  );
  if (!w) return res.status(400).json({ error: 'Request not found or already settled.' });
  const owner = await User.findOneAndUpdate({ id: w.userId }, { $inc: { walletBalance: Number(w.amount) } }, { new: true }); // refund
  if (w.transactionId) await Transaction.findOneAndUpdate({ id: w.transactionId }, { status: 'failed' });
  if (owner) notifyWithdrawal(owner, { state: 'failed', amount: w.amount, ...bankOf(w), balance: owner.walletBalance, note });
  logEvent({ category: 'admin', level: 'warn', action: 'withdrawal.reject', message: `Withdrawal of ${w.amount} rejected and refunded`, actor: actorOf(req), user: { id: w.userId, email: owner?.email }, meta: { withdrawal: w.id, note } });
  alertAdmin({ level: 'info', title: `Withdrawal rejected: ${money(w.amount)}`, message: `${req.user.fullName} rejected this withdrawal. The money was returned to the customer's wallet and they have been emailed.`, rows: [['Customer', owner ? owner.email : ''], ['Amount', money(w.amount)], ['Reason', note], ['By', req.user.email]], button: { text: 'Open withdrawals', url: `${frontendUrl()}/admin.html#withdrawals` } });
  res.json({ message: 'Rejected and the wallet was refunded. The customer has been emailed.', withdrawal: w });
});

// ============================================================ Airtime to cash =====
router.get('/airtime-to-cash', async (req, res) => {
  res.json({ requests: await enrich(await AirtimeToCash.find().sort({ createdAt: -1 }).limit(300)) });
});

router.post('/airtime-to-cash/:id/approve', async (req, res) => {
  const request = await AirtimeToCash.findOneAndUpdate(
    { id: req.params.id, status: 'pending' },
    { status: 'success', adminNote: req.body.note || 'Verified and credited' },
    { new: true }
  );
  if (!request) return res.status(400).json({ error: 'Request not found or already processed.' });
  const credited = await User.findOneAndUpdate({ id: request.userId }, { $inc: { walletBalance: Number(request.cashValue) } }, { new: true });
  if (request.transactionId) await Transaction.findOneAndUpdate({ id: request.transactionId }, { status: 'success' });
  if (credited) notifyA2C(credited, { state: 'success', network: request.network, amountSent: request.amountSent, cashValue: request.cashValue });
  logEvent({ category: 'admin', action: 'a2c.approve', message: `Airtime-to-cash of ${request.cashValue} credited`, actor: actorOf(req), user: { id: request.userId }, meta: { request: request.id } });
  res.json({ message: 'Request approved and wallet credited.', request });
});

router.post('/airtime-to-cash/:id/reject', async (req, res) => {
  const request = await AirtimeToCash.findOneAndUpdate(
    { id: req.params.id, status: 'pending' },
    { status: 'failed', adminNote: req.body.note || 'Rejected: airtime not received' },
    { new: true }
  );
  if (!request) return res.status(400).json({ error: 'Request not found or already processed.' });
  if (request.transactionId) await Transaction.findOneAndUpdate({ id: request.transactionId }, { status: 'failed' });
  User.findOne({ id: request.userId }).then((u) => u && notifyA2C(u, { state: 'failed', network: request.network, amountSent: request.amountSent, cashValue: request.cashValue, note: req.body.note }));
  logEvent({ category: 'admin', action: 'a2c.reject', message: 'Airtime-to-cash request rejected', actor: actorOf(req), user: { id: request.userId }, meta: { request: request.id, note: req.body.note || null } });
  res.json({ message: 'Request rejected.', request });
});

// ============================================================ Pricing =============
router.get('/pricing', async (req, res) => {
  res.json({ pricing: await getOrCreatePricing() });
});

router.put('/pricing', async (req, res) => {
  await getOrCreatePricing();
  const b = req.body || {};
  const set = {};
  const take = (path, value, { min = 0, max = 1000 } = {}) => {
    if (value === undefined) return;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid value for ${path}.`);
    set[path] = n;
  };
  try {
    take('airtime.markupPercent', b.airtime?.markupPercent, { max: 100 });
    take('data.markupPercent', b.data?.markupPercent, { max: 100 });
    take('electricity.markupPercent', b.electricity?.markupPercent, { max: 100 });
    take('cable.markupPercent', b.cable?.markupPercent, { max: 100 });
    take('exam.flatFee', b.exam?.flatFee, { max: 100000 });
    take('airtimeToCash.ratePercent', b.airtimeToCash?.ratePercent, { min: 1, max: 100 });
    take('withdrawal.minAmount', b.withdrawal?.minAmount, { max: 10000000 });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const updated = await Pricing.findByIdAndUpdate('singleton', { $set: set }, { new: true });
  logEvent({ category: 'admin', action: 'pricing.update', message: 'Pricing changed', actor: actorOf(req), meta: set });
  alertAdmin({ level: 'info', title: 'Pricing was changed', message: `${req.user.fullName} changed your pricing and markup.`, rows: [['Changed by', req.user.email], ...Object.entries(set).map(([k, v]) => [k, String(v)])] });
  res.json({ pricing: updated });
});

// ============================================================ Flutterwave payments ==
// This page reads Flutterwave's OWN transaction list (the same transactions as on Flutterwave's dashboard)
// and every statistic is calculated from those transactions. Our own records are only used to show
// whether each payment has been credited on the website.
const flutterwave = require('../services/flutterwave');
const PAY_TYPE_LABEL = { card: 'Card', account: 'Bank account', banktransfer: 'Bank transfer', ussd: 'USSD', mobilemoney: 'Mobile money', nqr: 'NQR' };
const payTypeLabel = (t) => PAY_TYPE_LABEL[t] || (t ? t : 'Other');
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

function flwRange(req) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : ymd(Date.now());
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : ymd(Date.now() - 6 * 864e5);
  const days = (new Date(to) - new Date(from)) / 864e5;
  if (days < 0) return { error: 'The "From" date must be before the "To" date.' };
  if (days > 92) return { error: 'Choose a range of 92 days or less.' };
  return { from, to };
}

async function loadFlwRows(req) {
  if (process.env.PROVIDER_MODE !== 'live') return { mock: true };
  if (!process.env.FLW_SECRET_KEY) return { error: 'FLW_SECRET_KEY is not set on the server.' };
  const range = flwRange(req);
  if (range.error) return { error: range.error };

  const q = String(req.query.q || '').trim();
  const apiStatus = ['successful', 'failed'].includes(req.query.status) ? req.query.status : '';
  let result;
  try {
    result = await flutterwave.fetchAllTransactions({ from: range.from, to: range.to, status: apiStatus, email: q.includes('@') ? q.toLowerCase() : '' }, { fresh: req.query.refresh === '1' });
  } catch (err) {
    return { error: err.message };
  }

  let rows = result.rows;
  if (req.query.status === 'pending') rows = rows.filter((r) => r.status !== 'successful' && r.status !== 'failed');
  if (req.query.type) rows = rows.filter((r) => r.paymentType === req.query.type);
  if (q && !q.includes('@')) {
    const needle = q.toLowerCase();
    rows = rows.filter((r) => [r.txRef, r.flwRef, r.customerName, r.customerEmail, r.customerPhone, r.narration, String(r.amount)].some((v) => String(v || '').toLowerCase().includes(needle)));
  }
  rows = rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return { rows, range, meta: result };
}

function flwStats(rows) {
  const ok = rows.filter((r) => r.status === 'successful');
  const bad = rows.filter((r) => r.status === 'failed');
  const wait = rows.filter((r) => r.status !== 'successful' && r.status !== 'failed');
  const sum = (list, f = 'amount') => round2(list.reduce((t, r) => t + r[f], 0));
  const methods = {};
  ok.forEach((r) => { const k = payTypeLabel(r.paymentType); methods[k] = methods[k] || { method: k, count: 0, sum: 0 }; methods[k].count += 1; methods[k].sum = round2(methods[k].sum + r.amount); });
  const finished = ok.length + bad.length;
  return {
    total: rows.length,
    successful: { count: ok.length, sum: sum(ok), average: ok.length ? round2(sum(ok) / ok.length) : 0, largest: ok.length ? Math.max(...ok.map((r) => r.amount)) : 0, fees: sum(ok, 'fee') },
    failed: { count: bad.length, sum: sum(bad) },
    pending: { count: wait.length, sum: sum(wait) },
    successRate: finished ? Math.round((ok.length / finished) * 100) : null,
    methods: Object.values(methods).sort((a, b) => b.sum - a.sum)
  };
}

// Is each Flutterwave payment credited on the website?
async function withWebsiteState(rows) {
  const refs = rows.map((r) => r.txRef).filter(Boolean);
  const funds = refs.length ? await Funding.find({ reference: { $in: refs } }) : [];
  const map = Object.fromEntries(funds.map((f) => [f.reference, f]));
  return rows.map((r) => {
    const f = map[r.txRef];
    return { ...r, typeLabel: payTypeLabel(r.paymentType), website: !f ? 'other' : f.status === 'success' ? 'credited' : 'not-credited', forOrder: f && f.order ? f.order.description : '' };
  });
}

router.get('/flutterwave/transactions', async (req, res) => {
  const r = await loadFlwRows(req);
  if (r.mock) return res.json({ mock: true, transactions: [], total: 0, page: 1, pages: 1, stats: flwStats([]), note: 'The website is in MOCK mode, so it is not connected to Flutterwave. Set PROVIDER_MODE=live with your Flutterwave keys.' });
  if (r.error) return res.status(502).json({ error: r.error });

  const { page, limit, skip } = paging(req);
  const pageRows = await withWebsiteState(r.rows.slice(skip, skip + limit));
  const notCredited = r.rows.filter((x) => x.status === 'successful').length
    ? (await withWebsiteState(r.rows.filter((x) => x.status === 'successful'))).filter((x) => x.website === 'not-credited').length : 0;
  const balance = await flutterwave.getNgnBalance();
  res.json({
    transactions: pageRows, total: r.rows.length, page, pages: Math.max(Math.ceil(r.rows.length / limit), 1),
    stats: flwStats(r.rows), range: r.range, notCredited, balance,
    truncated: r.meta.truncated, fetchedAt: r.meta.fetchedAt, totalAtFlutterwave: r.meta.totalAtFlutterwave, fieldsSeen: r.meta.fieldsSeen
  });
});

router.get('/flutterwave/transactions.csv', async (req, res) => {
  const r = await loadFlwRows(req);
  if (r.mock || r.error) return res.status(400).json({ error: r.error || 'Not connected to Flutterwave (mock mode).' });
  const rows = await withWebsiteState(r.rows);
  sendCsv(res, 'flutterwave-transactions.csv', ['Date', 'Reference (tx_ref)', 'Flutterwave ref', 'Customer', 'Email', 'Method', 'Amount', 'Fee', 'Status', 'On website'],
    rows.map((t) => [t.createdAt, t.txRef, t.flwRef, t.customerName, t.customerEmail, t.typeLabel, t.amount, t.fee, t.status, t.website === 'credited' ? 'credited' : t.website === 'not-credited' ? 'NOT credited' : 'not from this website']));
});

// Ask Flutterwave again about one payment made through the website. If it was truly paid, the customer is credited (once) and told.
router.post('/payments/:reference/recheck', async (req, res) => {
  const f = await Funding.findOne({ reference: req.params.reference });
  if (!f) return res.status(404).json({ error: 'This payment was not made through the website, so there is nothing to credit.' });
  const before = f.status;
  const r = await settleFunding(f.reference);
  logEvent({ category: 'admin', action: 'payment.recheck', message: `Re-checked payment ${f.reference}: ${r.state}`, actor: actorOf(req), user: { id: f.userId }, meta: { before, after: r.state } });
  const gw = f.gateway === 'asbify' ? 'Asbify' : 'Flutterwave';
  const message =
    r.state === 'success' ? (before === 'success' ? `${gw} confirms this payment, and it was already credited.` : `${gw} confirms the payment. The customer has now been credited.`)
    : r.state === 'pending' ? `${gw} has no completed payment for this reference yet.`
    : `${gw} says this payment did not succeed${f.gateway === 'asbify' ? ' (or it expired)' : ' (or the amount did not match)'}.`;
  res.json({ state: r.state, message });
});

// ============================================================ Asbify payments ====
// Asbify has no API that lists your transactions, so this page shows everything Asbify has told
// (or can tell) this server: every payment notice it sent to the webhook, every bank transfer
// checkout with its live status from Asbify, and whether each one reached a customer's wallet.
const AsbifyNotice = require('../models/AsbifyNotice');
const asbifyApi = require('../services/asbify');
const { creditReservedDeposit } = require('../services/funding');
const checkoutStatusCache = new Map(); // reference -> { at, status }

async function liveCheckoutStatus(f, fresh) {
  if (f.status === 'success') return 'paid';
  const c = checkoutStatusCache.get(f.reference);
  if (!fresh && c && Date.now() - c.at < 60 * 1000) return c.status;
  const r = await asbifyApi.verifyCheckout(f.reference, f.amount).catch(() => ({ state: 'pending', raw: null }));
  const status = String(r.raw?.status || (r.state === 'success' ? 'paid' : r.state === 'failed' ? 'expired' : 'pending')).toLowerCase();
  checkoutStatusCache.set(f.reference, { at: Date.now(), status });
  return status;
}

async function loadAsbifyRows(req) {
  const range = flwRange(req);
  if (range.error) return { error: range.error };
  const from = new Date(`${range.from}T00:00:00+01:00`);
  const to = new Date(`${range.to}T23:59:59.999+01:00`);
  const fresh = req.query.refresh === '1';

  const [deposits, ignored, checkouts, noticeCounts] = await Promise.all([
    Funding.find({ gateway: 'reserved', createdAt: { $gte: from, $lte: to } }).sort({ createdAt: -1 }).limit(2000),
    AsbifyNotice.find({ result: { $in: ['ignored', 'error', 'resolved'] }, type: { $ne: 'CHECKOUT_TRANSACTION' }, receivedAt: { $gte: from, $lte: to } }).sort({ receivedAt: -1 }).limit(500),
    Funding.find({ gateway: 'asbify', createdAt: { $gte: from, $lte: to } }).sort({ createdAt: -1 }).limit(2000),
    Promise.all(['credited', 'duplicate', 'ignored', 'checkout', 'rejected', 'error'].map(async (r) => [r, await AsbifyNotice.countDocuments({ result: r, receivedAt: { $gte: from, $lte: to } })]))
  ]);

  // Live status from Asbify for checkouts that are not credited yet (at most 40 per load).
  let looked = 0;
  const checkoutRows = [];
  for (const f of checkouts) {
    let status = f.status === 'success' ? 'paid' : null;
    if (!status && looked < 40 && asbifyApi.isLive()) { looked += 1; status = await liveCheckoutStatus(f, fresh); }
    if (!status) status = f.status === 'failed' ? 'expired' : 'unknown';
    checkoutRows.push({
      kind: 'checkout', id: f.reference, at: f.createdAt, userId: f.userId, amount: Number(f.amount), received: Number(f.amount), fee: 0,
      bank: 'Checkout', asbifyStatus: status, reference: f.reference, asbifyRef: '',
      website: f.status === 'success' ? 'credited' : status === 'paid' ? 'not-credited' : status === 'expired' || f.status === 'failed' ? 'failed' : 'waiting',
      forOrder: f.order ? f.order.description : null
    });
  }

  const BANKS = asbifyApi.BANK_NAMES;
  const depositRows = deposits.map((f) => ({
    kind: 'deposit', id: f.reference, at: f.createdAt, userId: f.userId, amount: Number(f.amountCredited ?? f.amount), received: Number(f.amount), fee: Number(f.meta?.fee || 0),
    bank: BANKS[f.meta?.bank] || f.meta?.bank || 'Bank', accountNumber: f.meta?.accountNumber || '', payer: f.meta?.payer || '',
    asbifyStatus: 'received', reference: f.meta?.txRef || f.reference.replace(/^ASBR-/, ''), asbifyRef: f.meta?.asbifyRef || '',
    website: 'credited', recordedBy: f.meta?.source === 'admin' ? f.meta?.recordedBy?.email || 'an admin' : null
  }));
  const ignoredRows = ignored.map((n) => ({
    kind: 'deposit', id: n.id, noticeId: n.id, at: n.receivedAt, userId: n.userId, amount: Number(n.amount || 0), received: Number(n.amount || 0), fee: 0,
    bank: 'Unmatched', accountNumber: n.accountNumber || '', payer: n.payer || '', asbifyStatus: 'received', reference: n.reference || '', asbifyRef: '',
    website: n.result === 'resolved' ? 'resolved' : 'not-credited', reason: n.reason || '', resolvedBy: n.resolvedBy?.email || null
  }));

  let rows = [...depositRows, ...ignoredRows, ...checkoutRows];
  const users = await User.find({ id: { $in: [...new Set(rows.map((r) => r.userId).filter(Boolean))] } });
  const byId = Object.fromEntries(users.map((u) => [u.id, u]));
  rows.forEach((r) => { const u = byId[r.userId]; r.customerName = u?.fullName || ''; r.customerEmail = u?.email || ''; });

  const all = rows;
  if (req.query.kind === 'deposit' || req.query.kind === 'checkout') rows = rows.filter((r) => r.kind === req.query.kind);
  if (['credited', 'not-credited', 'waiting', 'failed'].includes(req.query.status)) rows = rows.filter((r) => r.website === req.query.status);
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q) rows = rows.filter((r) => [r.reference, r.asbifyRef, r.customerName, r.customerEmail, r.accountNumber, r.payer, String(r.received)].some((v) => String(v || '').toLowerCase().includes(q)));
  rows.sort((a, b) => new Date(b.at) - new Date(a.at));

  const sum = (list, f) => round2(list.reduce((t, r) => t + r[f], 0));
  const dep = all.filter((r) => r.kind === 'deposit' && r.website === 'credited');
  const paid = all.filter((r) => r.kind === 'checkout' && r.asbifyStatus === 'paid');
  const nc = all.filter((r) => r.website === 'not-credited');
  const waiting = all.filter((r) => r.website === 'waiting');
  const byBank = {};
  [...dep, ...paid].forEach((r) => { byBank[r.bank] = byBank[r.bank] || { bank: r.bank, count: 0, sum: 0 }; byBank[r.bank].count += 1; byBank[r.bank].sum = round2(byBank[r.bank].sum + r.received); });
  return {
    rows, range, looked,
    stats: {
      received: { count: dep.length + paid.length, sum: round2(sum(dep, 'received') + sum(paid, 'received')) },
      deposits: { count: dep.length, sum: sum(dep, 'received'), fees: sum(dep, 'fee') },
      checkouts: { count: paid.length, sum: sum(paid, 'received') },
      notCredited: { count: nc.length, sum: sum(nc, 'received') },
      waiting: { count: waiting.length, sum: sum(waiting, 'amount') },
      byBank: Object.values(byBank).sort((a, b) => b.sum - a.sum),
      notices: Object.fromEntries(noticeCounts)
    }
  };
}

router.get('/asbify/transactions', async (req, res) => {
  const r = await loadAsbifyRows(req);
  if (r.error) return res.status(400).json({ error: r.error });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
  const pages = Math.max(1, Math.ceil(r.rows.length / limit));
  const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);
  res.json({
    transactions: r.rows.slice((page - 1) * limit, page * limit), total: r.rows.length, page, pages, range: r.range, stats: r.stats,
    live: asbifyApi.isLive(), configured: asbifyApi.configured(), checkedLive: r.looked, fetchedAt: new Date()
  });
});

router.get('/asbify/transactions.csv', async (req, res) => {
  const r = await loadAsbifyRows(req);
  if (r.error) return res.status(400).json({ error: r.error });
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Date', 'Kind', 'Bank', 'Account', 'Customer', 'Email', 'Payer', 'Received', 'Fee', 'Credited amount', 'Asbify status', 'On website', 'Reference', 'Asbify ref', 'Note'].map(cell).join(',')]
    .concat(r.rows.map((t) => [new Date(t.at).toISOString(), t.kind, t.bank, t.accountNumber, t.customerName, t.customerEmail, t.payer, t.received, t.fee, t.website === 'credited' ? t.amount : '', t.asbifyStatus, t.website, t.reference, t.asbifyRef, t.reason || t.forOrder || ''].map(cell).join(',')));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="asbify-${r.range.from}-to-${r.range.to}.csv"`);
  res.send(lines.join('\n'));
});

// Credit a transfer into a customer's permanent account that Asbify received but whose notice
// never arrived (or was not matched). Uses the same reference as the webhook, so if Asbify later
// sends the notice, it is not credited twice.
router.post('/asbify/deposits/record', async (req, res) => {
  const accountNumber = String(req.body.accountNumber || '').replace(/\s/g, '');
  const reference = String(req.body.reference || '').trim();
  const amount = round2(Number(String(req.body.amount || '').replace(/,/g, '')));
  if (!/^\d{10}$/.test(accountNumber)) return res.status(400).json({ error: 'Enter the 10-digit account number the customer paid into.' });
  if (reference.length < 4) return res.status(400).json({ error: "Enter Asbify's transaction reference (from the Asbify dashboard)." });
  if (!(amount > 0 && amount <= 5000000)) return res.status(400).json({ error: 'Enter the amount Asbify received.' });

  const owner = await User.findOne({ 'reservedAccounts.accountNumber': accountNumber });
  const acct = owner?.reservedAccounts.find((a) => a.accountNumber === accountNumber);
  if (!acct) return res.status(404).json({ error: 'No customer has that permanent account number.' });

  const r = await creditReservedDeposit(
    { reference, merchant_reference: acct.reference, amount, account: { account_number: accountNumber }, payer: { first_name: String(req.body.payer || '').trim().slice(0, 80) } },
    { source: 'admin', actor: actorOf(req) }
  );
  if (req.body.noticeId && (r.state === 'credited' || r.state === 'duplicate')) {
    await AsbifyNotice.updateOne({ id: String(req.body.noticeId) }, { $set: { result: 'resolved', userId: owner.id, fundingRef: r.reference, resolvedBy: actorOf(req) } });
  }
  logEvent({ category: 'admin', level: 'warn', action: 'asbify.record', message: `Recorded Asbify transfer ${reference} (${money(amount)}) to ${accountNumber}: ${r.state}`, actor: actorOf(req), user: { id: owner.id, email: owner.email } });
  if (r.state === 'credited') return res.json({ state: 'credited', message: `${money(r.credit)} added to ${owner.fullName || owner.email}'s wallet.` });
  if (r.state === 'duplicate') return res.status(409).json({ state: 'duplicate', error: 'This Asbify transfer was already credited, so nothing was added.' });
  return res.status(400).json({ state: r.state, error: `Not credited: ${r.reason}.` });
});

// ============================================================ Airtime-to-cash setup ====
const A2C_NETWORKS = ['mtn', 'airtel', 'glo', '9mobile'];
const cleanLine = (p) => {
  const digits = String(p || '').replace(/[^\d+]/g, '');
  const m = digits.match(/^(?:\+?234|0)?([789][01]\d{8})$/);
  return m ? `0${m[1]}` : null;
};

router.get('/a2c-setup', async (req, res) => {
  const [s, pricing] = await Promise.all([getSettings(true), getOrCreatePricing()]);
  res.json({ lines: Object.fromEntries(A2C_NETWORKS.map((n) => [n, (s.a2cLines && s.a2cLines[n]) || ''])), ratePercent: pricing.airtimeToCash.ratePercent });
});

router.put('/a2c-setup', async (req, res) => {
  const lines = {};
  for (const n of A2C_NETWORKS) {
    const raw = String((req.body.lines || {})[n] || '').trim();
    if (!raw) { lines[n] = ''; continue; }
    const ok = cleanLine(raw);
    if (!ok) return res.status(400).json({ error: `The ${n.toUpperCase()} number is not a valid Nigerian phone number.` });
    lines[n] = ok;
  }
  await getSettings();
  const before = (await getSettings(true)).a2cLines || {};
  await Settings.updateOne({ _id: 'site' }, { $set: { a2cLines: lines } });
  if (req.body.ratePercent !== undefined) {
    const rate = Number(req.body.ratePercent);
    if (!Number.isFinite(rate) || rate < 1 || rate > 100) return res.status(400).json({ error: 'The rate must be between 1 and 100.' });
    await getOrCreatePricing();
    await Pricing.findByIdAndUpdate('singleton', { $set: { 'airtimeToCash.ratePercent': rate } });
  }
  clearSettingsCache();
  const changed = A2C_NETWORKS.filter((n) => (before[n] || '') !== lines[n]);
  logEvent({ category: 'admin', level: 'warn', action: 'a2c.setup', message: 'Airtime-to-cash receiving numbers changed', actor: actorOf(req), meta: { changed, lines } });
  if (changed.length) {
    alertAdmin({ level: 'warning', title: 'Airtime-to-cash receiving numbers were changed', message: `${req.user.fullName} changed the number customers send airtime to. Customers will now be told to send airtime to these numbers, so make sure they are YOURS.`, rows: [['Changed by', req.user.email], ...A2C_NETWORKS.map((n) => [n.toUpperCase(), lines[n] || '(not offered)'])] });
  }
  res.json({ message: 'Saved. Customers will only see the networks that have a number.', lines });
});

// ============================================================ Price lists (supplier price vs your price) ====
router.get('/pricing/catalog', async (req, res) => {
  const pricing = await getOrCreatePricing();
  const mk = (list, kind) => list.map((p) => {
    const pp = planPrice(pricing, kind, p);
    return { id: p.variation_code, kind, name: p.name, category: p.category || '', supplierPrice: p.amount, price: pp.price, custom: pp.custom, belowCost: pp.belowCost, setPrice: pp.custom ? pp.price : pp.setPrice ?? null, markupPrice: pp.markupPrice };
  });

  const data = {};
  for (const n of NETWORKS) data[n] = mk(await provider.getVariations('data', n), 'data');
  const cable = {};
  for (const c of CABLES) cable[c] = mk(await provider.getVariations('cable', c), 'cable');
  const exam = mk(await provider.getVariations('exam'), 'exam');

  res.json({
    basis: await provider.priceBasis(),
    markups: { airtime: pricing.airtime.markupPercent, data: pricing.data.markupPercent, electricity: pricing.electricity.markupPercent, cable: pricing.cable.markupPercent, examFlatFee: pricing.exam.flatFee },
    networks: await provider.getNetworks(),
    discos: await provider.getDiscos(),
    airtimeExamples: [100, 500, 1000, 5000].map((a) => ({ face: a, price: applyMarkup(a, pricing.airtime.markupPercent) })),
    electricityExamples: [1000, 5000, 10000, 20000].map((a) => ({ face: a, price: applyMarkup(a, pricing.electricity.markupPercent) })),
    data, cable, exam
  });
});

// Set or clear your own selling price for single plans.
// Body: { prices: { 'data:389': 80, 'cable:20': null } }  (null or '' = go back to the markup)
router.put('/pricing/plans', async (req, res) => {
  const prices = req.body?.prices;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return res.status(400).json({ error: 'Nothing to save.' });
  const entries = Object.entries(prices);
  if (entries.length > 2000) return res.status(400).json({ error: 'Too many prices at once.' });

  const set = {};
  const unset = {};
  for (const [key, value] of entries) {
    const [kind, ...rest] = String(key).split(':');
    const code = rest.join(':');
    if (!PLAN_KINDS.includes(kind) || !code || code.length > 80 || /[.$]/.test(code)) return res.status(400).json({ error: `Unknown plan "${key}".` });
    if (value === null || value === '') { unset[`planPrices.${planKey(kind, code)}`] = ''; continue; }
    const n = round2(Number(value));
    if (!Number.isFinite(n) || n <= 0 || n > 10000000) return res.status(400).json({ error: `Enter a valid price for ${key}.` });
    set[`planPrices.${planKey(kind, code)}`] = n;
  }

  // Warn (don't refuse) when a price is below what the supplier charges now: it won't be used until it is above cost.
  const below = [];
  const lists = {};
  for (const key of Object.keys(set)) {
    const [, kind, code] = key.match(/^planPrices\.(\w+):(.+)$/);
    if (!lists[kind]) {
      lists[kind] = kind === 'data' ? (await Promise.all(NETWORKS.map((n) => provider.getVariations('data', n)))).flat()
        : kind === 'cable' ? (await Promise.all(CABLES.map((c) => provider.getVariations('cable', c)))).flat()
          : await provider.getVariations('exam');
    }
    const plan = lists[kind].find((p) => String(p.variation_code) === code);
    if (plan && set[key] < Number(plan.amount)) below.push(`${plan.name} (supplier charges ${money(plan.amount)})`);
  }

  await getOrCreatePricing();
  const update = {};
  if (Object.keys(set).length) update.$set = set;
  if (Object.keys(unset).length) update.$unset = unset;
  if (Object.keys(update).length) await Pricing.updateOne({ _id: 'singleton' }, update);
  logEvent({ category: 'admin', action: 'pricing.plans', message: `Plan prices changed: ${Object.keys(set).length} set, ${Object.keys(unset).length} cleared`, actor: actorOf(req), meta: { set, cleared: Object.keys(unset) } });
  res.json({
    message: `Saved ${entries.length} price${entries.length === 1 ? '' : 's'}.`,
    warning: below.length ? `These prices are below what the supplier charges, so customers will see your markup price until you raise them: ${below.slice(0, 5).join('; ')}${below.length > 5 ? ` and ${below.length - 5} more` : ''}.` : null
  });
});

// ============================================================ Services & plans ====
router.get('/service-control', async (req, res) => {
  const s = await getSettings(true);
  const off = (list, v) => !list.includes(v);

  const dataByNetwork = {};
  for (const n of NETWORKS) {
    const plans = await provider.getVariations('data', n);
    const cats = {};
    plans.forEach((p) => { cats[p.category] = (cats[p.category] || 0) + 1; });
    dataByNetwork[n] = {
      categories: Object.entries(cats).map(([name, count]) => ({ name, count, on: off(s.disabledCategories, `${n}|${name}`) })).sort((a, b) => a.name.localeCompare(b.name)),
      plans: plans.map((p) => ({ id: p.variation_code, name: p.name, category: p.category, amount: p.amount, on: off(s.disabledPlans, `data:${p.variation_code}`) }))
    };
  }
  const cables = [];
  for (const c of CABLES) {
    const plans = await provider.getVariations('cable', c);
    cables.push({ key: c, on: off(s.disabledCables, c), plans: plans.map((p) => ({ id: p.variation_code, name: p.name, amount: p.amount, on: off(s.disabledPlans, `cable:${p.variation_code}`) })) });
  }
  const discos = (await provider.getDiscos()).map((d) => ({ id: String(d.id), name: d.name, on: off(s.disabledDiscos, String(d.id)) }));
  const exam = (await provider.getVariations('exam')).map((p) => ({ id: p.variation_code, name: p.name, amount: p.amount, on: off(s.disabledPlans, `exam:${p.variation_code}`) }));

  res.json({
    site: {
      maintenance: s.maintenance, maintenanceMessage: s.maintenanceMessage, notice: s.notice,
      appDownloadEnabled: s.appDownloadEnabled, appDownloadUrl: s.appDownloadUrl,
      emailOrders: s.emailOrders, emailLogins: s.emailLogins, emailAdminAlerts: s.emailAdminAlerts
    },
    services: SERVICES.map((key) => ({ key, label: SERVICE_LABELS[key], on: off(s.disabledServices, key) })),
    networks: NETWORKS.map((key) => ({ key, on: off(s.disabledNetworks, key) })),
    cables, discos, exam, data: dataByNetwork
  });
});

const LISTS = {
  service: { field: 'disabledServices', valid: (k) => SERVICES.includes(k) },
  network: { field: 'disabledNetworks', valid: (k) => NETWORKS.includes(k) },
  cable: { field: 'disabledCables', valid: (k) => CABLES.includes(k) },
  disco: { field: 'disabledDiscos', valid: (k) => /^\w+$/.test(k) },
  category: { field: 'disabledCategories', valid: (k) => /^(mtn|glo|airtel|9mobile)\|[A-Z0-9 ]+$/i.test(k) },
  plan: { field: 'disabledPlans', valid: (k) => /^(data|cable|exam):[\w.-]+$/.test(k) }
};

// Turn one thing (or many at once) on or off. type: service | network | cable | disco | category | plan
router.post('/service-control/toggle', async (req, res) => {
  const { type, enabled } = req.body;
  const cfg = LISTS[type];
  if (!cfg) return res.status(400).json({ error: 'Unknown item type.' });
  const keys = (Array.isArray(req.body.keys) ? req.body.keys : [req.body.key]).map(String).filter(Boolean).slice(0, 500);
  if (!keys.length || !keys.every(cfg.valid)) return res.status(400).json({ error: 'Invalid item.' });

  await getSettings();
  await Settings.updateOne({ _id: 'site' }, enabled ? { $pullAll: { [cfg.field]: keys } } : { $addToSet: { [cfg.field]: { $each: keys } } });
  clearSettingsCache();
  logEvent({ category: 'admin', level: 'warn', action: enabled ? 'service.enable' : 'service.disable', message: `${enabled ? 'Turned ON' : 'Turned OFF'} ${type}: ${keys.length > 3 ? `${keys.length} items` : keys.join(', ')}`, actor: actorOf(req), meta: { type, keys: keys.slice(0, 20), enabled: !!enabled } });
  res.json({ message: enabled ? 'Turned on.' : 'Turned off.' });
});

router.put('/site', async (req, res) => {
  await getSettings();
  const set = {};
  if (req.body.maintenance !== undefined) set.maintenance = !!req.body.maintenance;
  if (req.body.maintenanceMessage !== undefined) set.maintenanceMessage = String(req.body.maintenanceMessage).slice(0, 300);
  if (req.body.notice !== undefined) set.notice = String(req.body.notice).slice(0, 300);
  for (const k of ['appDownloadEnabled', 'emailOrders', 'emailLogins', 'emailAdminAlerts']) {
    if (req.body[k] !== undefined) set[k] = !!req.body[k];
  }
  if (req.body.appDownloadUrl !== undefined) {
    const url = String(req.body.appDownloadUrl).trim();
    if (url && !/^https?:\/\/\S+$/i.test(url)) return res.status(400).json({ error: 'The app download link must start with http:// or https://' });
    set.appDownloadUrl = url.slice(0, 500);
  }
  await Settings.updateOne({ _id: 'site' }, { $set: set });
  clearSettingsCache();
  logEvent({ category: 'admin', level: 'warn', action: 'site.update', message: 'Site notice / maintenance settings changed', actor: actorOf(req), meta: set });
  if (set.maintenance !== undefined) {
    alertAdmin({ level: 'warning', title: `Maintenance mode turned ${set.maintenance ? 'ON' : 'OFF'}`, message: set.maintenance ? 'Customers cannot buy or pay until you turn it off again.' : 'Customers can buy and pay again.', rows: [['Changed by', req.user.email]] });
  }
  res.json({ message: 'Saved.' });
});

// ============================================================ Payment methods ======
const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);

router.get('/payment-settings', async (req, res) => {
  const s = await getSettings(true);
  const apiUrl = String(process.env.API_PUBLIC_URL || '').replace(/\/+$/, '');
  const [withAccounts, pendingManual] = await Promise.all([
    User.countDocuments({ 'reservedAccounts.0': { $exists: true } }),
    Funding.countDocuments({ gateway: 'manual', status: 'pending' })
  ]);
  res.json({
    methods: paymentMethods(s),
    reservedBanks: reservedBanks(s),
    bankNames: RESERVED_BANKS,
    reservedFee: reservedFee(s),
    manual: manualFunding(s),
    setup: {
      live: process.env.PROVIDER_MODE === 'live',
      asbifySecret: !!process.env.ASBIFY_SECRET_KEY,
      asbifyPublic: !!process.env.ASBIFY_PUBLIC_KEY,
      flutterwave: !!process.env.FLW_SECRET_KEY,
      apiPublicUrl: !!apiUrl,
      asbifyWebhook: apiUrl ? `${apiUrl}/api/webhooks/asbify` : null
    },
    withAccounts,
    pendingManual,
    fundingOn: !s.disabledServices.includes('funding')
  });
});

router.put('/payment-settings', async (req, res) => {
  const s = await getSettings(true);
  const set = {};
  if (req.body.methods) {
    const cur = paymentMethods(s);
    for (const k of PAYMENT_METHODS) if (req.body.methods[k] !== undefined) cur[k] = !!req.body.methods[k];
    set.paymentMethods = cur;
  }
  if (req.body.reservedBanks) {
    const cur = reservedBanks(s);
    for (const k of Object.keys(RESERVED_BANKS)) if (req.body.reservedBanks[k] !== undefined) cur[k] = !!req.body.reservedBanks[k];
    set.reservedBanks = cur;
  }
  if (req.body.reservedFee) {
    const f = req.body.reservedFee;
    const percent = Number(f.percent) || 0;
    const flat = Number(f.flat) || 0;
    const cap = Number(f.cap) || 0;
    if (percent < 0 || percent > 10 || flat < 0 || flat > 1000 || cap < 0 || cap > 5000) {
      return res.status(400).json({ error: 'Fee must be 0 to 10%, a flat fee of ₦0 to ₦1,000 and a cap of ₦0 to ₦5,000.' });
    }
    set.reservedFee = { percent, flat, cap };
  }
  if (req.body.manual) {
    const m = req.body.manual;
    const cur = manualFunding(s);
    if (m.instructions !== undefined) cur.instructions = cleanText(m.instructions, 500);
    if (m.feeNote !== undefined) cur.feeNote = cleanText(m.feeNote, 300);
    if (m.whatsapp !== undefined) {
      const wa = String(m.whatsapp).replace(/[^\d]/g, '');
      if (wa && !/^\d{10,15}$/.test(wa)) return res.status(400).json({ error: 'Enter the WhatsApp number with the country code, e.g. 2348012345678.' });
      cur.whatsapp = wa;
    }
    if (m.minAmount !== undefined) {
      const min = Number(m.minAmount);
      if (!(min >= 100 && min <= 1000000)) return res.status(400).json({ error: 'The minimum amount must be between ₦100 and ₦1,000,000.' });
      cur.minAmount = min;
    }
    if (Array.isArray(m.accounts)) {
      if (m.accounts.length > 10) return res.status(400).json({ error: 'You can add up to 10 bank accounts.' });
      const accounts = [];
      for (const a of m.accounts) {
        const acc = { id: /^[\w-]{4,40}$/.test(String(a.id || '')) ? String(a.id) : uuidv4().slice(0, 8), bankName: cleanText(a.bankName, 60), accountName: cleanText(a.accountName, 100), accountNumber: String(a.accountNumber || '').replace(/\s/g, ''), on: a.on !== false };
        if (!acc.bankName || !acc.accountName || !/^\d{10}$/.test(acc.accountNumber)) {
          return res.status(400).json({ error: 'Every bank account needs a bank name, an account name and a 10-digit account number.' });
        }
        accounts.push(acc);
      }
      cur.accounts = accounts;
    }
    set.manualFunding = cur;
  }
  await Settings.updateOne({ _id: 'site' }, { $set: set });
  clearSettingsCache();
  logEvent({ category: 'admin', level: 'warn', action: 'payments.update', message: 'Payment method settings changed', actor: actorOf(req), meta: set });
  if (set.manualFunding?.accounts || set.paymentMethods) {
    alertAdmin({ level: 'warning', title: 'Payment settings changed', message: `${req.user.email} changed the payment methods or the manual funding bank accounts. If this was not you, check the admin panel now.`, rows: [['Methods on', Object.entries(paymentMethods({ paymentMethods: set.paymentMethods || paymentMethods(s) })).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none']] });
  }
  res.json({ message: 'Saved.' });
});

// ---- Manual funding notices ----
const noticeRow = (f, u) => ({
  reference: f.reference, amount: f.amount, amountCredited: f.amountCredited, status: f.status, senderName: f.senderName,
  toAccount: f.toAccount, adminNote: f.adminNote, createdAt: f.createdAt, reviewedAt: f.reviewedAt, reviewedBy: f.reviewedBy,
  userName: u?.fullName || '', userEmail: u?.email || '', userPhone: u?.phone || ''
});

router.get('/manual-funding', async (req, res) => {
  const q = { gateway: 'manual' };
  if (['pending', 'success', 'failed'].includes(req.query.status)) q.status = req.query.status;
  const list = await Funding.find(q).sort({ status: -1, createdAt: -1 }).limit(200);
  const users = await User.find({ id: { $in: [...new Set(list.map((f) => f.userId))] } });
  const byId = Object.fromEntries(users.map((u) => [u.id, u]));
  // Pending first, newest first.
  list.sort((a, b) => (a.status === 'pending') === (b.status === 'pending') ? b.createdAt - a.createdAt : a.status === 'pending' ? -1 : 1);
  res.json({ notices: list.map((f) => noticeRow(f, byId[f.userId])) });
});

router.post('/manual-funding/:reference/approve', async (req, res) => {
  const f = await Funding.findOne({ reference: req.params.reference, gateway: 'manual' });
  if (!f) return res.status(404).json({ error: 'Notice not found.' });
  const amount = req.body.amount === undefined || req.body.amount === '' ? Number(f.amount) : round2(Number(req.body.amount));
  if (!(amount > 0 && amount <= 1000000)) return res.status(400).json({ error: 'Enter the amount you received (more than ₦0).' });
  const note = cleanText(req.body.note, 300);

  // Only one admin can approve a notice, once.
  const claimed = await Funding.findOneAndUpdate(
    { reference: f.reference, gateway: 'manual', status: 'pending' },
    { status: 'success', amountCredited: amount, adminNote: note, reviewedBy: actorOf(req), reviewedAt: new Date() },
    { new: true }
  );
  if (!claimed) return res.status(409).json({ error: 'This notice has already been handled.' });

  const owner = await User.findOneAndUpdate({ id: claimed.userId }, { $inc: { walletBalance: amount } }, { new: true });
  await Transaction.create({
    id: uuidv4(), userId: claimed.userId, type: 'wallet-funding',
    description: `Manual bank transfer to ${claimed.toAccount?.bankName || 'our account'}`,
    amount, status: 'success', reference: claimed.reference, meta: { via: 'manual', approvedBy: req.user.email, note }
  });
  logEvent({ category: 'admin', level: 'warn', action: 'manual.approve', message: `Approved manual funding ${claimed.reference}: credited ${money(amount)} to ${owner?.email}`, actor: actorOf(req), user: { id: claimed.userId, email: owner?.email }, meta: { claimed: claimed.amount, credited: amount } });
  if (owner) notifyPayment(owner, { state: 'success', amount, reference: claimed.reference, balance: owner.walletBalance });
  await Notification.create({ id: uuidv4(), userId: claimed.userId, title: 'Wallet funded', message: `Your transfer was confirmed and ${money(amount)} was added to your wallet.${note ? ` Note: ${note}` : ''}` }).catch(() => {});
  res.json({ message: `${money(amount)} added to ${owner?.fullName || 'the customer'}'s wallet.` });
});

router.post('/manual-funding/:reference/reject', async (req, res) => {
  const note = cleanText(req.body.note, 300);
  if (!note) return res.status(400).json({ error: 'Give a reason. The customer will see it.' });
  const claimed = await Funding.findOneAndUpdate(
    { reference: req.params.reference, gateway: 'manual', status: 'pending' },
    { status: 'failed', adminNote: note, reviewedBy: actorOf(req), reviewedAt: new Date() },
    { new: true }
  );
  if (!claimed) return res.status(409).json({ error: 'This notice has already been handled.' });
  logEvent({ category: 'admin', level: 'warn', action: 'manual.reject', message: `Rejected manual funding ${claimed.reference}: ${note}`, actor: actorOf(req), user: { id: claimed.userId } });
  await Notification.create({ id: uuidv4(), userId: claimed.userId, title: 'Funding notice not approved', message: `We could not confirm your transfer of ${money(claimed.amount)}. Reason: ${note}` }).catch(() => {});
  res.json({ message: 'Notice rejected. The customer has been told why.' });
});

// ============================================================ Announcements =======
// Customers who can receive a notice: not suspended, and email verified (older accounts count as verified).
const reachable = { suspended: { $ne: true }, emailVerified: { $ne: false } };

function readNotice(body) {
  const title = String(body.title || '').trim();
  const message = String(body.message || '').trim();
  const buttonText = String(body.buttonText || '').trim();
  let buttonUrl = String(body.buttonUrl || '').trim();
  if (!title || title.length > 100) return { error: 'Give the notice a title (up to 100 characters).' };
  if (!message || message.length > 2000) return { error: 'Write the message (up to 2000 characters).' };
  if (buttonText && !buttonUrl) return { error: 'A button needs a link.' };
  if (buttonUrl && !/^https?:\/\/\S+$/i.test(buttonUrl) && !/^[a-z0-9\-\/]+\.html(\?\S*)?$/i.test(buttonUrl)) {
    return { error: 'The button link must start with https:// or be a page of this site such as dashboard.html' };
  }
  if (buttonUrl && !buttonText) return { error: 'Add text for the button.' };
  const sendEmail = body.sendEmail !== false;
  const sendPopup = body.sendPopup !== false;
  if (!sendEmail && !sendPopup) return { error: 'Choose email, popup, or both.' };
  const audience = body.audience === 'user' ? 'user' : 'all';
  const targetEmail = audience === 'user' ? String(body.email || '').trim().toLowerCase() : '';
  if (audience === 'user' && !targetEmail) return { error: "Enter the customer's email address." };
  return { notice: { title, message, buttonText, buttonUrl, sendEmail, sendPopup, audience, targetEmail } };
}

const absoluteUrl = (u) => (!u ? '' : /^https?:\/\//i.test(u) ? u : `${frontendUrl()}/${u.replace(/^\//, '')}`);

function noticeEmail(user, n) {
  const first = (user.fullName || '').split(' ')[0] || 'there';
  return {
    to: user.email,
    subject: n.title,
    tone: 'info',
    title: n.title,
    intro: `Hi ${first},\n\n${n.message}`,
    button: n.buttonText ? { text: n.buttonText, url: absoluteUrl(n.buttonUrl) } : null,
    notes: ['You are receiving this notice because you have an Elmubarak Digital Hub account.']
  };
}

async function audienceUsers(n) {
  if (n.audience === 'user') {
    const u = await User.findOne({ email: n.targetEmail });
    return u ? [u] : [];
  }
  return User.find(reachable);
}

router.get('/announcements/audience', async (req, res) => {
  if (req.query.email) {
    const u = await User.findOne({ email: String(req.query.email).trim().toLowerCase() });
    return res.json({ count: u ? 1 : 0, name: u ? u.fullName : null });
  }
  res.json({ count: await User.countDocuments(reachable) });
});

router.get('/announcements', async (req, res) => {
  const list = await Announcement.find({});
  res.json({ announcements: list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 50) });
});

// Send to yourself first to see exactly what customers will see.
router.post('/announcements/test', async (req, res) => {
  const { notice, error } = readNotice({ ...req.body, audience: 'all' });
  if (error) return res.status(400).json({ error });
  if (notice.sendPopup) {
    await Notification.create({ id: uuidv4(), userId: req.user.id, announcementId: 'test', title: `[Test] ${notice.title}`, message: notice.message, buttonText: notice.buttonText, buttonUrl: notice.buttonUrl });
  }
  if (notice.sendEmail) {
    await sendBrandedMany([{ ...noticeEmail(req.user, notice), subject: `[Test] ${notice.title}` }]);
  }
  res.json({ message: 'Test sent to you. Check your email and open your customer dashboard to see the popup.' });
});

router.post('/announcements', async (req, res) => {
  const { notice, error } = readNotice(req.body);
  if (error) return res.status(400).json({ error });

  const users = await audienceUsers(notice);
  if (!users.length) return res.status(404).json({ error: notice.audience === 'user' ? 'No customer found with that email.' : 'There are no customers to send to yet.' });

  const ann = await Announcement.create({
    id: uuidv4(), ...notice, createdBy: actorOf(req), status: 'sending',
    stats: { recipients: users.length, popups: 0, emailsSent: 0, emailsFailed: 0 }
  });
  logEvent({ category: 'admin', level: 'warn', action: 'announcement.send', message: `Notice "${notice.title}" sent to ${users.length} customer(s)`, actor: actorOf(req), meta: { announcement: ann.id, email: notice.sendEmail, popup: notice.sendPopup, audience: notice.audience } });
  res.status(202).json({ message: `Sending to ${users.length} customer${users.length === 1 ? '' : 's'}. This page will show the result in a moment.`, announcement: ann });

  // The rest happens in the background so the page doesn't wait.
  (async () => {
    const stats = { recipients: users.length, popups: 0, emailsSent: 0, emailsFailed: 0 };
    try {
      if (notice.sendPopup) {
        for (const u of users) {
          await Notification.create({ id: uuidv4(), userId: u.id, announcementId: ann.id, title: notice.title, message: notice.message, buttonText: notice.buttonText, buttonUrl: notice.buttonUrl });
          stats.popups += 1;
        }
      }
      if (notice.sendEmail) {
        const r = await sendBrandedMany(users.map((u) => noticeEmail(u, notice)));
        stats.emailsSent = r.sent;
        stats.emailsFailed = r.failed;
      }
    } catch (err) {
      console.error('Announcement send error:', err.message);
    }
    await Announcement.updateOne({ id: ann.id }, { status: 'done', stats });
    if (stats.emailsFailed) {
      logEvent({ category: 'system', level: 'error', action: 'announcement.email.failed', message: `${stats.emailsFailed} notice email(s) could not be sent for "${notice.title}"`, meta: { announcement: ann.id } });
    }
  })();
});

// ============================================================ Logs ================
function logFilter(req) {
  const filter = { ...dateRange(req) };
  if (req.query.category) filter.category = req.query.category;
  if (req.query.level) filter.level = req.query.level;
  if (req.query.q) {
    const rx = new RegExp(esc(String(req.query.q).trim()), 'i');
    filter.$or = [{ message: rx }, { action: rx }, { userEmail: rx }, { actorEmail: rx }];
  }
  return filter;
}

router.get('/logs', async (req, res) => {
  const { page, limit, skip } = paging(req, 50);
  const filter = logFilter(req);
  const [total, logs] = await Promise.all([Log.countDocuments(filter), Log.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)]);
  res.json({ logs, total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.get('/logs.csv', async (req, res) => {
  const logs = await Log.find(logFilter(req)).sort({ createdAt: -1 }).limit(5000);
  sendCsv(res, 'activity-log.csv', ['Time', 'Category', 'Level', 'Action', 'Message', 'Customer', 'Admin', 'IP', 'Details'],
    logs.map((l) => [new Date(l.createdAt).toISOString(), l.category, l.level, l.action, l.message, l.userEmail || l.userId || '', l.actorEmail || '', l.ip || '', l.meta]));
});

module.exports = router;
