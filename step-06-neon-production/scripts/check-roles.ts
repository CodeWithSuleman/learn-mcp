// npm run db:check-roles                     checks the step-06-dev branch
// npm run db:check-roles -- --target step-06 checks the step-06 branch
//
// Fails if anything on the branch could get around row-level security. It only
// reads Postgres's own catalog, never a company's rows, and changes nothing.
import { findRoleProblems } from "./role-checks.ts";
import { readTarget, reportFailure, withClient } from "./target.ts";

const { target, ownerUrl } = readTarget();
try {
  const problems = await withClient(ownerUrl, findRoleProblems);
  for (const p of problems) console.error(`  PROBLEM  ${p}`);
  console.log(problems.length === 0 ? `The ${target} branch passes every role check.` : `${problems.length} problem(s) on the ${target} branch.`);
  if (problems.length > 0) process.exitCode = 1;
} catch (error) {
  reportFailure(error);
}
