// npm run db:connector-password                       new password on the dev branch, saved in .env
// npm run db:connector-password -- --target step-06   new password on the step-06 branch, saved in hyperdrive.json
//
// Run it yourself, in your own terminal. It gives the Worker's database role
// (stockroom_connector, made by migration 0005) a long random password and
// saves it only in a git-ignored file. The password is never printed.
//
// Neon only accepts a plain password, not one hashed on your computer, so it
// is sent inside the encrypted (TLS) connection of the owner role.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readTarget, reportFailure, stop, withClient } from "./target.ts";

const ROLE = "stockroom_connector";
const PLACEHOLDER = "PASTE-PASSWORD-HERE";
const ENV_NAME = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

interface HyperdriveRequest {
  origin: { host: string; user: string; password: string };
}

const { target, ownerUrl, host } = readTarget();

// Check the file for step-06 before touching the database. If hyperdrive.json
// is gone or already filled in, a new password would only lock out the
// Hyperdrive config that uses the current one.
function readRequest(): HyperdriveRequest {
  if (!existsSync("hyperdrive.json")) stop("hyperdrive.json is missing, so there is nowhere to save the password. Nothing was changed.");
  const request = JSON.parse(readFileSync("hyperdrive.json", "utf8")) as HyperdriveRequest;
  if (request.origin.password !== PLACEHOLDER) stop("hyperdrive.json already holds a password. Nothing was changed.");
  if (request.origin.user !== ROLE || request.origin.host !== host) {
    stop(`hyperdrive.json is not for ${ROLE} on the ${target} branch. Nothing was changed.`);
  }
  return request;
}
const request = target === "dev" ? undefined : readRequest();

// 256 random bits, in letters, digits, "-" and "_", so it needs no escaping
// in a URL. Neon advises against one character three times in a row.
let password: string;
do password = randomBytes(32).toString("base64url");
while (/(.)\1\1/.test(password));

const connectorUrl = new URL(ownerUrl);
connectorUrl.username = ROLE;
connectorUrl.password = password;

try {
  await withClient(ownerUrl, async (owner) => {
    const { rows } = await owner.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
    if (!rows[0]) throw new Error(`The role ${ROLE} doesn't exist on the ${target} branch yet. Run the migrations there first.`);
    if (rows[0].rolsuper || rows[0].rolbypassrls) throw new Error(`${ROLE} can skip row-level security on the ${target} branch. Fix the role first.`);
    // ALTER ROLE takes no $1 parameters, so the value is quoted by pg instead.
    await owner.query(`ALTER ROLE ${ROLE} PASSWORD ${owner.escapeLiteral(password)}`);
  });

  // Save it straight away, so a password that was set is never lost.
  if (request) {
    request.origin.password = password;
    writeFileSync("hyperdrive.json", `${JSON.stringify(request, null, 2)}\n`);
  } else {
    // Keep every other line of .env as it is.
    const lines = existsSync(".env") ? readFileSync(".env", "utf8").split(/\r?\n/).filter((l) => l !== "" && !l.startsWith(`${ENV_NAME}=`)) : [];
    writeFileSync(".env", `${[...lines, `${ENV_NAME}="${connectorUrl.href}"`].join("\n")}\n`);
  }

  // Prove it works: sign in as the connector.
  await withClient(connectorUrl.href, async (connector) => {
    await connector.query("SELECT 1 FROM orders LIMIT 1");
  });
  console.log(`${ROLE} has a new password on the ${target} branch (${connectorUrl.hostname}), and signing in with it works.`);
  console.log(request ? "It is in hyperdrive.json. Next: npm run db:create-hyperdrive" : "It is in .env, for npm run dev.");
} catch (error) {
  reportFailure(error);
}
