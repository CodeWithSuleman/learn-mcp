// Looks for every way around row-level security that a policy can't stop
// (book lesson 19.10). Returns one line per problem, or an empty list.
//
// Kept free of files and drivers, so the same checks run in the tests (on
// PGlite) and on a real Neon branch (npm run db:check-roles). Run it there too:
// Neon's roles have rights that the test database's don't.
import type { SqlRunner } from "./migrations.ts";

export const CONNECTOR = "stockroom_connector";

// How Postgres prints the one condition every policy must have.
const COMPANY_RULE = "(org_id = current_setting('app.tenant_id'::text, true))";

const OURS = "n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'";

export async function findRoleProblems(db: SqlRunner): Promise<string[]> {
  const problems: string[] = [];
  const each = async (sql: string, say: (row: Record<string, unknown>) => string, params: unknown[] = []) => {
    for (const row of (await db.query(sql, params)).rows) problems.push(say(row));
  };

  // Every table with an org_id holds company rows, including ones added later.
  const COMPANY_TABLES = `
    SELECT k.oid, n.nspname || '.' || k.relname AS name, k.relrowsecurity, k.relforcerowsecurity
      FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
     WHERE k.relkind IN ('r', 'p') AND ${OURS}
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`;
  await each(
    `SELECT name FROM (${COMPANY_TABLES}) t WHERE NOT (relrowsecurity AND relforcerowsecurity)`,
    (r) => `${r.name}: row-level security is not both enabled and forced`,
  );
  await each(
    `SELECT t.name, count(p.oid)::int AS policies,
            coalesce(bool_and(p.polcmd = '*' AND p.polpermissive AND p.polroles = '{0}'
                              AND pg_get_expr(p.polqual, p.polrelid) = $1
                              AND pg_get_expr(p.polwithcheck, p.polrelid) IS NOT DISTINCT FROM $1), false) AS good
       FROM (${COMPANY_TABLES}) t LEFT JOIN pg_policy p ON p.polrelid = t.oid
      GROUP BY t.name`,
    (r) => (r.policies === 1 && r.good ? "" : `${r.name}: must have exactly one policy, for all roles, with the company rule in both USING and WITH CHECK`),
    [COMPANY_RULE],
  );
  // A key without org_id could collide with, or point at, another company's row.
  await each(
    `SELECT t.name, c.conname
       FROM (${COMPANY_TABLES}) t JOIN pg_constraint c ON c.conrelid = t.oid AND c.contype IN ('p', 'u', 'f')
      WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attname = 'org_id' AND a.attnum = ANY (c.conkey))`,
    (r) => `${r.name}: the key ${r.conname} does not include org_id`,
  );

  await each(
    "SELECT 1 AS x WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1 AND NOT rolbypassrls AND NOT rolsuper)",
    () => `${CONNECTOR}: is missing, or can skip row-level security`,
    [CONNECTOR],
  );
  await each(
    "SELECT roleid::regrole::text AS role FROM pg_auth_members WHERE member = to_regrole($1)",
    (r) => `${CONNECTOR}: is a member of ${r.role} and may use its rights`,
    [CONNECTOR],
  );
  // Such a function runs with its owner's rights, whoever calls it.
  await each(
    `SELECT p.oid::regprocedure::text AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND has_schema_privilege($1, n.oid, 'USAGE') AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    (r) => `${CONNECTOR}: can call the SECURITY DEFINER function ${r.name}`,
    [CONNECTOR],
  );
  // A plain view reads its tables with its owner's rights. A materialized view
  // is a stored copy of the rows, and no policy can be put on it.
  await each(
    `SELECT n.nspname || '.' || k.relname AS name, k.relkind
       FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
      WHERE ${OURS} AND has_schema_privilege($1, n.oid, 'USAGE') AND has_any_column_privilege($1, k.oid, 'SELECT')
        AND (k.relkind = 'm' OR (k.relkind = 'v' AND NOT coalesce(
              (SELECT option_value::boolean FROM pg_options_to_table(k.reloptions) WHERE option_name = 'security_invoker'), false)))`,
    (r) => `${CONNECTOR}: can read ${r.name}, a ${r.relkind === "m" ? "materialized view" : "view that is not security_invoker"}`,
    [CONNECTOR],
  );
  // No policy applies to TRUNCATE, so nobody may hold the right, the owner
  // included. Read from the rights themselves: a superuser passes any test.
  await each(
    `SELECT n.nspname || '.' || k.relname AS name, CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS role
       FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
      CROSS JOIN LATERAL aclexplode(coalesce(k.relacl, acldefault('r', k.relowner))) a
      WHERE k.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging') AND a.privilege_type = 'TRUNCATE'`,
    (r) => `${r.role}: may TRUNCATE ${r.name}`,
  );
  return problems.filter(Boolean).sort();
}
