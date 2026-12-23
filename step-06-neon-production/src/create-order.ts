import type { Client } from "pg";

// The query side of create_order. Run it inside forTenant with
// { write: true } (src/tenant.ts): the order and its lines are then saved together or not at all.
// $1 is always the caller's company, from the verified token.

export interface NewOrder {
  customerEmail: string;
  date: string;
  items: { product: string; quantity: number }[];
}

export interface CreatedOrder {
  orderNumber: string;
  date: string;
  customer: string;
  customerEmail: string;
  city: string;
  items: { product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
}

// Something in the request the caller can fix. The message says what and how,
// and nothing was saved.
export class OrderError extends Error {}

// How many product names an error may list, so it stays short.
const MAX_SUGGESTIONS = 20;

// Today in Pakistan, where Stockroom's customers trade. The Worker's own clock
// is UTC, which is still on yesterday until 5 in the morning there.
export function todayInPakistan(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(now);
}

// First check everything, then save.
export async function createOrder(db: Client, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  const checked = await checkOrder(db, orgId, order);
  return saveOrder(db, orgId, order.date, checked);
}

interface CheckedOrder {
  customer: { customer_id: number; name: string; email: string; city: string };
  lines: { productId: number; quantity: number }[];
}

// Finds the customer and the products, or throws an OrderError that names
// everything the caller must fix. It writes nothing.
async function checkOrder(db: Client, orgId: string, order: NewOrder): Promise<CheckedOrder> {
  // Collect every problem before answering, so the caller can fix them all in
  // one go instead of meeting them one call at a time.
  const problems: string[] = [];
  if (order.date > todayInPakistan()) problems.push(`The date ${order.date} is in the future. Use today's date or an earlier one.`);

  const customers = await db.query<CheckedOrder["customer"]>(
    "SELECT customer_id, name, email, city FROM customers WHERE org_id = $1 AND email = lower($2)",
    [orgId, order.customerEmail],
  );
  const customer = customers.rows[0];
  if (!customer) {
    // The same words whether no company has this customer or another one does.
    problems.push(`No customer has the email ${order.customerEmail}. Find the right one with list_orders, which shows each customer's email.`);
  }

  // Names must match fully (in any case). A near match is never picked for the
  // caller, because the wrong product would be sold.
  const names = order.items.map((i) => i.product.toLowerCase());
  const products = await db.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, names],
  );
  const lines: CheckedOrder["lines"] = [];
  const unknown: string[] = [];
  for (const item of order.items) {
    const matches = products.rows.filter((p) => p.name.toLowerCase() === item.product.toLowerCase());
    // Two products may differ only in upper and lower case: then only the exact name will do.
    const match = matches.find((p) => p.name === item.product) ?? (matches.length === 1 ? matches[0] : undefined);
    if (match) lines.push({ productId: match.product_id, quantity: item.quantity });
    else unknown.push(item.product);
  }
  const ids = new Set(lines.map((l) => l.productId));
  if (new Set(names).size < names.length || ids.size < lines.length) {
    problems.push("The same product is listed more than once. List each product once, with the quantities added together.");
  }
  if (unknown.length > 0) {
    const known = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT $2", [
      orgId,
      MAX_SUGGESTIONS,
    ]);
    const list = known.rows.map((p) => p.name).join(", ");
    problems.push(
      `No product is named ${unknown.map((n) => `"${n}"`).join(", ")}. ` +
        (list ? `Use a product's full name. Products include: ${list}.` : "This company has no products yet."),
    );
  }
  if (problems.length > 0 || !customer) throw new OrderError(problems.join(" "));
  return { customer, lines };
}

async function saveOrder(db: Client, orgId: string, orderDate: string, { customer, lines }: CheckedOrder): Promise<CreatedOrder> {
  // One order at a time per company, so two calls can't take the same number.
  // The lock ends with the transaction, which is the only kind of lock that is
  // safe on Hyperdrive's shared connections. Another company never waits.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('create_order:' || $1, 0))", [orgId]);
  // Numbers in any other style than SO-1234 are left alone and not counted.
  const inserted = await db.query<{ order_id: number; orderNumber: string; date: string }>(
    `INSERT INTO orders (org_id, order_number, customer_id, order_date)
     SELECT $1, 'SO-' || (coalesce(max(substring(order_number FROM '^SO-([0-9]{1,9})$')::bigint), 1000) + 1), $2::int, $3::date
       FROM orders WHERE org_id = $1
     RETURNING order_id, order_number AS "orderNumber", order_date::text AS date`,
    [orgId, customer.customer_id, orderDate],
  );
  const { order_id, orderNumber, date } = inserted.rows[0]!;

  // unit_price is a copy of today's list price, made by the database in the
  // same statement. It never comes from the caller, and it stays as it is when
  // the list price changes later (see 0004_third_normal_form.sql).
  const saved = await db.query<{ product: string; quantity: number; unitPrice: number; lineTotal: number }>(
    `WITH wanted AS (
       SELECT * FROM unnest($3::int[], $4::int[]) WITH ORDINALITY AS w (product_id, quantity, position)
     ), saved AS (
       INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, p.product_id, w.quantity, p.list_price
         FROM wanted w
         JOIN products p ON p.org_id = $1 AND p.product_id = w.product_id
       RETURNING product_id, quantity, unit_price
     )
     SELECT p.name AS product, s.quantity, s.unit_price::float8 AS "unitPrice", (s.quantity * s.unit_price)::float8 AS "lineTotal"
       FROM saved s
       JOIN wanted w ON w.product_id = s.product_id
       JOIN products p ON p.org_id = $1 AND p.product_id = s.product_id
      ORDER BY w.position`,
    [orgId, order_id, lines.map((l) => l.productId), lines.map((l) => l.quantity)],
  );
  // A product deleted since the check above would silently drop its line.
  if (saved.rows.length !== lines.length) throw new OrderError("A product on this order was just removed. Check the products and try again.");

  const total = Math.round(saved.rows.reduce((sum, i) => sum + i.lineTotal, 0) * 100) / 100;
  return { orderNumber, date, customer: customer.name, customerEmail: customer.email, city: customer.city, items: saved.rows, total };
}
