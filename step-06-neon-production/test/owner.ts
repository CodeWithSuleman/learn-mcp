import { Client } from "pg";
import { TEST_DATABASE_URL } from "./db-url";

// Runs fn as the test database's owner, for what the Worker itself may not do:
// loading sample data, running migrations, looking at every table. The Worker
// under test always acts as stockroom_connector (see test/global-setup.ts).
//
// Every PGlite connection shares one session, so don't call a tool inside fn:
// it would run as the owner too.
export async function asOwner<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  client.on("error", (error) => console.error("Test Postgres error:", error.message));
  await client.connect();
  try {
    await client.query("RESET ROLE");
    return await fn(client);
  } finally {
    await client.query("SET ROLE stockroom_connector");
    await client.end();
  }
}
