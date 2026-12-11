const mongoose = require('mongoose');

// Singleton document — there's only ever one pricing config, keyed by a fixed _id.
const pricingSchema = new mongoose.Schema({
  _id: { type: String, default: 'singleton' },
  airtime: { markupPercent: { type: Number, default: 0 } },
  data: { markupPercent: { type: Number, default: 2 } },
  electricity: { markupPercent: { type: Number, default: 1.5 } },
  cable: { markupPercent: { type: Number, default: 1.5 } },
  exam: { flatFee: { type: Number, default: 100 } },
  airtimeToCash: { ratePercent: { type: Number, default: 80 } },
  withdrawal: { minAmount: { type: Number, default: 500 } },
  // Selling prices you typed for single plans, e.g. { 'data:389': 80, 'cable:20': 4600, 'exam:WAEC': 5300 }.
  // A plan without an entry uses the markup / flat fee above.
  planPrices: { type: mongoose.Schema.Types.Mixed, default: () => ({}) }
});

const Pricing = mongoose.model('Pricing', pricingSchema);

// Ensures the singleton document exists, returns it.
async function getOrCreatePricing() {
  let doc = await Pricing.findById('singleton');
  if (!doc) {
    doc = await Pricing.create({ _id: 'singleton' });
  }
  return doc;
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const PLAN_KINDS = ['data', 'cable', 'exam'];
const planKey = (kind, code) => `${kind}:${code}`;

// The price customers pay for one plan (data, cable or exam; one exam PIN).
// Returns { price, custom, belowCost, markupPrice }:
//   custom     - true when your own price is used
//   belowCost  - your price is now below the supplier's cost, so the markup price is used
//                instead (selling at a loss is never allowed automatically)
function planPrice(pricing, kind, plan) {
  const cost = Number(plan.amount);
  const markupPrice = kind === 'exam'
    ? round2(cost + Number(pricing.exam?.flatFee || 0))
    : round2(cost + (cost * Number(pricing[kind]?.markupPercent || 0)) / 100);
  const set = Number((pricing.planPrices || {})[planKey(kind, plan.variation_code)]);
  if (Number.isFinite(set) && set > 0) {
    if (set >= cost) return { price: round2(set), custom: true, belowCost: false, markupPrice };
    return { price: markupPrice, custom: false, belowCost: true, setPrice: set, markupPrice };
  }
  return { price: markupPrice, custom: false, belowCost: false, markupPrice };
}

module.exports = { Pricing, getOrCreatePricing, planPrice, planKey, PLAN_KINDS };
