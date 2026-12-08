// api/stripe-webhook.js
const { createWebhookHandler } = require('./_lib/stripe-webhook-handler');

const handler = createWebhookHandler();
handler.config = { api: { bodyParser: false } };

module.exports = handler;
