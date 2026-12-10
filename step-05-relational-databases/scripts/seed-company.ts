// npm run db:seed-company -- --org <companyId>                     copies the demo sales into your company on the dev branch
// npm run db:seed-company -- --org <companyId> --target step-05   ... on the step-05 branch
//
// Your company id is the Better Auth organization id you connected with. Find
// it in the sign-in database (D1) with your email:
//   local (npm run dev):  npx wrangler d1 execute learn-mcp-step-05-auth --local  --command "<query>"
//   deployed:             npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "<query>"
// where <query> is:
//   SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id
//   JOIN "user" u ON u.id = m.userId WHERE u.email = 'you@example.com'
//
// Like the migration runner, it runs in Node.js with the owner's direct
// connection string from .dev.vars, never in the Worker.
import pg from "pg";
import { copyDemoSales, ORG_ID } from "./seed.ts";

const TARGETS: Record<string, string> = {
  dev: "MIGRATE_URL_DEV",
  "step-05": "MIGRATE_URL_STEP05",
};

const args = process.argv.slice(2);
const value = (flag: string) => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};
const orgId = value("--org") ?? "";
const target = value("--target") ?? "dev";
const variable = TARGETS[target];

if (!ORG_ID.test(orgId)) {
  console.error("Give your company id: npm run db:seed-company -- --org <companyId>. See the top of scripts/seed-company.ts to find it.");
  process.exit(1);
}
if (!variable) {
  console.error(`Unknown target "${target}". Use one of: ${Object.keys(TARGETS).join(", ")}.`);
  process.exit(1);
}
try {
  process.loadEnvFile(".dev.vars");
} catch {
  console.error("No .dev.vars file found. Copy .dev.vars.example to .dev.vars and fill it in.");
  process.exit(1);
}
const connectionString = process.env[variable];
if (!connectionString) {
  console.error(`${variable} is not set in .dev.vars.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
console.log(`Copying the demo sales into company ${orgId} on the ${target} branch (${new URL(connectionString).host}).`);
try {
  await client.connect();
  const result = await copyDemoSales(client, orgId);
  console.log(
    `Copied ${result.categories} categories, ${result.customers} customers, ${result.products} products, ${result.orders} orders and ${result.orderItems} order lines.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
