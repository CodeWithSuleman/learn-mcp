import { describe, expect, it } from "vitest";
import { withDatabase } from "../src/db";
import { asOwner } from "./owner";

// The Worker's database role (db/migrations/0005_connector_role.sql).
const ROLE = "stockroom_connector";

describe("the connector role", () => {
  it("is the role the Worker's own connection acts as", async () => {
    const user = await withDatabase(async (c) => (await c.query<{ u: string }>("SELECT current_user AS u")).rows[0]?.u);
    expect(user).toBe(ROLE);
  });

  it("can't bypass row-level security, and has no other special power", async () => {
    const { rows } = await withDatabase((c) =>
      c.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1", [ROLE]),
    );
    expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false }]);
  });

  it("would be caught if someone gave it BYPASSRLS", async () => {
    // Proof that the check above can fail. Test database only, and rolled back.
    const bypass = await asOwner(async (c) => {
      await c.query("BEGIN");
      try {
        await c.query(`ALTER ROLE ${ROLE} BYPASSRLS`);
        return (await c.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE])).rows[0]?.rolbypassrls;
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(bypass).toBe(true);
  });

  it("belongs to no other role, so it can't borrow one's rights", async () => {
    const { rows } = await asOwner((c) =>
      c.query("SELECT roleid::regrole::text AS role FROM pg_auth_members WHERE member = $1::regrole", [ROLE]),
    );
    expect(rows).toEqual([]);
  });

  // Looks at EVERY table outside Postgres's own schemas, so a table added
  // later, or a right granted by accident, changes this list and fails.
  it("has exactly these rights on tables and nothing more", async () => {
    const { rows } = await asOwner((c) =>
      c.query<{ t: string; rights: string }>(
        `SELECT n.nspname || '.' || k.relname AS t, string_agg(p, ',' ORDER BY p) AS rights
           FROM pg_class k
           JOIN pg_namespace n ON n.oid = k.relnamespace
          CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
          WHERE k.relkind IN ('r','p','v','m','f') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
            AND has_table_privilege($1, k.oid, p)
          GROUP BY 1`,
        [ROLE],
      ),
    );
    expect(Object.fromEntries(rows.map((r) => [r.t, r.rights]))).toEqual({
      "public.categories": "SELECT",
      "public.customers": "SELECT",
      "public.products": "SELECT",
      "public.orders": "INSERT,SELECT",
      "public.order_items": "INSERT,SELECT",
      "staging.flat_sales": "SELECT",
    });
  });

  it.each([
    ["create a table", "CREATE TABLE should_never_exist (id integer)", /permission denied for schema public/],
    ["add a column", "ALTER TABLE orders ADD COLUMN x integer", /must be owner/],
    ["drop a table", "DROP TABLE order_items", /must be owner/],
    ["empty a table", "TRUNCATE order_items", /permission denied/],
    ["change an order", "UPDATE orders SET order_date = order_date", /permission denied/],
    ["delete an order", "DELETE FROM orders", /permission denied/],
    ["read the migration records", "SELECT * FROM schema_migrations", /permission denied/],
  ])("is refused when it tries to %s", async (_what, sql, error) => {
    await expect(withDatabase((c) => c.query(sql))).rejects.toThrow(error);
  });
});
