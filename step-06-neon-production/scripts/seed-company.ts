// npm run db:seed-company -- --org <companyId>                     copies the demo sales into your company on the dev branch
// npm run db:seed-company -- --org <companyId> --target step-06   ... on the step-06 branch
//
// Your company id is the Better Auth organization id you connected with. Find
// it in the sign-in database (D1) with your email:
//   local (npm run dev):  npx cf d1 raw <database-id> --local --sql "<query>"
//   deployed:             npx cf d1 query <database-id> --sql "<query>"
// where <query> is:
//   SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id
//   JOIN "user" u ON u.id = m.userId WHERE u.email = 'you@example.com'
//
// Like the migration runner, it runs in Node.js with the owner's direct
// connection string from .dev.vars, never in the Worker.
import { copyDemoSales, ORG_ID } from "./seed.ts";
import { flag, readTarget, reportFailure, stop, withClient } from "./target.ts";

const orgId = flag("--org") ?? "";
if (!ORG_ID.test(orgId)) {
  stop("Give your company id: npm run db:seed-company -- --org <companyId>. See the top of scripts/seed-company.ts to find it.");
}
const { target, ownerUrl, host } = readTarget();

console.log(`Copying the demo sales into company ${orgId} on the ${target} branch (${host}).`);
try {
  const result = await withClient(ownerUrl, (client) => copyDemoSales(client, orgId));
  console.log(
    `Copied ${result.categories} categories, ${result.customers} customers, ${result.products} products, ${result.orders} orders and ${result.orderItems} order lines.`,
  );
} catch (error) {
  reportFailure(error);
}
