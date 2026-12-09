/**
 * Billing Helper - Shared billing logic
 * Extracted to eliminate duplication across routes/billing.js, routes/customers.js, helpers/payment.js
 */
const { notifyInvoiceCreated, notifyReminder, getSettings, parseReminderDays } = require('./notification');
const { logActivity } = require('./logger');
const { isOnOrAfter25thJakarta, getNowJakarta } = require('./date');

/**
 * Generate next rolling invoice for a customer
 * @param {Object} pool - DB Pool
 * @param {Object} customer - Customer object (must have id, package_id, billing_method)
 * @param {Object} appLocals - Express app.locals (for MikroTik/RADIUS)
 * @param {Object} invoice - The invoice that was just paid (for fallback amount)
 * @param {Object} session - Express session (for logging)
 * @param {string} reqIp - Request IP (for logging)
 * @returns {Promise<Object>} Result of invoice generation
 */
async function generateRollingInvoice(pool, customer, appLocals, invoice, session, reqIp) {
    let billingMethod = customer.billing_method || 'fixed';

    // Auto-switch to rolling if paid on/after 25th (Indonesia time)
    if (isOnOrAfter25thJakarta()) {
        billingMethod = 'rolling';
        await pool.query("UPDATE customers SET billing_method = 'rolling' WHERE id = ?", [customer.id]);
    }

    // If rolling, generate next invoice due in 30 days
    if (billingMethod === 'rolling') {
        const { getNowJakarta } = require('./date');
        const jakartaDate = getNowJakarta();
        const nextDue = new Date(jakartaDate);
        nextDue.setDate(nextDue.getDate() + 30);
        const nextDueStr = nextDue.toISOString().split('T')[0];

        // Check if invoice for next period already exists to avoid duplicates
        // Use SELECT FOR UPDATE to prevent race conditions
        const [[exists]] = await pool.query(
            'SELECT id FROM invoices WHERE customer_id = ? AND due_date = ? FOR UPDATE',
            [customer.id, nextDueStr]
        );

        if (!exists) {
            // Get fresh customer data after potential unisolate (ensure original package_id)
            const [[freshCust]] = await pool.query('SELECT package_id FROM customers WHERE id = ?', [customer.id]);
            const targetPkgId = freshCust?.package_id || customer.package_id;

            const [pkg] = await pool.query('SELECT price FROM packages WHERE id = ?', [targetPkgId]);
            let amount = pkg[0] && pkg[0].price !== null && pkg[0].price !== undefined ? parseFloat(pkg[0].price) : 0;

            // Fallback if package not found or price is 0: use previous invoice amount
            if (amount <= 0 && invoice.amount && parseFloat(invoice.amount) > 0) {
                amount = parseFloat(invoice.amount);
            }

            await pool.query(
                'INSERT INTO invoices (customer_id, package_id, amount, due_date, status, description) VALUES (?, ?, ?, ?, ?, ?)',
                [customer.id, targetPkgId, amount, nextDueStr, 'unpaid', 'Tagihan Rolling 30 Hari']
            );

            // Send WA notification for new rolling invoice
            const s = await getSettings(pool, ['wa_delay', 'wa_limit']);
            const waDelay = (parseInt(s.wa_delay) || 5) * 1000;

            const custForNotif = {
                name: customer.name,
                phone: customer.phone,
                pppoe_username: customer.pppoe_username
            };
            await notifyInvoiceCreated(pool, custForNotif, amount, nextDueStr);

            await logActivity(pool, session?.role || 'system', session?.userId, session?.username, 'Rolling Invoice Generated', reqIp, `Generated rolling invoice for customer ${customer.name} (Rp ${amount}) due ${nextDueStr}`);

            return { success: true, generated: true, amount, dueDate: nextDueStr };
        }
        return { success: true, generated: false, reason: 'already_exists' };
    }
    return { success: true, generated: false, reason: 'not_rolling' };
}

/**
 * Process payment success - unified handler for all payment flows
 * @param {Object} pool - DB Pool
 * @param {number|string} invoiceId - Invoice ID
 * @param {string} paymentMethod - Payment method name
 * @param {Object} appLocals - Express app.locals
 * @param {Object} session - Express session
 * @param {string} reqIp - Request IP
 * @returns {Promise<Object>} Result
 */
async function processPaymentSuccess(pool, invoiceId, paymentMethod, appLocals, session, reqIp) {
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Check if invoice exists and is unpaid (with lock)
        const [[invoice]] = await connection.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [invoiceId]);
        if (!invoice) {
            await connection.rollback();
            return { success: false, message: 'Invoice tidak ditemukan' };
        }
        if (invoice.status === 'paid') {
            await connection.rollback();
            return { success: true, message: 'Invoice sudah lunas' };
        }

        // 2. Mark invoice as paid
        await connection.query(
            "UPDATE invoices SET status = 'paid', paid_at = NOW(), payment_method = ? WHERE id = ?",
            [paymentMethod, invoiceId]
        );

        // 3. Get customer info with router details
        const [[cust]] = await connection.query(
            `SELECT c.*, r.ip_address as r_ip, r.username as r_user, r.password as r_pass, r.port as r_port, r.connection_method
             FROM customers c
             LEFT JOIN routers r ON c.router_id = r.id
             WHERE c.id = ?`,
            [invoice.customer_id]
        );

        if (!cust) {
            await connection.rollback();
            return { success: false, message: 'Pelanggan tidak ditemukan' };
        }

        // 4. If customer is isolated, activate them
        if (cust.status === 'isolated') {
            // Note: unisolateCustomer uses separate queries, we'll call it after commit
            // For now, mark for post-commit processing
            cust._needsUnisolate = true;
        }

        await connection.commit();

        // 5. Post-commit: Unisolate customer (uses separate connection)
        if (cust._needsUnisolate) {
            const { unisolateCustomer } = require('./customer_status');
            await unisolateCustomer(pool, cust.id, appLocals)
                .then(() => console.log(`[Payment] Activated and restored customer #${cust.id} (${cust.name})`))
                .catch(e => console.error(`[Payment] Customer activation failed for #${cust.id}: ${e.message}`));
        }

        // 6. Send WhatsApp / Telegram notification
        const { notifyPaymentReceived } = require('./notification');
        await notifyPaymentReceived(pool, cust, invoice.amount)
            .catch(e => console.error(`[Payment] Failed to send notification: ${e.message}`));

        // 7. Rolling Billing Logic
        await generateRollingInvoice(pool, cust, appLocals, invoice, session, reqIp);

        await logActivity(pool, session?.role || 'system', session?.userId, session?.username, 'Payment Success', reqIp, `Payment ${invoice.amount} received via ${paymentMethod} for invoice #${invoiceId}`);

        return { success: true, message: 'Pembayaran berhasil diproses' };
    } catch (e) {
        await connection.rollback();
        console.error(`[Payment] Error processing success for invoice #${invoiceId}:`, e.message);
        return { success: false, message: e.message };
    } finally {
        connection.release();
    }
}

/**
 * Generate bulk invoices for all active fixed-billing customers
 * @param {Object} pool - DB Pool
 * @param {Object} session - Express session
 * @param {string} reqIp - Request IP
 * @returns {Promise<Object>} Result with count
 */
async function generateBulkInvoices(pool, session, reqIp) {
    const month = new Date().getMonth() + 1;
    const year = new Date().getFullYear();
    const s = await getSettings(pool, ['wa_delay', 'wa_limit', 'wa_notify_invoice_created']);
    const waLimit = parseInt(s.wa_limit) || 50;
    const waDelay = (parseInt(s.wa_delay) || 5) * 1000;
    const allowWA = s.wa_notify_invoice_created !== '0';
    let sentCount = 0;
    let created = 0;

    const [customers] = await pool.query(
        `SELECT c.*, p.price as package_price FROM customers c
         LEFT JOIN packages p ON c.package_id = p.id
         WHERE c.status = 'active' AND (c.billing_method IS NULL OR c.billing_method = 'fixed')`
    );

    for (const c of customers) {
        const [[exists]] = await pool.query(
            'SELECT id FROM invoices WHERE customer_id = ? AND MONTH(due_date) = ? AND YEAR(due_date) = ?',
            [c.id, month, year]
        );
        if (!exists) {
            const day = c.isolation_date || 20;
            const dueDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

            await pool.query(
                'INSERT INTO invoices (customer_id, package_id, amount, due_date, status) VALUES (?, ?, ?, ?, ?)',
                [c.id, c.package_id, c.package_price || 0, dueDate, 'unpaid']
            );
            created++;

            // Send WA notification only if enabled & within limit, but always notify Telegram
            const canSendWA = allowWA && sentCount < waLimit;
            await notifyInvoiceCreated(pool, c, c.package_price || 0, dueDate, { wa: canSendWA, tg: true });

            if (canSendWA) {
                sentCount++;
                if (sentCount < waLimit && sentCount < customers.length) {
                    await new Promise(r => setTimeout(r, waDelay));
                } else {
                    await new Promise(r => setTimeout(r, 500));
                }
            } else {
                await new Promise(r => setTimeout(r, 500));
            }
        }
    }

    await logActivity(pool, session?.role || 'system', session?.userId, session?.username, 'Generate Bulk Invoices', reqIp, `Generated ${created} invoices`);
    return { success: true, created, message: `${created} invoice berhasil di-generate` };
}

/**
 * Run auto-isolation for overdue invoices
 * @param {Object} pool - DB Pool
 * @param {Object} appLocals - Express app.locals
 * @param {Object} session - Express session
 * @param {string} reqIp - Request IP
 * @returns {Promise<Object>} Result with count
 */
async function runAutoIsolation(pool, appLocals, session, reqIp) {
    const { isolateCustomer } = require('./customer_status');
    const { notifyIsolation } = require('./notification');
    const s = await getSettings(pool, ['wa_delay', 'wa_limit', 'wa_notify_isolation']);
    const waLimit = parseInt(s.wa_limit) || 50;
    const waDelay = (parseInt(s.wa_delay) || 5) * 1000;
    const allowWA = s.wa_notify_isolation !== '0';
    let sentCount = 0;
    let count = 0;

    const [overdueInvoices] = await pool.query(`
        SELECT DISTINCT i.customer_id
        FROM invoices i
        WHERE i.status = 'unpaid' AND i.due_date < CURDATE()
    `);

    for (const row of overdueInvoices) {
        const [[checkCust]] = await pool.query("SELECT status FROM customers WHERE id = ?", [row.customer_id]);
        if (checkCust && checkCust.status === 'active') {
            try {
                await isolateCustomer(pool, row.customer_id, appLocals);
                count++;
                const [[cust]] = await pool.query("SELECT * FROM customers WHERE id = ?", [row.customer_id]);
                if (cust) {
                    const canSendWA = allowWA && sentCount < waLimit;
                    await notifyIsolation(pool, cust, { wa: canSendWA, tg: true });
                    if (canSendWA) {
                        sentCount++;
                        await new Promise(r => setTimeout(r, waDelay));
                    } else {
                        await new Promise(r => setTimeout(r, 500));
                    }
                }
            } catch (err) {
                console.error(`[Auto-Isolir] Gagal isolir pelanggan #${row.customer_id}:`, err.message);
            }
        }
    }

    await logActivity(pool, session?.role || 'system', session?.userId, session?.username, 'Auto Isolation', reqIp, `Auto-isolated ${count} customers`);
    return { success: true, count, message: `Auto-isolir selesai. ${count} pelanggan baru diisolir` };
}

/**
 * Send scheduled WhatsApp reminders for unpaid invoices matching configured days before due date
 */
async function runScheduledReminders(pool) {
    const s = await getSettings(pool, ['wa_notify_reminder', 'reminder_days_before', 'wa_delay', 'wa_limit']);
    if (s.wa_notify_reminder === '0') {
        return { success: true, skipped: true, reason: 'disabled', sentCount: 0, days: [] };
    }

    const days = parseReminderDays(s.reminder_days_before);
    if (days.length === 0) {
        return { success: true, skipped: true, reason: 'no_days', sentCount: 0, days: [] };
    }

    const baseJakarta = getNowJakarta();
    const targetDates = days.map(d => {
        const dt = new Date(baseJakarta);
        dt.setDate(dt.getDate() + d);
        return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    });

    const [upcoming] = await pool.query(
        `SELECT i.*, c.name, c.phone FROM invoices i
         JOIN customers c ON i.customer_id = c.id
         WHERE i.status = 'unpaid' AND DATE(i.due_date) IN (?)
         AND c.phone IS NOT NULL AND c.phone != ''
         ORDER BY i.due_date ASC`,
        [targetDates]
    );

    const waLimit = parseInt(s.wa_limit) || 50;
    const waDelay = (parseInt(s.wa_delay) || 5) * 1000;
    let sentCount = 0;

    for (const inv of upcoming) {
        if (sentCount >= waLimit) break;
        const dueStr = new Date(inv.due_date).toLocaleDateString('id-ID');
        const res = await notifyReminder(pool, inv, inv.amount, dueStr);
        if (res && res.skipped) continue;
        sentCount++;
        if (sentCount < waLimit && sentCount < upcoming.length) {
            await new Promise(r => setTimeout(r, waDelay));
        }
    }

    return { success: true, skipped: false, sentCount, days, targetDates };
}

module.exports = {
    generateRollingInvoice,
    processPaymentSuccess,
    generateBulkInvoices,
    runAutoIsolation,
    runScheduledReminders
};