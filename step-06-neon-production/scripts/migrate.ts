// npm run db:migrate                     applies db/migrations/ to the step-06-dev branch
// npm run db:migrate -- --target step-06 applies them to the step-06 branch
//
// Runs in Node.js on your computer, never in the Worker. It connects as the
// owner, with the connection strings in .dev.vars (scripts/target.ts).
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyMigrations, MIGRATION_NAME, type Migration } from "./migrations.ts";
import { readTarget, reportFailure, withClient } from "./target.ts";

const { target, ownerUrl, host } = readTarget();

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = (await readdir(dir)).filter((f) => MIGRATION_NAME.test(f));
const migrations: Migration[] = await Promise.all(
  files.map(async (name) => ({ name, sql: await readFile(join(dir, name), "utf8") })),
);

console.log(`Migrating the ${target} branch (${host}), ${migrations.length} file(s) in db/migrations/.`);
try {
  const { applied, skipped } = await withClient(ownerUrl, (client) => applyMigrations(client, migrations));
  for (const name of skipped) console.log(`  already ran  ${name}`);
  for (const name of applied) console.log(`  applied      ${name}`);
  console.log(applied.length === 0 ? "Nothing new to apply." : `Applied ${applied.length} migration(s).`);
} catch (error) {
  reportFailure(error);
}
