import { pathToFileURL } from "node:url";
import path from "node:path";
import { Pool } from "pg";

/**
 * Drop and recreate the public schema for local development and tests.
 * Cluster-level roles are intentionally left in place; the migrations are
 * idempotent about role creation.
 */
export async function resetDatabase(connectionString: string): Promise<void> {
  const pool = new Pool({ connectionString, application_name: "praxis-reset" });

  try {
    await pool.query(`
      SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
    `);
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  const connectionString =
    process.env.DATABASE_URL ?? "postgres://praxis:praxis@localhost:5435/praxis";
  await resetDatabase(connectionString);
  console.log("Dropped and recreated the public schema.");
}
