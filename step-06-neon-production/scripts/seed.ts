// Copies the demo company's sales data into a real company, so a signed-in
// account has something to look at. Kept free of files and drivers, like
// scripts/migrations.ts, so the tests can run it on PGlite.
import type { SqlRunner } from "./migrations.ts";

export const DEMO_ORG = "org_demo_stockroom";

// Better Auth organization ids are short strings of letters, digits, "_" and "-".
export const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface SeedResult {
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
}

const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

// Row-level security lets a transaction see and write one company at a time, so
// one statement can't read the demo company and write yours. So this reads the
// demo rows first, switches company, then writes. It sets the company exactly
// as the Worker does (src/tenant.ts), so it also works for an owner that can't
// skip the policies.
export async function copyDemoSales(db: SqlRunner, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" does not look like a company id.`);
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself. Give your own company's id.");

  const actAs = (company: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
  await db.query("BEGIN");
  try {
    await actAs(DEMO_ORG);
    // Rows refer to each other by their natural keys (category name, customer
    // email, product name, order number), which are UNIQUE per company,
    // because the copy gets new ids. Dates and prices travel as text, so
    // nothing is rounded on the way.
    const read = async (sql: string) => JSON.stringify((await db.query(sql, [DEMO_ORG])).rows);
    const demo = {
      categories: await read("SELECT name FROM categories WHERE org_id = $1"),
      customers: await read("SELECT name, email, city FROM customers WHERE org_id = $1"),
      products: await read(
        `SELECT p.name, g.name AS category, p.list_price::text AS list_price
           FROM products p JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
          WHERE p.org_id = $1`,
      ),
      orders: await read(
        `SELECT o.order_number, c.email, o.order_date::text AS order_date
           FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1`,
      ),
      items: await read(
        `SELECT o.order_number, p.name AS product, i.quantity, i.unit_price::text AS unit_price
           FROM order_items i
           JOIN orders o   ON o.org_id = i.org_id AND o.order_id = i.order_id
           JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
          WHERE i.org_id = $1`,
      ),
    };

    await actAs(orgId);
    // Never mix the sample into real data, and never copy twice.
    for (const table of TABLES) {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
      if (Number(rows[0]?.n) > 0) {
        throw new Error(`Company ${orgId} already has rows in ${table}. The seed only fills an empty company, so nothing was copied.`);
      }
    }

    const write = async (sql: string, rows: string) => (await db.query(sql, [orgId, rows])).rows.length;
    const result: SeedResult = {
      categories: await write(
        `INSERT INTO categories (org_id, name)
         SELECT $1, d.name FROM jsonb_to_recordset($2::jsonb) AS d (name text) ORDER BY d.name
         RETURNING 1`,
        demo.categories,
      ),
      customers: await write(
        `INSERT INTO customers (org_id, name, email, city)
         SELECT $1, d.name, d.email, d.city
           FROM jsonb_to_recordset($2::jsonb) AS d (name text, email text, city text) ORDER BY d.email
         RETURNING 1`,
        demo.customers,
      ),
      products: await write(
        `INSERT INTO products (org_id, category_id, name, list_price)
         SELECT $1, g.category_id, d.name, d.list_price
           FROM jsonb_to_recordset($2::jsonb) AS d (name text, category text, list_price numeric)
           JOIN categories g ON g.org_id = $1 AND g.name = d.category
          ORDER BY d.name
         RETURNING 1`,
        demo.products,
      ),
      orders: await write(
        `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT $1, d.order_number, c.customer_id, d.order_date
           FROM jsonb_to_recordset($2::jsonb) AS d (order_number text, email text, order_date date)
           JOIN customers c ON c.org_id = $1 AND c.email = d.email
          ORDER BY d.order_date, d.order_number
         RETURNING 1`,
        demo.orders,
      ),
      orderItems: await write(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, d.quantity, d.unit_price
           FROM jsonb_to_recordset($2::jsonb) AS d (order_number text, product text, quantity integer, unit_price numeric)
           JOIN orders o   ON o.org_id = $1 AND o.order_number = d.order_number
           JOIN products p ON p.org_id = $1 AND p.name = d.product
         RETURNING 1`,
        demo.items,
      ),
    };
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
