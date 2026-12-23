import { describe, expect, it } from "vitest";
import { inTransaction, withDatabase } from "../src/db";
import { asOwner } from "./owner";
import { applyMigrations, checksum, type Migration } from "../scripts/migrations.ts";

// These run in the Workers runtime and talk to the test run's own Postgres
// (PGlite, see test/global-setup.ts) through pg, the same way the deployed
// Worker talks to Neon. Nothing here is mocked.

describe("the pg connection (src/db.ts)", () => {
  it("runs a real query against Postgres from the Workers runtime", async () => {
    const version = await withDatabase(async (client) => (await client.query<{ v: string }>("SELECT version() AS v")).rows[0]?.v);
    expect(version).toMatch(/^PostgreSQL \d+/);
  });

  it("puts an error listener on every Client, so a dropped connection is logged, not a crash", async () => {
    const listeners = await withDatabase(async (client) => client.listenerCount("error"));
    expect(listeners).toBeGreaterThanOrEqual(1);
  });

  it("turns a bad SQL statement into a normal error, and the next request still works", async () => {
    await expect(withDatabase((client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    const one = await withDatabase(async (client) => (await client.query<{ n: number }>("SELECT 1 AS n")).rows[0]?.n);
    expect(one).toBe(1);
  });

  it("a read transaction refuses any write, so a read-only tool can never change data", async () => {
    await expect(
      inTransaction("read", (client) => client.query("CREATE TABLE should_never_exist (id integer)")),
    ).rejects.toThrow(/read-only transaction/);
    const exists = await withDatabase(async (client) => (await client.query("SELECT to_regclass('should_never_exist') AS t")).rows[0]?.t);
    expect(exists).toBeNull();
  });

  it("has the schema_migrations table that npm run db:migrate records into", async () => {
    const columns = await asOwner(async (client) =>
      (
        await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_name = 'schema_migrations' ORDER BY ordinal_position`,
        )
      ).rows.map((r) => r.column_name),
    );
    expect(columns).toEqual(["filename", "checksum", "applied_at"]);
  });
});

describe("the migration runner (scripts/migrations.ts)", () => {
  // Its own tracking table and tables, so it never touches the real schema.
  const TABLE = "test_runner_migrations";
  const first: Migration = {
    name: "0001_customers.sql",
    sql: `CREATE TABLE runner_customers (
            customer_id integer PRIMARY KEY,
            name        text    NOT NULL
          );`,
  };
  const second: Migration = {
    name: "0002_orders.sql",
    sql: `CREATE TABLE runner_orders (
            order_id    integer PRIMARY KEY,
            customer_id integer NOT NULL REFERENCES runner_customers (customer_id)
          );`,
  };

  it("applies files in number order, whatever order they are given in, and records each one", async () => {
    const result = await asOwner((client) => applyMigrations(client, [second, first], TABLE));
    expect(result).toEqual({ applied: ["0001_customers.sql", "0002_orders.sql"], skipped: [] });

    const rows = await asOwner(async (client) => (await client.query(`SELECT filename, checksum FROM ${TABLE} ORDER BY filename`)).rows);
    expect(rows).toEqual([
      { filename: first.name, checksum: await checksum(first.sql) },
      { filename: second.name, checksum: await checksum(second.sql) },
    ]);
  });

  it("skips files that already ran", async () => {
    const result = await asOwner((client) => applyMigrations(client, [first, second], TABLE));
    expect(result).toEqual({ applied: [], skipped: ["0001_customers.sql", "0002_orders.sql"] });
  });

  it("gives a file the same checksum with Windows line endings", async () => {
    expect(await checksum(first.sql.replaceAll("\n", "\r\n"))).toBe(await checksum(first.sql));
  });

  it("refuses to run when a file that already ran was edited", async () => {
    const edited = { ...first, sql: `${first.sql}\n-- edited later` };
    await expect(asOwner((client) => applyMigrations(client, [edited, second], TABLE))).rejects.toThrow(
      /0001_customers\.sql was changed after it ran/,
    );
  });

  it("rolls a failing file back completely and records nothing for it", async () => {
    const broken: Migration = {
      name: "0003_broken.sql",
      sql: "CREATE TABLE runner_half_done (id integer); SELECT * FROM no_such_table;",
    };
    await expect(asOwner((client) => applyMigrations(client, [first, second, broken], TABLE))).rejects.toThrow(
      /0003_broken\.sql failed and was rolled back/,
    );
    const state = await asOwner(async (client) => ({
      recorded: (await client.query(`SELECT 1 FROM ${TABLE} WHERE filename = '0003_broken.sql'`)).rows.length,
      table: (await client.query("SELECT to_regclass('runner_half_done') AS t")).rows[0]?.t,
    }));
    expect(state).toEqual({ recorded: 0, table: null });
  });

  it("rejects a file name that is not a numbered migration", async () => {
    await expect(asOwner((client) => applyMigrations(client, [{ name: "add-orders.sql", sql: "" }], TABLE))).rejects.toThrow(
      /is not a migration name/,
    );
  });

  it("created real keys: the foreign key refuses an order for a customer that doesn't exist", async () => {
    await asOwner((client) => client.query("INSERT INTO runner_customers VALUES (1, 'Karachi Foods')"));
    await asOwner((client) => client.query("INSERT INTO runner_orders VALUES (100, 1)"));
    await expect(asOwner((client) => client.query("INSERT INTO runner_orders VALUES (101, 999)"))).rejects.toThrow(/foreign key/);
    await expect(asOwner((client) => client.query("INSERT INTO runner_customers VALUES (1, 'Duplicate')"))).rejects.toThrow(
      /duplicate key/,
    );
  });
});
