import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoSales } from "../scripts/seed.ts";
import { connect, signUp, type Connection } from "./auth";
import { callTool, type ToolCallResponse } from "./mcp";
import { asOwner } from "./owner";

// list_orders and get_sales_summary through the real /mcp endpoint.
// - Sana's and Hina's companies each hold a copy of the sample (196 orders).
// - Omar's company has no sales.
let sana: Connection;
let hina: Connection;
let omar: Connection;

type Order = { orderNumber: string; date: string; customer: string; customerEmail: string; products: number; units: number; total: number };
type Page = { orders: Order[]; nextCursor: string | null };
type Summary = {
  totalOrders: number;
  totalRevenue: number;
  rows: { name: string; city: string | null; orders: number | null; units: number | null; revenue: number }[];
  moreRows: boolean;
  otherRevenue: number;
};

// The spreadsheet's total, worked out in the step 05 tests.
const TOTAL = 9286425;

beforeAll(async () => {
  sana = await connect(await signUp("sana@orders.example"));
  hina = await connect(await signUp("hina@orders.example"));
  omar = await connect(await signUp("omar@orders.example"));
  await asOwner((db) => copyDemoSales(db, sana.orgId));
  await asOwner((db) => copyDemoSales(db, hina.orgId));
});

const list = (args: Record<string, unknown> = {}, who = sana) => callTool<Page>("list_orders", args, 1, who.accessToken);
const summarize = (args: Record<string, unknown>, who = sana) => callTool<Summary>("get_sales_summary", args, 1, who.accessToken);
const pageOf = async (args?: Record<string, unknown>, who?: Connection) => (await list(args, who)).result!.structuredContent!;
const summaryOf = async (args: Record<string, unknown>, who?: Connection) => (await summarize(args, who)).result!.structuredContent!;
const message = (r: ToolCallResponse) => r.error?.message ?? r.result?.content[0]?.text ?? "";
const sum = (numbers: number[]) => Math.round(numbers.reduce((a, b) => a + b, 0) * 100) / 100;

async function everyPage(args: Record<string, unknown>) {
  const orders: Order[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await pageOf({ ...args, ...(cursor && { cursor }) });
    orders.push(...page.orders);
    cursor = page.nextCursor;
  } while (cursor);
  return orders;
}

describe("list_orders", () => {
  it("returns 20 orders by default, newest first, with a cursor for more", async () => {
    const page = await pageOf();
    expect(page.orders).toHaveLength(20);
    expect(page.nextCursor).toBeTruthy();
    const dates = page.orders.map((o) => o.date);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("pages through all 196 orders once each, and their totals add up to all sales", async () => {
    const orders = await everyPage({ limit: 50 });
    expect(orders).toHaveLength(196);
    expect(new Set(orders.map((o) => o.orderNumber)).size).toBe(196);
    expect(sum(orders.map((o) => o.total))).toBe(TOTAL);
  });

  it("does not repeat or skip an order when a newer one arrives between two pages", async () => {
    const before = (await pageOf({ limit: 10 }, hina)).orders.map((o) => o.orderNumber);
    const first = await pageOf({ limit: 5 }, hina);
    await asOwner((db) =>
      db.query(
        `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT $1, 'SO-NEW', min(customer_id), DATE '2026-12-20' FROM customers WHERE org_id = $1`,
        [hina.orgId],
      ),
    );
    const second = await pageOf({ limit: 5, cursor: first.nextCursor }, hina);
    expect([...first.orders, ...second.orders].map((o) => o.orderNumber)).toEqual(before);
  });

  it("filters by date range, both ends included", async () => {
    const orders = await everyPage({ from: "2025-12-01", to: "2025-12-05", limit: 50 });
    expect(orders.map((o) => o.orderNumber)).toEqual(["SO-1002", "SO-1001"]);
  });

  it("filters by part of a customer's name or a whole email, in any case", async () => {
    const byName = await everyPage({ customer: "quetta WHOLE", limit: 50 });
    const byEmail = await everyPage({ customer: "Accounts@QuettaWholesale.pk", limit: 50 });
    expect(byName.length).toBeGreaterThan(0);
    expect(new Set(byName.map((o) => o.customer))).toEqual(new Set(["Quetta Wholesale"]));
    expect(byEmail).toEqual(byName);
  });

  it("filters by product and still gives the whole order's total", async () => {
    const saffron = await everyPage({ product: "saffron", limit: 50 });
    expect(saffron.length).toBeGreaterThan(0);
    expect(saffron.length).toBeLessThan(196);
    const all = await everyPage({ limit: 50 });
    for (const order of saffron) expect(all).toContainEqual(order);
  });

  it("treats % and _ as plain characters, not wildcards", async () => {
    for (const customer of ["%", "_"]) expect((await pageOf({ customer })).orders).toEqual([]);
  });

  it("refuses a broken cursor, and a cursor used with other filters", async () => {
    const { nextCursor } = await pageOf({ limit: 5 });
    const broken = await list({ cursor: "not-a-cursor" });
    expect(broken.result?.isError).toBe(true);
    expect(message(broken)).toContain("cursor is not valid");
    const other = await list({ cursor: nextCursor, customer: "quetta" });
    expect(other.result?.isError).toBe(true);
    expect(message(other)).toContain("other filters");
  });

  it("shows nothing to another company, not even through someone else's cursor", async () => {
    expect((await pageOf({}, omar)).orders).toEqual([]);
    const { nextCursor } = await pageOf({ limit: 5 });
    const stolen = await list({ cursor: nextCursor, limit: 5 }, omar);
    expect(stolen.result?.isError).toBe(true);
    // The same words as a broken cursor, so it doesn't reveal that the order exists.
    expect(message(stolen)).toBe(message(await list({ cursor: "not-a-cursor" }, omar)));
  });

  it("refuses a limit over 50, a bad date and a reversed range", async () => {
    expect(message(await list({ limit: 51 }))).toContain("limit must be a whole number from 1 to 50");
    expect(message(await list({ from: "31/07/2026" }))).toContain("dates must look like");
    expect(message(await list({ from: "2026-09-01", to: "2026-01-01" }))).toContain("from must be on or before to");
  });

  it("keeps the largest page small enough for a model: under 12,000 characters of text", async () => {
    const response = await list({ limit: 50 });
    expect(response.result?.structuredContent?.orders).toHaveLength(50);
    expect(message(response).length).toBeLessThan(12_000);
  });
});

describe("get_sales_summary", () => {
  it.each(["month", "product", "customer"])("by %s: the rows and the rest add up to all sales", async (groupBy) => {
    const s = await summaryOf({ groupBy, limit: 5 });
    expect(s.totalOrders).toBe(196);
    expect(s.totalRevenue).toBe(TOTAL);
    expect(s.rows).toHaveLength(5);
    expect(s.moreRows).toBe(true);
    expect(sum([...s.rows.map((r) => r.revenue), s.otherRevenue])).toBe(TOTAL);
  });

  it("by month shows all 12 months by default, oldest first, and keeps the latest when limited", async () => {
    const all = await summaryOf({ groupBy: "month" });
    expect(all.rows.map((r) => r.name)[0]).toBe("2025-12");
    expect(all.rows).toHaveLength(12);
    expect(all).toMatchObject({ moreRows: false, otherRevenue: 0 });
    expect((await summaryOf({ groupBy: "month", limit: 2 })).rows.map((r) => r.name)).toEqual(["2026-10", "2026-11"]);
  });

  it("by month keeps the newest months of a company with more than 100 of them", async () => {
    const zara = await connect(await signUp("zara@orders.example"));
    await asOwner(async (db) => {
      await copyDemoSales(db, zara.orgId); // 2025-12 to 2026-11
      // One order of 10 PKR in each of the 120 months before that.
      await db.query(
        `WITH old AS (
           INSERT INTO orders (org_id, order_number, customer_id, order_date)
           SELECT $1, 'OLD-' || n, (SELECT min(customer_id) FROM customers WHERE org_id = $1), DATE '2025-12-01' - n * INTERVAL '1 month'
             FROM generate_series(1, 120) AS n
           RETURNING order_id
         )
         INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, order_id, (SELECT min(product_id) FROM products WHERE org_id = $1), 1, 10 FROM old`,
        [zara.orgId],
      );
    });
    const s = await summaryOf({ groupBy: "month", limit: 2 }, zara);
    expect(s.rows.map((r) => r.name)).toEqual(["2026-10", "2026-11"]);
    expect(sum([...s.rows.map((r) => r.revenue), s.otherRevenue])).toBe(TOTAL + 1200);
    // The question tool stops at 100 months, and says so.
    const answer = await callTool<{ rows: { month: string }[]; mayBeCutOff: boolean }>("answer_business_question", { question: "monthly_revenue" }, 1, zara.accessToken);
    expect(answer.result?.structuredContent?.rows.at(-1)?.month).toBe("2026-11");
    expect(answer.result?.structuredContent?.mayBeCutOff).toBe(true);
    expect(message(answer)).toContain("there may be more");
  });

  it("agrees with list_orders for the same customer and dates", async () => {
    const range = { from: "2026-01-01", to: "2026-06-30" };
    const top = (await summaryOf({ groupBy: "customer", limit: 1, ...range })).rows[0]!;
    const orders = await everyPage({ customer: top.name, limit: 50, ...range });
    expect(orders).toHaveLength(top.orders!);
    expect(sum(orders.map((o) => o.total))).toBe(top.revenue);
  });

  it("gives a company with no sales zero totals and no rows", async () => {
    const response = await summarize({ groupBy: "product" }, omar);
    expect(response.result?.structuredContent).toMatchObject({ totalOrders: 0, totalRevenue: 0, rows: [], moreRows: false, otherRevenue: 0 });
    expect(message(response)).toContain("No sales found");
  });

  it("refuses an unknown grouping and a limit over 24", async () => {
    expect(message(await summarize({ groupBy: "salesperson" }))).toContain("groupBy must be one of: month, product, customer");
    expect(message(await summarize({ groupBy: "month", limit: 25 }))).toContain("limit must be a whole number from 1 to 24");
  });
});
