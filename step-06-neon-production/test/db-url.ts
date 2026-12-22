// Where the test run's own Postgres (PGlite, started in test/global-setup.ts)
// listens. A fixed, unusual port so it never collides with a real Postgres.
// PGlite has no TLS, so sslmode=disable; Neon always uses TLS.
export const TEST_DB_HOST = "127.0.0.1";
export const TEST_DB_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://postgres:postgres@${TEST_DB_HOST}:${TEST_DB_PORT}/postgres?sslmode=disable`;
