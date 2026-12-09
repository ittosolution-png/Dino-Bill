const express = require('express');
const router = express.Router();
const mikrotik = require('../helpers/mikrotik');
const { notifyInvoiceCreated, notifyPaymentReceived, notifyIsolation } = require('../helpers/notification');
const { logActivity } = require('../helpers/logger');
const { isolateCustomer, unisolateCustomer } = require('../helpers/customer_status');
const { processPaymentSuccess, generateBulkInvoices, runAutoIsolation } = require('../helpers/billing');
let pool;

router.setPool = (dbPool) => { pool = dbPool; };

router.get('/', async (req, res) => {
    try {
        const activePool = pool || (req.app && req.app.locals ? req.app.locals.pool : null);
        if (!activePool) {
            return res.status(500).send("Database pool initialization error.");
        }
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const perPage = 25;
        const offset = (page - 1) * perPage;
        const search = req.query.search || '';
        const statusFilter = req.query.status || 'all';

        let conditions = [];
        let params = [];
        if (statusFilter !== 'all') { conditions.push('i.status = ?'); params.push(statusFilter); }
        if (search) { conditions.push('(c.name LIKE ? OR c.pppoe_username LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }

        const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

        const [
            [invoices],
            [[{ total }]],
            [[statsRow]],
            [customers]
        ] = await Promise.all([
            activePool.query(`SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.pppoe_username, c.status as customer_status, p.name as package_name FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id LEFT JOIN packages p ON i.package_id = p.id ${whereClause} ORDER BY i.created_at DESC LIMIT ? OFFSET ?`, [...params, perPage, offset]),
            activePool.query(`SELECT COUNT(*) as total FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id ${whereClause}`, params),
            activePool.query(`SELECT SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) as paid, SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) as unpaid, SUM(CASE WHEN status='unpaid' AND due_date < CURDATE() THEN 1 ELSE 0 END) as overdue, COALESCE(SUM(CASE WHEN status='paid' AND MONTH(paid_at)=MONTH(NOW()) AND YEAR(paid_at)=YEAR(NOW()) THEN amount ELSE 0 END), 0) as totalRevenue FROM invoices`),
            activePool.query("SELECT id, name, pppoe_username FROM customers ORDER BY name ASC")
        ]);

        const paid = statsRow?.paid || 0;
        const unpaid = statsRow?.unpaid || 0;
        const overdue = statsRow?.overdue || 0;
        const totalRevenue = statsRow?.totalRevenue || 0;

        res.render('billing', {
            user: req.session, invoices, customers,
            stats: { paid, unpaid, overdue, totalRevenue },
            pagination: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
            search, statusFilter, currentPage: 'billing'
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("Database error: " + err.message);
    }
});

// POST - Create invoice manually + send WA
router.post('/api/create', async (req, res) => {
    const { customer_id, amount, due_date, description } = req.body;
    try {
        const [[customer]] = await pool.query('SELECT *, (SELECT price FROM packages WHERE id = customers.package_id) as package_price FROM customers WHERE id = ?', [customer_id]);
        if (!customer) return res.status(404).json({ success: false, message: 'Customer tidak ditemukan' });

        const invAmount = amount || customer.package_price || 0;
        const invDue = due_date || new Date(new Date().getFullYear(), new Date().getMonth(), customer.isolation_date || 20).toISOString().split('T')[0];

        await pool.query(
            'INSERT INTO invoices (customer_id, package_id, amount, due_date, status, description) VALUES (?, ?, ?, ?, ?, ?)',
            [customer_id, customer.package_id, invAmount, invDue, 'unpaid', description || '']
        );

        // Send WA notification
        await notifyInvoiceCreated(pool, customer, invAmount, invDue);

        await logActivity(pool, req.session.role || 'system', req.session.userId, req.session.username, 'Create Invoice', req.ip, `Manually created invoice for customer ID: ${customer_id} (Rp ${invAmount})`);
        res.json({ success: true, message: 'Invoice berhasil dibuat & notifikasi WA terkirim' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Generate bulk for all active customers this month + send WA
router.post('/api/generate-bulk', async (req, res) => {
    try {
        const result = await generateBulkInvoices(pool, req.session, req.ip);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Pay invoice (also unisolate customer + MikroTik + WA)
router.post('/api/:id/pay', async (req, res) => {
    try {
        const result = await processPaymentSuccess(pool, req.params.id, req.body.payment_method || 'Manual', req.app.locals, req.session, req.ip);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Unisolate only (without paying)
router.post('/api/:id/unisolate', async (req, res) => {
    try {
        const [[inv]] = await pool.query('SELECT * FROM invoices WHERE id=?', [req.params.id]);
        if (!inv) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });

        await unisolateCustomer(pool, inv.customer_id, req.app.locals);
        res.json({ success: true, message: 'Pelanggan berhasil dibuka isolirnya (tagihan tetap belum lunas)' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Defer invoice to next month
router.post('/api/:id/defer', async (req, res) => {
    try {
        const [[inv]] = await pool.query('SELECT i.*, c.isolation_date FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id WHERE i.id=?', [req.params.id]);
        if (!inv || inv.status !== 'unpaid') return res.json({ success: false, message: 'Invoice tidak valid' });

        const oldDue = new Date(inv.due_date);
        const newDue = new Date(oldDue);
        newDue.setMonth(newDue.getMonth() + 1);
        const newDueStr = newDue.toISOString().split('T')[0];

        await pool.query("UPDATE invoices SET due_date=?, description=CONCAT(IFNULL(description,''),' [Ditunda dari ',due_date,']') WHERE id=?", [newDueStr, req.params.id]);

        // Also unisolate if isolated + restore MikroTik/RADIUS
        const [[cust]] = await pool.query("SELECT status FROM customers WHERE id=?", [inv.customer_id]);
        if (cust && cust.status === 'isolated') {
            await unisolateCustomer(pool, inv.customer_id, req.app.locals);
        }

        res.json({ success: true, message: `Invoice ditunda ke ${newDueStr}` });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// PUT - Edit invoice
router.put('/api/:id', async (req, res) => {
    const { amount, due_date, status } = req.body;
    try {
        const fields = ['amount=?', 'due_date=?', 'status=?'];
        const vals = [amount, due_date, status];
        if (status === 'paid') { fields.push('paid_at=NOW()'); }
        vals.push(req.params.id);
        await pool.query(`UPDATE invoices SET ${fields.join(',')} WHERE id=?`, vals);

        // Auto-unisolate if marked paid
        if (status === 'paid') {
            const [[inv]] = await pool.query('SELECT customer_id FROM invoices WHERE id=?', [req.params.id]);
            if (inv) {
                const [[cust]] = await pool.query("SELECT status FROM customers WHERE id=?", [inv.customer_id]);
                if (cust && cust.status === 'isolated') {
                    await unisolateCustomer(pool, inv.customer_id, req.app.locals);
                }
            }
        }
        await logActivity(pool, req.session.role || 'system', req.session.userId, req.session.username, 'Edit Invoice', req.ip, `Edited invoice ID: ${req.params.id}`);
        res.json({ success: true, message: 'Invoice diperbarui' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// DELETE - Delete invoice
router.delete('/api/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM invoices WHERE id = ? AND status != "paid"', [req.params.id]);
        await logActivity(pool, req.session.role || 'system', req.session.userId, req.session.username, 'Delete Invoice', req.ip, `Deleted invoice ID: ${req.params.id}`);
        res.json({ success: true, message: 'Invoice dihapus' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Run auto-isolir manually + MikroTik + WA
router.post('/api/run-isolir', async (req, res) => {
    try {
        const result = await runAutoIsolation(pool, req.app.locals, req.session, req.ip);
        res.json(result);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST - Send WA reminder for unpaid invoices
router.post('/api/send-reminders', async (req, res) => {
    try {
        const { notifyReminder, getSettings } = require('../helpers/notification');
        const s = await getSettings(pool, ['wa_delay', 'wa_limit', 'wa_notify_reminder']);
        if (s.wa_notify_reminder === '0') {
            return res.json({ success: false, message: 'Pengingat WA (Reminder) sedang dinonaktifkan di Pengaturan → Template WA.' });
        }

        const [unpaidInvoices] = await pool.query(`
            SELECT i.*, c.name, c.phone FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            WHERE i.status = 'unpaid' AND c.phone IS NOT NULL AND c.phone != ''
            ORDER BY i.due_date ASC
        `);

        const waLimit = parseInt(s.wa_limit) || 50;
        const waDelay = (parseInt(s.wa_delay) || 5) * 1000;
        let sentCount = 0;

        for (const inv of unpaidInvoices) {
            if (sentCount >= waLimit) break;
            const dueStr = new Date(inv.due_date).toLocaleDateString('id-ID');
            const sendRes = await notifyReminder(pool, inv, inv.amount, dueStr);
            if (sendRes && sendRes.skipped) continue;
            sentCount++;
            if (sentCount < unpaidInvoices.length) await new Promise(r => setTimeout(r, waDelay));
        }
        res.json({ success: true, message: `${sentCount} reminder WA telah dikirim dengan jeda.` });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

module.exports = router;