import { describe, expect, it } from "vitest";
import { withDatabase } from "../src/db";
import { copyDemoSales, DEMO_ORG } from "../scripts/seed.ts";

// The normalization migrations (0002 to 0004) on the test run's own Postgres.
// Changes that tests make on purpose are rolled back, except the seed test,
// which uses a company id no other test reads.

type Row = Record<string, unknown>;
const q = (sql: string, params?: unknown[]) => withDatabase(async (c) => (await c.query(sql, params)).rows as Row[]);
const one = async (sql: string, params?: unknown[]) => (await q(sql, params))[0] ?? {};

// Runs fn in a transaction that is always rolled back, and returns the error
// message if fn failed.
async function failureOf(fn: (run: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<unknown>) {
  return withDatabase(async (client) => {
    await client.query("BEGIN");
    try {
      await fn((sql, params) => client.query(sql, params));
      return "no error";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

describe("1NF: staging.sales_1nf", () => {
  it("has one product per row: the 4 list rows became 9, so 393 lines became 398", async () => {
    expect(await one("SELECT count(*)::int AS n FROM staging.sales_1nf")).toEqual({ n: 398 });
    expect(await one("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%'")).toEqual({ n: 0 });
  });

  it("keeps every unit sold: the total quantity matches the spreadsheet's", async () => {
    const flat = await one(
      `SELECT sum(trim(x.qty)::int)::int AS units
         FROM staging.flat_sales f, unnest(string_to_array(f.quantity, ',')) AS x(qty)`,
    );
    const firstNf = await one("SELECT sum(quantity)::int AS units FROM staging.sales_1nf");
    expect(firstNf).toEqual(flat);
  });
});

describe("2NF: orders, products and order lines split by what they depend on", () => {
  it("has one row per order, per product and per order line", async () => {
    expect(
      await one(`SELECT (SELECT count(*) FROM staging.orders_2nf)::int      AS orders,
                        (SELECT count(*) FROM staging.products_2nf)::int    AS products,
                        (SELECT count(*) FROM staging.order_lines_2nf)::int AS lines`),
    ).toEqual({ orders: 196, products: 13, lines: 398 });
  });

  it("loses nothing: joining the three back together gives the 1NF table", async () => {
    const missing = await one(
      `SELECT count(*)::int AS n FROM (
         SELECT order_number, order_date, customer_name, customer_email, customer_city,
                product_name, product_category, unit_price, quantity FROM staging.sales_1nf
         EXCEPT
         SELECT o.order_number, o.order_date, o.customer_name, o.customer_email, o.customer_city,
                p.product_name, p.product_category, l.unit_price, l.quantity
           FROM staging.order_lines_2nf l
           JOIN staging.orders_2nf   o USING (order_number)
           JOIN staging.products_2nf p USING (product_name)) AS diff`,
    );
    expect(missing).toEqual({ n: 0 });
  });
});

describe("3NF: the final tables, in the demo company", () => {
  it("has 8 categories, 10 customers, 13 products, 196 orders and 398 order lines", async () => {
    expect(
      await one(
        `SELECT (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
                (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
                (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
                (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
                (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
        [DEMO_ORG],
      ),
    ).toEqual({ categories: 8, customers: 10, products: 13, orders: 196, order_items: 398 });
  });

  it("stores each customer once, so Al-Madina Store has one city and Karachi Foods one email", async () => {
    const rows = await q(
      "SELECT name, email, city FROM customers WHERE org_id = $1 AND name IN ('Al-Madina Store', 'Karachi Foods') ORDER BY name",
      [DEMO_ORG],
    );
    expect(rows).toEqual([
      { name: "Al-Madina Store", email: "almadina.store@gmail.com", city: "Rawalpindi" },
      { name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" },
    ]);
  });

  it("files Cooking Oil under one category, Edible Oil", async () => {
    expect(
      await one(
        `SELECT c.name FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1 AND p.name = 'Cooking Oil 5L'`,
        [DEMO_ORG],
      ),
    ).toEqual({ name: "Edible Oil" });
  });

  it("keeps each sale's own price: Basmati Rice sold at 2,450 and 2,650, and lists at 2,650 today", async () => {
    const prices = await q(
      `SELECT DISTINCT i.unit_price::text AS price FROM order_items i
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE i.org_id = $1 AND p.name = 'Basmati Rice 5kg' ORDER BY 1`,
      [DEMO_ORG],
    );
    expect(prices).toEqual([{ price: "2450.00" }, { price: "2650.00" }]);
    expect(await one("SELECT list_price::text AS price FROM products WHERE org_id = $1 AND name = 'Basmati Rice 5kg'", [DEMO_ORG])).toEqual({
      price: "2650.00",
    });
  });

  it("gives the same revenue as the spreadsheet, to the rupee", async () => {
    const flat = await one(
      `SELECT sum(trim(x.price)::numeric * trim(x.qty)::int)::text AS revenue
         FROM staging.flat_sales f,
              unnest(string_to_array(f.unit_price, ','), string_to_array(f.quantity, ',')) AS x(price, qty)`,
    );
    const normalized = await one("SELECT sum(unit_price * quantity)::text AS revenue FROM order_items WHERE org_id = $1", [DEMO_ORG]);
    expect(normalized).toEqual(flat);
  });

  it("fixes the insert anomaly: a product can exist before anyone orders it", async () => {
    const result = await failureOf(async (run) => {
      await run(
        `INSERT INTO products (org_id, category_id, name, list_price)
         SELECT $1, category_id, 'Olive Oil 1L', 3200 FROM categories WHERE org_id = $1 AND name = 'Edible Oil'`,
        [DEMO_ORG],
      );
    });
    expect(result).toBe("no error");
  });

  it("fixes the delete anomaly: deleting a customer's only order keeps the customer and the product", async () => {
    const after = await withDatabase(async (c) => {
      await c.query("BEGIN");
      try {
        await c.query(
          `DELETE FROM orders WHERE org_id = $1 AND customer_id =
             (SELECT customer_id FROM customers WHERE org_id = $1 AND name = 'Green Valley Retail')`,
          [DEMO_ORG],
        );
        return (
          await c.query(
            `SELECT (SELECT count(*) FROM customers WHERE org_id = $1 AND name = 'Green Valley Retail')::int AS customer,
                    (SELECT count(*) FROM products  WHERE org_id = $1 AND name = 'Saffron 1g')::int          AS product`,
            [DEMO_ORG],
          )
        ).rows[0];
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(after).toEqual({ customer: 1, product: 1 });
  });
});

describe("constraints", () => {
  it("refuses a quantity of 0, a negative price and a badly formed email", async () => {
    expect(
      await failureOf((run) => run("UPDATE order_items SET quantity = 0 WHERE org_id = $1", [DEMO_ORG])),
    ).toMatch(/order_items_quantity_check/);
    expect(await failureOf((run) => run("UPDATE products SET list_price = -1 WHERE org_id = $1", [DEMO_ORG]))).toMatch(
      /products_list_price_check/,
    );
    expect(
      await failureOf((run) =>
        run("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'No Email', 'not-an-email', 'Karachi')", [DEMO_ORG]),
      ),
    ).toMatch(/customers_email_check/);
  });

  it("refuses a second customer with the same email in one company, but allows it in another", async () => {
    expect(
      await failureOf((run) =>
        run("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'orders@karachifoods.pk', 'Karachi')", [DEMO_ORG]),
      ),
    ).toMatch(/duplicate key value violates unique constraint "customers_org_id_email_key"/);
    expect(
      await failureOf((run) =>
        run("INSERT INTO customers (org_id, name, email, city) VALUES ('org_other', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi')"),
      ),
    ).toBe("no error");
  });
});

describe("the company is in every key", () => {
  it("refuses an order in one company that points at another company's customer", async () => {
    const result = await failureOf(async (run) => {
      // Another company's order, naming the demo company's customer id.
      await run(
        `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT 'org_attacker', 'SO-9999', customer_id, DATE '2026-12-01'
           FROM customers WHERE org_id = $1 LIMIT 1`,
        [DEMO_ORG],
      );
    });
    expect(result).toMatch(/violates foreign key constraint "orders_org_id_customer_id_fkey"/);
  });

  it("refuses an order line that points at another company's product", async () => {
    const result = await failureOf(async (run) => {
      await run("INSERT INTO categories (org_id, name) VALUES ('org_attacker', 'Spices')");
      await run(
        `INSERT INTO customers (org_id, name, email, city) VALUES ('org_attacker', 'Shop', 'shop@example.com', 'Lahore')`,
      );
      await run(
        `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT 'org_attacker', 'SO-1', customer_id, DATE '2026-12-01' FROM customers WHERE org_id = 'org_attacker'`,
      );
      await run(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT 'org_attacker', o.order_id, p.product_id, 1, 100
           FROM orders o, products p
          WHERE o.org_id = 'org_attacker' AND p.org_id = $1 LIMIT 1`,
        [DEMO_ORG],
      );
    });
    expect(result).toMatch(/violates foreign key constraint "order_items_org_id_product_id_fkey"/);
  });
});

describe("the seed script (scripts/seed.ts)", () => {
  const MINE = "org_test_seed_target";

  it("copies the demo company into an empty company, with every row pointing only inside it", async () => {
    const result = await withDatabase((c) => copyDemoSales(c, MINE));
    expect(result).toEqual({ categories: 8, customers: 10, products: 13, orders: 196, orderItems: 398 });

    // Same revenue, and no row of the copy points at a demo row: the joins
    // below match on org_id too, so a cross-company pointer would drop out.
    const revenue = async (org: string) =>
      (
        await one(
          `SELECT sum(i.unit_price * i.quantity)::text AS r
             FROM order_items i
             JOIN orders o    ON o.org_id = i.org_id AND o.order_id = i.order_id
             JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
            WHERE i.org_id = $1`,
          [org],
        )
      ).r;
    expect(await revenue(MINE)).toBe(await revenue(DEMO_ORG));
  });

  it("refuses to copy into a company that already has data, and changes nothing", async () => {
    await expect(withDatabase((c) => copyDemoSales(c, MINE))).rejects.toThrow(/already has rows in categories/);
    expect(await one("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [MINE])).toEqual({ n: 196 });
  });

  it("refuses the demo company itself and anything that isn't a company id", async () => {
    await expect(withDatabase((c) => copyDemoSales(c, DEMO_ORG))).rejects.toThrow(/demo company itself/);
    await expect(withDatabase((c) => copyDemoSales(c, "x'; DROP TABLE orders; --"))).rejects.toThrow(/does not look like a company id/);
  });
});
