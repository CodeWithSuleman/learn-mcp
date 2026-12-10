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

export async function copyDemoSales(db: SqlRunner, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" does not look like a company id.`);
  if (orgId === DEMO_ORG) throw new Error("That is the demo company itself. Give your own company's id.");

  await db.query("BEGIN");
  try {
    // Never mix the sample into real data, and never copy twice.
    for (const table of TABLES) {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
      if (Number(rows[0]?.n) > 0) {
        throw new Error(`Company ${orgId} already has rows in ${table}. The seed only fills an empty company, so nothing was copied.`);
      }
    }

    // New ids are made for the copy, so rows are matched by their natural
    // keys (category name, customer email, product name, order number),
    // which are UNIQUE per company. Each copied row points only at rows of
    // the new company: the composite foreign keys would refuse anything else.
    const params = [orgId, DEMO_ORG];
    const categories = await db.query(
      `INSERT INTO categories (org_id, name)
       SELECT $1, name FROM categories WHERE org_id = $2 ORDER BY category_id
       RETURNING 1`,
      params,
    );
    const customers = await db.query(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1, name, email, city FROM customers WHERE org_id = $2 ORDER BY customer_id
       RETURNING 1`,
      params,
    );
    const products = await db.query(
      `INSERT INTO products (org_id, category_id, name, list_price)
       SELECT $1, tc.category_id, p.name, p.list_price
         FROM products p
         JOIN categories dc ON dc.org_id = $2 AND dc.category_id = p.category_id
         JOIN categories tc ON tc.org_id = $1 AND tc.name = dc.name
        WHERE p.org_id = $2
        ORDER BY p.product_id
       RETURNING 1`,
      params,
    );
    const orders = await db.query(
      `INSERT INTO orders (org_id, order_number, customer_id, order_date)
       SELECT $1, o.order_number, tc.customer_id, o.order_date
         FROM orders o
         JOIN customers dc ON dc.org_id = $2 AND dc.customer_id = o.customer_id
         JOIN customers tc ON tc.org_id = $1 AND tc.email = dc.email
        WHERE o.org_id = $2
        ORDER BY o.order_id
       RETURNING 1`,
      params,
    );
    const orderItems = await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, t_o.order_id, t_p.product_id, i.quantity, i.unit_price
         FROM order_items i
         JOIN orders   d_o ON d_o.org_id = $2 AND d_o.order_id = i.order_id
         JOIN orders   t_o ON t_o.org_id = $1 AND t_o.order_number = d_o.order_number
         JOIN products d_p ON d_p.org_id = $2 AND d_p.product_id = i.product_id
         JOIN products t_p ON t_p.org_id = $1 AND t_p.name = d_p.name
        WHERE i.org_id = $2
       RETURNING 1`,
      params,
    );
    await db.query("COMMIT");
    return {
      categories: categories.rows.length,
      customers: customers.rows.length,
      products: products.rows.length,
      orders: orders.rows.length,
      orderItems: orderItems.rows.length,
    };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
