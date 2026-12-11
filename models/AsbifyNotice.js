const mongoose = require('mongoose');

// Every payment notice Asbify sends to the webhook, kept so the admin "Gateway payments" page can show
// what Asbify reported and whether it reached a wallet. Kept for 400 days.
const schema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  receivedAt: { type: Date, default: Date.now, index: true, expires: 60 * 60 * 24 * 400 },
  event: String,
  type: String, // RESERVED_ACCOUNT_TRANSACTION | CHECKOUT_TRANSACTION | ...
  reference: { type: String, index: true }, // Asbify's transaction reference
  merchantReference: String, // our account reference (EDH-bank-userId) or checkout reference
  accountNumber: String,
  amount: Number,
  payer: String,
  payerAccount: String,
  // credited | duplicate | ignored | checkout | rejected | error | resolved (credited later by an admin)
  result: { type: String, index: true },
  reason: String,
  userId: String,
  fundingRef: String,
  resolvedBy: { type: mongoose.Schema.Types.Mixed, default: null },
  raw: { type: mongoose.Schema.Types.Mixed, default: null }
});

module.exports = mongoose.model('AsbifyNotice', schema);
