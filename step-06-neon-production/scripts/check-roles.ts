// npm run db:check-roles                     checks the step-06-dev branch
// npm run db:check-roles -- --target step-06 checks the step-06 branch
//
// Fails if anything on the branch could get around row-level security. It only
// reads Postgres's own catalog, never a company's rows, and changes nothing.
import pg from "pg";
import { findRoleProblems } from "./role-checks.ts";

const TARGETS: Record<string, string> = {
  dev: "MIGRATE_URL_DEV",
  "step-06": "MIGRATE_URL_STEP06",
};

const args = process.argv.slice(2);
const i = args.indexOf("--target");
const target = i === -1 ? "dev" : (args[i + 1] ?? "");
const variable = TARGETS[target];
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
try {
  await client.connect();
  const problems = await findRoleProblems(client);
  for (const p of problems) console.error(`  PROBLEM  ${p}`);
  console.log(problems.length === 0 ? `The ${target} branch passes every role check.` : `${problems.length} problem(s) on the ${target} branch.`);
  if (problems.length > 0) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
