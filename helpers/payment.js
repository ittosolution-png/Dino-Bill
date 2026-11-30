/**
 * Payment Helper - Shared Success Handler
 * Now delegates to helpers/billing.js for unified payment processing
 */
const { processPaymentSuccess } = require('./billing');

/**
 * Handle a successful payment for an invoice
 * @param {Object} pool - DB Pool
 * @param {number|string} invoiceId - The database ID of the invoice
 * @param {string} paymentMethod - The name of the payment gateway / method
 * @param {Object} appLocals - Express app.locals (for MikroTik/RADIUS)
 * @param {Object} session - Express session (for logging)
 * @param {string} reqIp - Request IP (for logging)
 */
async function handlePaymentSuccess(pool, invoiceId, paymentMethod, appLocals = {}, session = {}, reqIp = null) {
    return await processPaymentSuccess(pool, invoiceId, paymentMethod, appLocals, session, reqIp);
}

module.exports = {
    handlePaymentSuccess
};