// Starts an online payment with the chosen gateway (Asbify checkout or Flutterwave),
// for a wallet top-up or for one order. The money is confirmed later by
// services/funding.js (from the payment screen, the return page, or a webhook).

const { v4: uuidv4 } = require('uuid');
const Funding = require('../models/Funding');
const { getSettings, isServiceOn, paymentMethods } = require('../models/Settings');
const flutterwave = require('./flutterwave');
const asbify = require('./asbify');

const GATEWAYS = ['asbify', 'flutterwave'];
const GATEWAY_LABELS = { asbify: 'Bank transfer (Asbify)', flutterwave: 'Card, transfer or USSD (Flutterwave)', reserved: 'Bank transfer to your account', manual: 'Manual bank transfer' };

// Which online gateways the customer may use right now.
async function onlineGateways() {
  const s = await getSettings();
  if (!isServiceOn(s, 'funding')) return [];
  const pm = paymentMethods(s);
  return GATEWAYS.filter((g) => pm[g]);
}

// Returns { status, body }. body for the browser: { gateway, reference, authorization_url, inline, mock }.
async function startGatewayPayment({ gateway, user, amount, order = null }) {
  const allowed = await onlineGateways();
  if (!gateway) gateway = allowed[0];
  if (!gateway || !allowed.includes(gateway)) {
    return { status: 503, body: { error: 'This payment method is currently unavailable. Please choose another one.', code: 'SERVICE_DISABLED' } };
  }

  let init;
  if (gateway === 'asbify') {
    init = await asbify.createCheckout({ email: user.email, amount, name: user.fullName, phone: user.phone, purpose: order ? order.description : 'Wallet funding' });
    if (init.ok) init = { ...init, authorization_url: init.checkoutUrl || null };
  } else {
    init = await flutterwave.initializeFunding({ email: user.email, amount, name: user.fullName, phone: user.phone });
  }
  if (!init.ok) return { status: 502, body: { error: init.message || 'Could not start payment. Please try again.' } };

  await Funding.create({
    id: uuidv4(),
    userId: user.id,
    reference: init.reference,
    amount,
    status: 'pending',
    gateway,
    order: order || null,
    orderStatus: order ? 'queued' : 'none'
  });

  return {
    status: 200,
    body: { gateway, reference: init.reference, authorization_url: init.authorization_url || null, inline: init.inline || null, mock: !!init.mock }
  };
}

// Checks a payment with the gateway it was made through.
function verifyWithGateway(funding) {
  if (funding.gateway === 'asbify') return asbify.verifyCheckout(funding.reference, funding.amount);
  return flutterwave.verifyFunding(funding.reference, funding.amount);
}

module.exports = { startGatewayPayment, onlineGateways, verifyWithGateway, GATEWAYS, GATEWAY_LABELS };
