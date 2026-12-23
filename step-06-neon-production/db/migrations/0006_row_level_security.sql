-- 0006_row_level_security: the database itself keeps companies apart
-- (book lessons 19.8 to 19.10).
--
-- Until now each query had to remember WHERE org_id = $1. From here on
-- Postgres checks every row as well: a query that forgets its filter still
-- sees only the company set for its transaction.
--
-- The company comes from the setting app.tenant_id, which the Worker sets with
-- set_config('app.tenant_id', <company>, true), for one transaction only
-- (src/tenant.ts). If nobody set it, current_setting(..., true) gives NULL (or
-- '' on a connection that had it before). Neither equals any org_id, so the
-- query sees nothing: a forgotten company fails closed.
--
-- ENABLE turns the policies on. FORCE holds the table's owner to them too. A
-- role with BYPASSRLS still skips them, and Neon gives neondb_owner that
-- right, which is one more reason the Worker never signs in as the owner.
--
-- Each policy has no TO, so it covers every role, and no FOR, so it covers
-- reading, adding, changing and deleting:
-- - USING decides which existing rows a statement can see;
-- - WITH CHECK decides which new or changed rows it may write.
-- Add a second policy with care: policies are joined with OR, so another one
-- can only show more rows, never fewer.
--
-- From now on, a migration that reads or changes business rows must first say
-- which company it works for, in the same file:
--   SELECT set_config('app.tenant_id', 'org_demo_stockroom', true);

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE empties a whole table, every company's rows, and no policy applies
-- to it. So nobody keeps the right, not even the owner who runs this file, and
-- tables made later start without it. (An owner can always grant it back to
-- itself. This stops accidents, not a determined owner.)
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_connector, CURRENT_USER;
ALTER DEFAULT PRIVILEGES REVOKE TRUNCATE ON TABLES FROM CURRENT_USER;
