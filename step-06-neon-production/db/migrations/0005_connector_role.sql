-- 0005_connector_role: the Worker's own database role.
--
-- Until now the Worker connected as the owner role, which can change or drop
-- any table. From here on there are two roles:
-- - the OWNER runs migrations and seeds from your computer, never the Worker;
-- - the CONNECTOR is the only role the Worker uses. It can do exactly what
--   the tools need and nothing else.
--
-- The role is made here, in SQL, and not in the Neon console: a role made in
-- the console or the API joins neon_superuser and gets BYPASSRLS, which skips
-- every row-level security policy.
--
-- There is no password here on purpose, because git keeps this file forever.
-- A role without a password can't sign in. scripts/connector-password.ts
-- sets one, a different one on each branch.
CREATE ROLE stockroom_connector LOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Nobody but the owner may create objects in the public schema. (This is the
-- default since Postgres 15; said again here so it never depends on that.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;

-- Read the five business tables. Insert orders and their lines, for
-- create_order. No UPDATE, DELETE or TRUNCATE: no tool needs them, and a
-- later migration can grant one when a tool does.
GRANT SELECT ON categories, customers, products, orders, order_items TO stockroom_connector;
GRANT INSERT ON orders, order_items TO stockroom_connector;

-- compare_designs also reads the old sample spreadsheet. It holds no
-- company's data (it has no org_id): it is the same sample for everyone.
-- The other staging tables stay closed.
GRANT USAGE ON SCHEMA staging TO stockroom_connector;
GRANT SELECT ON staging.flat_sales TO stockroom_connector;
