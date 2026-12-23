import { connect, signUp, type Connection } from "./auth";
import { callTool, type ToolCallResponse } from "./mcp";
import { asOwner } from "./owner";

// Two companies built to expose any mix-up, for data-matrix.test.ts and
// query-check.test.ts:
// - Every row of Bravo's is recognisable: its names, its order numbers, and a
//   price nobody else has. Alpha must never see any of them.
// - Both use the SAME ids for their categories, customers, products and
//   orders, which real data never does. So a join that matches ids but forgets
//   org_id finds Bravo's row as well, instead of being right by luck.
export interface Companies {
  alpha: Connection;
  bravo: Connection;
}

export const ALPHA_EMAIL = "orders@alpha.example";
export const BRAVO_EMAIL = "orders@bravo.example";

const ID = 900_001;

interface Spec {
  name: string;
  email: string;
  price: number;
  // number, date, quantity, price paid
  orders: [string, string, number, number][];
}

async function addSales(orgId: string, s: Spec) {
  await asOwner(async (db) => {
    const run = (sql: string, params: unknown[]) => db.query(sql, [orgId, ...params]);
    await run("INSERT INTO categories (org_id, category_id, name) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3)", [ID, `${s.name} Grains`]);
    await run(
      `INSERT INTO customers (org_id, customer_id, name, email, city) OVERRIDING SYSTEM VALUE
       VALUES ($1, $2::int, $3 || ' Shop', $4, $3 || ' City'), ($1, $2::int + 1, $3 || ' Idle', 'idle.' || $4, $3 || ' City')`,
      [ID, s.name, s.email],
    );
    await run(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price) OVERRIDING SYSTEM VALUE
       VALUES ($1, $2::int, $2::int, $3 || ' Rice', $4), ($1, $2::int + 1, $2::int, $3 || ' Unsold', $4)`,
      [ID, s.name, s.price],
    );
    for (const [i, [number, date, quantity, price]] of s.orders.entries()) {
      await run("INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5)", [ID + i, number, ID, date]);
      await run("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)", [ID + i, ID, quantity, price]);
    }
  });
}

// Alpha sold 2 x 100 and 1 x 90 = 290 in total.
export const addAlphaSales = (c: Connection) =>
  addSales(c.orgId, { name: "ALPHA", email: ALPHA_EMAIL, price: 100, orders: [["SO-1001", "2026-01-15", 2, 100], ["SO-1002", "2026-02-15", 1, 90]] });
export const addBravoSales = (c: Connection) =>
  addSales(c.orgId, { name: "BRAVO", email: BRAVO_EMAIL, price: 7777.77, orders: [["SO-5001", "2026-01-20", 3, 7777.77], ["SO-5002", "2026-11-20", 1, 6666.66]] });

export async function signUpBoth(suffix: string): Promise<Companies> {
  return {
    alpha: await connect(await signUp(`alpha@${suffix}.example`)),
    bravo: await connect(await signUp(`bravo@${suffix}.example`)),
  };
}

// Anything that would show one of Bravo's rows in an answer to Alpha.
export const traceOfBravo = (c: Companies) => new RegExp(`bravo|7777\\.77|6666\\.66|SO-500|${c.bravo.orgId}`, "i");

// Every way Alpha can ask each read-only tool, with something of Alpha's own
// that the answer must hold. Without that, a tool that answers "nothing" to
// everyone would pass. The data matrix fails if a tool is missing here.
export const READ_CALLS: { tool: string; args: Record<string, unknown>; own: string }[] = [
  { tool: "describe_schema", args: {}, own: '"rowsInYourCompany":2' },
  { tool: "answer_business_question", args: { question: "monthly_revenue" }, own: '"revenue":200' },
  { tool: "answer_business_question", args: { question: "top_products" }, own: "ALPHA Rice" },
  { tool: "answer_business_question", args: { question: "top_customers" }, own: "ALPHA Shop" },
  { tool: "answer_business_question", args: { question: "revenue_by_category" }, own: "ALPHA Grains" },
  { tool: "answer_business_question", args: { question: "revenue_by_city" }, own: "ALPHA City" },
  { tool: "answer_business_question", args: { question: "average_order_value" }, own: '"revenue":290' },
  { tool: "answer_business_question", args: { question: "orders_per_customer" }, own: "ALPHA Idle" },
  { tool: "answer_business_question", args: { question: "inactive_customers" }, own: "ALPHA Idle" },
  { tool: "answer_business_question", args: { question: "price_changes" }, own: "ALPHA Rice" },
  { tool: "answer_business_question", args: { question: "products_not_sold" }, own: "ALPHA Unsold" },
  { tool: "compare_designs", args: { question: "monthly_revenue" }, own: '"normalized":200' },
  { tool: "compare_designs", args: { question: "revenue_by_category" }, own: "ALPHA Grains" },
  { tool: "compare_designs", args: { question: "product_list" }, own: "ALPHA Rice" },
  { tool: "compare_designs", args: { question: "customer_cities" }, own: "ALPHA Shop" },
  { tool: "list_orders", args: {}, own: "SO-1001" },
  { tool: "list_orders", args: { limit: 1 }, own: "SO-1002" },
  { tool: "list_orders", args: { customer: ALPHA_EMAIL, product: "rice" }, own: "SO-1001" },
  { tool: "list_orders", args: { customer: "bravo" }, own: '"orders":[]' },
  { tool: "list_orders", args: { product: "bravo" }, own: '"orders":[]' },
  { tool: "get_sales_summary", args: { groupBy: "month" }, own: '"totalRevenue":290' },
  { tool: "get_sales_summary", args: { groupBy: "product" }, own: "ALPHA Rice" },
  { tool: "get_sales_summary", args: { groupBy: "customer" }, own: "ALPHA Shop" },
  { tool: "list_company_members", args: {}, own: "alpha@" },
];

export const callName = (c: { tool: string; args: Record<string, unknown> }) => `${c.tool} ${JSON.stringify(c.args)}`;
export const answerText = (r: ToolCallResponse) => JSON.stringify(r.error ?? r.result);

export async function askAll(who: Connection): Promise<Map<string, string>> {
  const answers = new Map<string, string>();
  for (const c of READ_CALLS) answers.set(callName(c), answerText(await callTool(c.tool, c.args, 1, who.accessToken)));
  return answers;
}
