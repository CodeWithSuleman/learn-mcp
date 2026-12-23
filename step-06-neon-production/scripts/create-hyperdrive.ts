// npm run db:create-hyperdrive
//
// Run it yourself, in your own terminal (cmd or PowerShell). It creates the
// Hyperdrive config on your Cloudflare account from hyperdrive.json, by running
//   cf hyperdrive create --body <the contents of hyperdrive.json>
//
// Why a script: Windows PowerShell 5.1 removes the double quotes inside a JSON
// argument, and cmd has no $(cat file). Starting cf from Node.js, with no shell
// in between, passes the JSON unchanged.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface HyperdriveRequest {
  name: string;
  origin: { host: string; user: string; password: string };
  caching?: { disabled?: boolean };
}

function stop(message: string): never {
  console.error(`${message} Nothing was created.`);
  process.exit(1);
}

if (!existsSync("hyperdrive.json")) stop("hyperdrive.json is missing.");
const request = JSON.parse(readFileSync("hyperdrive.json", "utf8")) as HyperdriveRequest;

if (request.origin.password === "PASTE-PASSWORD-HERE") {
  stop("hyperdrive.json has no password yet. Run: npm run db:connector-password -- --target step-06.");
}
// The three mistakes that would be easy to make and hard to notice later.
if (request.origin.user !== "stockroom_connector") stop("Hyperdrive must connect as stockroom_connector, never as the owner.");
if (request.origin.host.includes("-pooler.")) stop("Hyperdrive needs Neon's direct host: it does the pooling itself.");
if (request.caching?.disabled !== true) stop('Query caching must be off: "caching": { "disabled": true }.');

console.log(`Creating the Hyperdrive config ${request.name} for ${request.origin.host}, with query caching off.`);
const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
const result = spawnSync(process.execPath, [cf, "hyperdrive", "create", "--body", JSON.stringify(request)], { stdio: "inherit" });
if (result.status === 0) console.log("\nCopy the id above into the chat (it is not a secret), then delete hyperdrive.json.");
process.exitCode = result.status ?? 1;
