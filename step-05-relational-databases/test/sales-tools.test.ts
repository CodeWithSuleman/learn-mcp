import { beforeAll, describe, expect, it } from "vitest";
import { withDatabase } from "../src/db";
import { copyDemoSales } from "../scripts/seed.ts";
import { connect, signUp, type Connection } from "./auth";
import { callTool, type ToolCallResponse } from "./mcp";

// The three sales tools, called through the Worker's real /mcp endpoint by
// signed-in users, against the test run's own Postgres.
// - Sana's company holds a copy of the sample sales (as after db:seed-company).
// - Omar's company is new and has no sales at all.
let sana: Connection;
let omar: Connection;

type Row = Record<string, string | number | null>;
type Answer = {
  question: string;
  from: string | null;
  rows: Row[];
};

beforeAll(async () => {
  sana = await connect(await signUp("sana@stockroom-tools.example"));
  omar = await connect(await signUp("omar@other-company.example"));
  await withDatabase((db) => copyDemoSales(db, sana.orgId));
});

const ask = (args: Record<string, unknown>, who = () => sana) =>
  callTool<Answer>("answer_business_question", args, 1, who().accessToken);

function failed(response: ToolCallResponse) {
  return response.error !== undefined || response.result?.isError === true;
}
function message(response: ToolCallResponse) {
  return response.error?.message ?? response.result?.content[0]?.text ?? "";
}
const ordersIn = async (orgId: string) =>
  withDatabase(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]?.n);

describe("describe_schema", () => {
  it("lists the five tables with columns, keys and the caller's own row counts", async () => {
    const response = await callTool<{ tables: { name: string; rowsInYourCompany: number; primaryKey: string; foreignKeys: { definition: string }[] }[] }>(
      "describe_schema",
      {},
      1,
      sana.accessToken,
    );
    const tables = response.result?.structuredContent?.tables ?? [];
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    const orderItems = tables.find((t) => t.name === "order_items");
    expect(orderItems?.primaryKey).toBe("PRIMARY KEY (org_id, order_id, product_id)");
    expect(orderItems?.foreignKeys.map((k) => k.definition)).toContain(
      "FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id) ON DELETE CASCADE",
    );
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(196);
  });

  it("counts only the caller's company: a new company sees the same tables with 0 rows", async () => {
    const response = await callTool<{ tables: { rowsInYourCompany: number }[] }>("describe_schema", {}, 1, omar.accessToken);
    expect(response.result?.structuredContent?.tables.map((t) => t.rowsInYourCompany)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("answer_business_question", () => {
  it("monthly_revenue: 12 months that add up to the spreadsheet's total", async () => {
    const rows = (await ask({ question: "monthly_revenue" })).result?.structuredContent?.rows ?? [];
    expect(rows).toHaveLength(12);
    expect(rows[0]?.month).toBe("2025-12");
    const total = rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    expect(Math.round(total * 100) / 100).toBe(9286425);
  });

  it("top_products honours the limit and sorts by revenue", async () => {
    const rows = (await ask({ question: "top_products", limit: 3 })).result?.structuredContent?.rows ?? [];
    expect(rows).toHaveLength(3);
    expect(Number(rows[0]?.revenue)).toBeGreaterThanOrEqual(Number(rows[1]?.revenue));
  });

  it("a date range narrows the answer: Basmati Rice only sold at the new price from August", async () => {
    const all = (await ask({ question: "price_changes" })).result?.structuredContent?.rows ?? [];
    expect(all).toContainEqual({ product: "Basmati Rice 5kg", lowest_price: 2450, highest_price: 2650, list_price_today: 2650, prices: 2 });

    const later = (await ask({ question: "price_changes", from: "2026-08-01" })).result?.structuredContent?.rows ?? [];
    expect(later.map((r) => r.product)).not.toContain("Basmati Rice 5kg");
  });

  it("inactive_customers ignores a start date, so an order just before it still counts", async () => {
    const whole = (await ask({ question: "inactive_customers" })).result?.structuredContent;
    const late = (await ask({ question: "inactive_customers", from: "2026-11-01" })).result?.structuredContent;
    // Every sample customer ordered in the last 90 days, but not all in November.
    expect(whole?.rows).toEqual([]);
    expect(late?.rows).toEqual([]);
    expect(late?.from).toBeNull();
  });

  it("answers every one of the ten questions without an error", async () => {
    for (const question of [
      "monthly_revenue",
      "top_products",
      "top_customers",
      "revenue_by_category",
      "revenue_by_city",
      "average_order_value",
      "orders_per_customer",
      "inactive_customers",
      "price_changes",
      "products_not_sold",
    ]) {
      const response = await ask({ question });
      expect(failed(response), `${question}: ${message(response)}`).toBe(false);
    }
  });

  it("only sees the caller's company: a new company gets no rows, never another company's", async () => {
    const monthly = (await ask({ question: "monthly_revenue" }, () => omar)).result;
    expect(monthly?.structuredContent?.rows).toEqual([]);
    expect(monthly?.content[0]?.text).toContain("nothing found");
    const customers = (await ask({ question: "top_customers", limit: 20 }, () => omar)).result?.structuredContent?.rows;
    expect(customers).toEqual([]);
  });

  it("refuses an unknown question, a bad date, a reversed range and a limit over 20", async () => {
    expect(failed(await ask({ question: "drop_all_tables" }))).toBe(true);
    expect(message(await ask({ question: "monthly_revenue", from: "31/07/2026" }))).toContain("dates must look like");
    expect(message(await ask({ question: "monthly_revenue", from: "2026-09-01", to: "2026-01-01" }))).toContain(
      "from must be on or before to",
    );
    expect(message(await ask({ question: "top_products", limit: 50 }))).toContain("limit must be a whole number from 1 to 20");
  });

  it("never runs SQL from the model: an extra sql field is ignored and nothing changes", async () => {
    const before = await ordersIn(sana.orgId);
    const response = await ask({ question: "average_order_value", sql: "DELETE FROM orders" });
    expect(failed(response)).toBe(false);
    expect(await ordersIn(sana.orgId)).toBe(before);
  });
});

describe("compare_designs", () => {
  type Comparison = {
    differences: { key: string; spreadsheet: string | number | null; normalized: string | number | null }[];
    spreadsheetRowsSkipped: number;
    anomaly: string;
  };
  const compare = (question: string, who = () => sana) =>
    callTool<Comparison>("compare_designs", { question }, 1, who().accessToken);

  it("customer_cities: the spreadsheet gives Al-Madina Store two cities, the normalized design one", async () => {
    const result = (await compare("customer_cities")).result?.structuredContent;
    expect(result?.differences).toEqual([{ key: "Al-Madina Store", spreadsheet: "Lahore / Rawalpindi", normalized: "Rawalpindi" }]);
    expect(result?.anomaly).toContain("Update anomaly");
  });

  it("monthly_revenue: the spreadsheet skips the 4 rows with lists, so 4 months come out too low", async () => {
    const result = (await compare("monthly_revenue")).result?.structuredContent;
    expect(result?.spreadsheetRowsSkipped).toBe(4);
    expect(result?.differences).toHaveLength(4);
    for (const d of result?.differences ?? []) expect(Number(d.spreadsheet)).toBeLessThan(Number(d.normalized));
  });

  it("revenue_by_category: 'Oil' is a category of its own in the spreadsheet, and Edible Oil comes out too low", async () => {
    const differences = (await compare("revenue_by_category")).result?.structuredContent?.differences ?? [];
    const oil = differences.find((d) => d.key === "Oil");
    expect(oil?.normalized).toBeNull();
    expect(Number(oil?.spreadsheet)).toBeGreaterThan(0);
    const edible = differences.find((d) => d.key === "Edible Oil");
    expect(Number(edible?.spreadsheet)).toBeLessThan(Number(edible?.normalized));
  });

  it("product_list: a cell with two products counts as a product in the spreadsheet", async () => {
    const differences = (await compare("product_list")).result?.structuredContent?.differences ?? [];
    expect(differences).toContainEqual({ key: "Sugar 1kg, Black Tea 950g", spreadsheet: 1, normalized: null });
  });

  it("tells a company with no sales data that there is nothing to compare", async () => {
    const response = await compare("customer_cities", () => omar);
    expect(response.result?.isError).toBe(true);
    expect(message(response)).toContain("no sales data yet");
  });

  it("refuses a question it doesn't know", async () => {
    expect(failed(await compare("monthly_profit"))).toBe(true);
  });
});
