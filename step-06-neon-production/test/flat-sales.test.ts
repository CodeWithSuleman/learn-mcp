import { describe, expect, it } from "vitest";
import { withDatabase } from "../src/db";

// staging.flat_sales is the old spreadsheet, loaded by 0001_flat_sales.sql.
// These tests pin down the problems it was built to show, so the normalized
// tables in the next migrations can prove they fix them. Anything that
// changes data runs in a transaction that is rolled back, so the sample
// stays the same for every other test.

async function inRolledBackTransaction<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>) {
  return withDatabase(async (client) => {
    await client.query("BEGIN");
    try {
      return await fn(async (sql, params) => (await client.query(sql, params)).rows);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

describe("staging.flat_sales, the old spreadsheet", () => {
  it("holds a year of order lines, from December 2025 to November 2026", async () => {
    const [row] = await withDatabase(async (c) =>
      (
        await c.query(
          `SELECT count(*)::int AS lines, count(DISTINCT order_number)::int AS orders,
                  min(order_date)::text AS first, max(order_date)::text AS last
             FROM staging.flat_sales`,
        )
      ).rows,
    );
    expect(row).toMatchObject({ first: "2025-12-01" });
    expect(row?.last >= "2026-11-01" && row?.last <= "2026-11-30").toBe(true);
    expect(row?.lines).toBeGreaterThan(300);
    expect(row?.orders).toBeGreaterThan(150);
  });

  it("breaks 1NF: some cells hold several products", async () => {
    const rows = await withDatabase(async (c) =>
      (await c.query("SELECT product_name FROM staging.flat_sales WHERE product_name LIKE '%,%'")).rows,
    );
    expect(rows.length).toBe(4);
  });

  it("update anomaly: one customer has two cities and another has two emails", async () => {
    const rows = await withDatabase(async (c) =>
      (
        await c.query(
          `SELECT customer_name,
                  count(DISTINCT customer_city)::int  AS cities,
                  count(DISTINCT customer_email)::int AS emails
             FROM staging.flat_sales
            GROUP BY customer_name
           HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_email) > 1
            ORDER BY customer_name`,
        )
      ).rows,
    );
    expect(rows).toEqual([
      { customer_name: "Al-Madina Store", cities: 2, emails: 1 },
      { customer_name: "Karachi Foods", cities: 1, emails: 2 },
    ]);
  });

  it("insert anomaly: a new product can't be added until someone orders it", async () => {
    await expect(
      inRolledBackTransaction((q) =>
        q(
          `INSERT INTO staging.flat_sales (product_name, product_category, unit_price, quantity)
           VALUES ('Olive Oil 1L', 'Edible Oil', '3200.00', '0')`,
        ),
      ),
    ).rejects.toThrow(/null value in column "order_number"/);
  });

  it("delete anomaly: deleting Green Valley's only order forgets the customer and the Saffron product", async () => {
    const after = await inRolledBackTransaction(async (q) => {
      await q("DELETE FROM staging.flat_sales WHERE customer_name = 'Green Valley Retail'");
      const [counts] = await q(
        `SELECT count(*) FILTER (WHERE customer_name = 'Green Valley Retail')::int AS customer_rows,
                count(*) FILTER (WHERE product_name = 'Saffron 1g')::int           AS saffron_rows
           FROM staging.flat_sales`,
      );
      return counts;
    });
    expect(after).toEqual({ customer_rows: 0, saffron_rows: 0 });
  });
});
