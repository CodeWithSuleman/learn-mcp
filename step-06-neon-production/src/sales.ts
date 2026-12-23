import type { Client } from "pg";

// The sales queries behind describe_schema, answer_business_question and
// compare_designs. get_sales_summary (src/orders.ts) uses the questions too.
//
// Rules every query here follows:
// - The SQL is fixed. The model picks a question from a list and may pass a
//   date range and a limit, which go in as parameters ($1, $2, ...), never
//   pasted into the SQL text. The model can never send SQL.
// - $1 is always the caller's company (org_id), from the verified token.
//   Every query on a business table filters on it, and every join matches
//   org_id too, so no answer can mix in another company's rows.
// - Results are small: top lists take a limit (at most 24), and every other
//   list stops at MAX_ROWS.

const MAX_ROWS = 100;

export const PKR = "PKR (Pakistani rupees)";

// The five normalized tables, in the order a reader meets them.
export const SALES_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

const TABLE_DESCRIPTIONS: Record<(typeof SALES_TABLES)[number], string> = {
  categories: "Product categories, each name stored once per company.",
  customers: "The shops a company sells to, with one email and one current city each.",
  products: "What a company sells, each in one category, with today's list price.",
  orders: "One row per order: which customer, on which date.",
  order_items:
    "One row per product on an order, with the quantity and the unit price at the time of sale (kept on purpose, because list prices change).",
};

// ---------------------------------------------------------------- schema

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
}
export interface SchemaConstraint {
  name: string;
  definition: string;
}
export interface SchemaTable {
  name: string;
  description: string;
  rowsInYourCompany: number;
  columns: SchemaColumn[];
  primaryKey: string;
  foreignKeys: SchemaConstraint[];
  unique: SchemaConstraint[];
  checks: SchemaConstraint[];
}

export async function describeSchema(db: Client, orgId: string): Promise<SchemaTable[]> {
  // The structure comes from Postgres's own catalog, so it is always the
  // real, current schema. Structure is the same for every company; only the
  // row counts are per company.
  const columns = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
      ORDER BY table_name, ordinal_position`,
    [SALES_TABLES],
  );
  const constraints = await db.query<{ table_name: string; name: string; type: string; definition: string }>(
    `SELECT c.relname AS table_name, k.conname AS name, k.contype AS type, pg_get_constraintdef(k.oid) AS definition
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'f', 'u', 'c')
      ORDER BY c.relname, k.contype, k.conname`,
    [SALES_TABLES],
  );
  const counts = await db.query<Record<(typeof SALES_TABLES)[number], number>>(
    `SELECT (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
            (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
    [orgId],
  );

  return SALES_TABLES.map((table) => {
    const mine = constraints.rows.filter((k) => k.table_name === table);
    const of = (type: string) => mine.filter((k) => k.type === type).map(({ name, definition }) => ({ name, definition }));
    return {
      name: table,
      description: TABLE_DESCRIPTIONS[table],
      rowsInYourCompany: counts.rows[0]?.[table] ?? 0,
      columns: columns.rows
        .filter((c) => c.table_name === table)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
      primaryKey: of("p")[0]?.definition ?? "",
      foreignKeys: of("f"),
      unique: of("u"),
      checks: of("c"),
    };
  });
}

// ---------------------------------------------------------------- questions

// Every order line of the company in the date range. $1 company, $2 from,
// $3 to (both may be NULL). Each question starts from this. Because lines
// already holds one company's rows only, a later join to it on customer_id or
// product_id stays inside the company; joins to the tables themselves match
// org_id as well.
const LINES = `
  WITH lines AS (
    SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
           i.quantity * i.unit_price AS amount
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
  )`;

interface Question {
  title: string;
  // Shown to the model in the tool description, so it can pick the right one.
  description: string;
  usesLimit: boolean;
  // True when a start date would give a wrong answer, so it is not applied.
  ignoresFrom?: boolean;
  sql: string;
}

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "revenue and number of orders for each month",
    usesLimit: false,
    // The inner query keeps the NEWEST months, the outer one puts them in order.
    sql: `${LINES}
      SELECT * FROM (
        SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
               count(DISTINCT order_id)::int  AS orders,
               round(sum(amount), 2)::float8  AS revenue
          FROM lines GROUP BY 1 ORDER BY 1 DESC LIMIT ${MAX_ROWS}
      ) newest ORDER BY month`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "the best-selling products by revenue, with units sold (uses limit)",
    usesLimit: true,
    sql: `${LINES}
      SELECT p.name AS product, sum(l.quantity)::int AS units, round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
       GROUP BY p.product_id, p.name
       ORDER BY revenue DESC, product
       LIMIT $4`,
  },
  top_customers: {
    title: "Top customers by revenue",
    description: "the customers who bought the most, with their city and order count (uses limit)",
    usesLimit: true,
    sql: `${LINES}
      SELECT c.name AS customer, c.city, count(DISTINCT l.order_id)::int AS orders, round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY c.customer_id, c.name, c.city
       ORDER BY revenue DESC, customer
       LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "revenue and units for each product category",
    usesLimit: false,
    sql: `${LINES}
      SELECT g.name AS category, sum(l.quantity)::int AS units, round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN products p   ON p.org_id = $1 AND p.product_id = l.product_id
        JOIN categories g ON g.org_id = $1 AND g.category_id = p.category_id
       GROUP BY g.category_id, g.name
       ORDER BY revenue DESC, category
       LIMIT ${MAX_ROWS}`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "revenue and customers for each city (the customer's current city)",
    usesLimit: false,
    sql: `${LINES}
      SELECT c.city, count(DISTINCT c.customer_id)::int AS customers, round(sum(l.amount), 2)::float8 AS revenue
        FROM lines l
        JOIN customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY c.city
       ORDER BY revenue DESC, c.city
       LIMIT ${MAX_ROWS}`,
  },
  average_order_value: {
    title: "Average order value",
    description: "number of orders, total revenue and the average revenue per order",
    usesLimit: false,
    sql: `${LINES}
      SELECT count(DISTINCT order_id)::int AS orders,
             coalesce(round(sum(amount), 2), 0)::float8 AS revenue,
             coalesce(round(sum(amount) / nullif(count(DISTINCT order_id), 0), 2), 0)::float8 AS average_order_value
        FROM lines`,
  },
  orders_per_customer: {
    title: "Orders per customer",
    description: "every customer with their number of orders and last order date in the range, including customers with no orders",
    usesLimit: false,
    sql: `${LINES},
      per_customer AS (
        SELECT customer_id, count(DISTINCT order_id)::int AS orders, max(order_date) AS last_order
          FROM lines GROUP BY customer_id
      )
      SELECT c.name AS customer, c.city, coalesce(p.orders, 0) AS orders, p.last_order::text AS last_order
        FROM customers c
        LEFT JOIN per_customer p ON p.customer_id = c.customer_id
       WHERE c.org_id = $1
       ORDER BY orders DESC, customer
       LIMIT ${MAX_ROWS}`,
  },
  inactive_customers: {
    title: "Customers with no order in the last 90 days",
    description:
      "customers whose last order is more than 90 days before the end of the range (or the company's latest order), or who never ordered. Only the end date (to) is used",
    usesLimit: false,
    // Activity is measured back from the end of the range, so orders before a
    // start date still count: otherwise a customer who ordered just before it
    // would wrongly look like one who never ordered.
    ignoresFrom: true,
    sql: `${LINES},
      range_end AS (
        SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      )
      SELECT c.name AS customer, c.city, max(l.order_date)::text AS last_order,
             (SELECT day FROM range_end) - max(l.order_date) AS days_since_last_order
        FROM customers c
        LEFT JOIN lines l ON l.customer_id = c.customer_id
       WHERE c.org_id = $1
       GROUP BY c.customer_id, c.name, c.city
      HAVING max(l.order_date) IS NULL OR max(l.order_date) < (SELECT day FROM range_end) - 90
       ORDER BY last_order NULLS FIRST, customer
       LIMIT ${MAX_ROWS}`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    description: "products whose unit price changed between orders, with the lowest, highest and today's list price",
    usesLimit: false,
    sql: `${LINES}
      SELECT p.name AS product,
             min(l.unit_price)::float8 AS lowest_price,
             max(l.unit_price)::float8 AS highest_price,
             p.list_price::float8      AS list_price_today,
             count(DISTINCT l.unit_price)::int AS prices
        FROM lines l
        JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
       GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT l.unit_price) > 1
       ORDER BY product
       LIMIT ${MAX_ROWS}`,
  },
  products_not_sold: {
    title: "Products with no sales",
    description: "products in the catalogue that were not sold at all in the range",
    usesLimit: false,
    sql: `${LINES}
      SELECT p.name AS product, g.name AS category, p.list_price::float8 AS list_price
        FROM products p
        JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
        LEFT JOIN lines l ON l.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.product_id, p.name, g.name, p.list_price
      HAVING count(l.product_id) = 0
       ORDER BY product
       LIMIT ${MAX_ROWS}`,
  },
} as const satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

export interface Answer {
  question: QuestionName;
  title: string;
  currency: string;
  from: string | null;
  to: string | null;
  rows: Row[];
  // The list reached MAX_ROWS, so there may be rows it doesn't show.
  mayBeCutOff: boolean;
}

export async function answerQuestion(
  db: Client,
  orgId: string,
  question: QuestionName,
  options: { from?: string; to?: string; limit: number },
): Promise<Answer> {
  const q: Question = QUESTIONS[question];
  const from = q.ignoresFrom ? null : (options.from ?? null);
  const to = options.to ?? null;
  const params: unknown[] = [orgId, from, to];
  if (q.usesLimit) params.push(options.limit);
  const { rows } = await db.query<Row>(q.sql, params);
  return { question, title: q.title, currency: PKR, from, to, rows, mayBeCutOff: rows.length >= MAX_ROWS };
}

// ---------------------------------------------------------------- compare designs

// The same question asked twice: of the old spreadsheet (staging.flat_sales,
// Stockroom's sample data, the same for everyone) the way someone with only
// the spreadsheet would ask it, and of the caller's company's normalized
// tables. The differences are the anomalies normalization removed.

interface Comparison {
  title: string;
  description: string;
  key: string;
  value: string;
  spreadsheetSql: string;
  normalizedSql: string;
  // Explains what a difference means, for the model to pass on.
  anomaly: string;
}

// A spreadsheet row whose price and quantity are single plain numbers. The
// rows with lists in a cell ("165.00, 1450.00") can't be added up without
// splitting text first, so a naive total skips them.
const PLAIN = `unit_price ~ '^[0-9]+(\\.[0-9]+)?$' AND quantity ~ '^[0-9]+$'`;

export const COMPARISONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "monthly revenue: the spreadsheet can't total the rows with several products in one cell",
    key: "month",
    value: "revenue",
    spreadsheetSql: `
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue
        FROM staging.flat_sales WHERE ${PLAIN} GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
        FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 GROUP BY 1 ORDER BY 1`,
    anomaly:
      "1NF: some spreadsheet cells hold several products, prices and quantities ('165.00, 1450.00'). A total over the spreadsheet must skip those rows, so the months they fall in come out too low. The normalized order_items has one product per row, so nothing is skipped.",
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "revenue per category: the spreadsheet has misspelled and combined category names",
    key: "category",
    value: "revenue",
    spreadsheetSql: `
      SELECT product_category AS category, round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue
        FROM staging.flat_sales WHERE ${PLAIN} GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT g.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
        FROM order_items i
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id
       WHERE i.org_id = $1 GROUP BY 1 ORDER BY 1`,
    anomaly:
      "Update anomaly: the category is typed on every row, so 'Oil' and 'Edible Oil' became two categories and Edible Oil's total is split between them. 1NF: rows with several products in one cell (categories such as 'Groceries, Beverages') can't be totalled and are skipped. In the normalized design each category name is stored once, every product must point at one, and every order line has one product.",
  },
  product_list: {
    title: "The product list",
    description: "the list of products: the spreadsheet treats a cell with several products as one 'product'",
    key: "product",
    value: "times_sold",
    spreadsheetSql: `
      SELECT product_name AS product, count(*)::int AS times_sold
        FROM staging.flat_sales GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT p.name AS product, count(i.product_id)::int AS times_sold
        FROM products p
        LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
       WHERE p.org_id = $1 GROUP BY p.product_id, p.name ORDER BY 1`,
    anomaly:
      "1NF: a cell such as 'Sugar 1kg, Black Tea 950g' counts as a product of its own in the spreadsheet, and those sales are missing from Sugar and Black Tea. Insert anomaly: a product only exists in the spreadsheet once someone orders it; the products table can hold products with no sales.",
  },
  customer_cities: {
    title: "Each customer's city",
    description: "where each customer is: the spreadsheet gives one customer two cities",
    key: "customer",
    value: "city",
    spreadsheetSql: `
      SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS city
        FROM staging.flat_sales GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY 1`,
    anomaly:
      "Update anomaly: the city is typed on every order line, so when Al-Madina Store moved to Rawalpindi on 1 July 2026, some rows were updated and some were not. The spreadsheet now gives it two cities. In customers each customer has exactly one row, so a move is one update.",
  },
} as const satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface Difference {
  key: string;
  spreadsheet: Cell;
  normalized: Cell;
}

export interface ComparisonResult {
  question: ComparisonName;
  title: string;
  spreadsheetRows: number;
  normalizedRows: number;
  spreadsheetRowsSkipped: number;
  differences: Difference[];
  differencesShown: number;
  differencesTotal: number;
  anomaly: string;
}

const MAX_DIFFERENCES = 25;

export async function compareDesigns(db: Client, orgId: string, question: ComparisonName): Promise<ComparisonResult | null> {
  const c: Comparison = COMPARISONS[question];

  // Comparing only makes sense if the company holds the sample: the
  // spreadsheet is Stockroom's sample, the same for everyone.
  const { rows: has } = await db.query<{ orders: number }>("SELECT count(*)::int AS orders FROM orders WHERE org_id = $1", [orgId]);
  if (!has[0]?.orders) return null;

  const sheet = (await db.query<Row>(c.spreadsheetSql)).rows;
  const normal = (await db.query<Row>(c.normalizedSql, [orgId])).rows;
  const { rows: skipped } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM staging.flat_sales WHERE NOT (${PLAIN})`);

  const left = new Map(sheet.map((r) => [String(r[c.key]), r[c.value] ?? null]));
  const right = new Map(normal.map((r) => [String(r[c.key]), r[c.value] ?? null]));
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
  const all: Difference[] = [];
  for (const key of keys) {
    const a = left.has(key) ? (left.get(key) ?? null) : null;
    const b = right.has(key) ? (right.get(key) ?? null) : null;
    if (a !== b) all.push({ key, spreadsheet: a, normalized: b });
  }

  const usesPrices = question === "monthly_revenue" || question === "revenue_by_category";
  return {
    question,
    title: c.title,
    spreadsheetRows: sheet.length,
    normalizedRows: normal.length,
    spreadsheetRowsSkipped: usesPrices ? (skipped[0]?.n ?? 0) : 0,
    differences: all.slice(0, MAX_DIFFERENCES),
    differencesShown: Math.min(all.length, MAX_DIFFERENCES),
    differencesTotal: all.length,
    anomaly: c.anomaly,
  };
}
