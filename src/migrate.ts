import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { Pool } from "pg";
import { LOCAL_OWNER_DATABASE_URL } from "./config.js";

const MIGRATION_LOCK_ID = 732914620;
const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

/**
 * Apply every pending SQL migration in filename order. Each migration runs in
 * its own transaction and is recorded in schema_migrations in that same
 * transaction, so a failed migration leaves no partial schema behind.
 */
export async function runMigrations(connectionString: string): Promise<MigrationResult> {
  const pool = new Pool({ connectionString });
  const client = await pool.connect();

  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await client.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY name"
    );
    const appliedNames = new Set(appliedResult.rows.map((row) => row.name));
    const migrationNames = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    const applied: string[] = [];
    const alreadyApplied: string[] = [];

    for (const name of migrationNames) {
      if (appliedNames.has(name)) {
        alreadyApplied.push(name);
        continue;
      }

      const sql = await readFile(path.join(migrationsDirectory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
    }

    return { applied, alreadyApplied };
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]);
    } catch {
      // The session may already be gone; the advisory lock dies with it.
    }
    client.release();
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  const connectionString = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;

  const result = await runMigrations(connectionString);
  if (result.applied.length === 0) {
    console.log(`No pending migrations (${result.alreadyApplied.length} already applied).`);
  } else {
    console.log(`Applied ${result.applied.length} migration(s):`);
    for (const name of result.applied) {
      console.log(`  - ${name}`);
    }
  }
}
