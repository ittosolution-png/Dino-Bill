-- Database Indexes for Performance Optimization
-- Run this migration to add critical indexes for query performance

-- 1. Invoices table - Composite index for common queries
-- Used in: generateRollingInvoice (check existing), runAutoIsolation, bulk invoice generation
CREATE INDEX idx_invoices_customer_due_status
ON invoices (customer_id, due_date, status);

-- 2. Invoices table - Index for due date filtering
-- Used in: runAutoIsolation (WHERE due_date < CURDATE())
CREATE INDEX idx_invoices_due_date_status
ON invoices (due_date, status);

-- 3. Invoices table - Index for payment processing
-- Used in: processPaymentSuccess (SELECT ... WHERE id = ? FOR UPDATE)
CREATE INDEX idx_invoices_id_status
ON invoices (id, status);

-- 4. Customers table - Composite index for status + billing method filtering
-- Used in: generateBulkInvoices, runAutoIsolation
CREATE INDEX idx_customers_status_billing
ON customers (status, billing_method);

-- 5. Customers table - Index for router_id lookups
-- Used in: processPaymentSuccess (JOIN routers), isolation/unisolation
CREATE INDEX idx_customers_router_id
ON customers (router_id);

-- 6. Customers table - Index for PPPoE username lookups
-- Used in: PPPoE monitoring, RADIUS sync
CREATE INDEX idx_customers_pppoe_username
ON customers (pppoe_username);

-- 7. Customers table - Index for technician assignment
-- Used in: notifyTechnicianNewCustomer
CREATE INDEX idx_customers_technician_id
ON customers (technician_id);

-- 8. Routers table - Index for IP address lookups
-- Used in: MikroTik API connections
CREATE INDEX idx_routers_ip_address
ON routers (ip_address);

-- 9. Settings table - Index for key lookups (already PRIMARY KEY but ensure)
-- Used in: getSettings() - called very frequently
-- PRIMARY KEY already exists on setting_key

-- 10. Payments table - If exists, index for invoice lookups
-- Used in: payment history, reconciliation
CREATE INDEX idx_payments_invoice_id
ON payments (invoice_id);

-- 11. Payments table - Index for customer + date reporting
CREATE INDEX idx_payments_customer_paid
ON payments (customer_id, paid_at);

-- 12. Activity Log table - Index for user activity lookups
-- Used in: admin activity logs
CREATE INDEX idx_activity_log_user_created
ON activity_log (user_id, created_at);

-- 13. Activity Log table - Index for IP-based audit
CREATE INDEX idx_activity_log_ip_created
ON activity_log (ip_address, created_at);

-- 14. Packages table - Index for active packages
CREATE INDEX idx_packages_is_active
ON packages (is_active);

-- 15. Tickets table - Index for status + customer
CREATE INDEX idx_tickets_customer_status
ON tickets (customer_id, status);

-- 16. Tickets table - Index for technician assignment
CREATE INDEX idx_tickets_technician_status
ON tickets (technician_id, status);

-- Additional: Consider adding FULLTEXT index for customer search if needed
-- ALTER TABLE customers ADD FULLTEXT idx_customers_search (name, phone, address, pppoe_username);