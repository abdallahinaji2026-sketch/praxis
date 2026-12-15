import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { runMigrations } from "../src/migrate.js";
import {
  buildDatabaseUrl,
  createTestDatabase,
  dropTestDatabase,
  generateTestDatabaseName,
} from "./helpers.js";

const scratchDatabases: string[] = [];

async function createScratchDatabase(): Promise<{
  name: string;
  url: string;
  pool: Pool;
}> {
  const name = generateTestDatabaseName();
  await createTestDatabase(name);
  scratchDatabases.push(name);
  const url = buildDatabaseUrl(
    process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    name
  );
  return { name, url, pool: new Pool({ connectionString: url }) };
}

afterEach(async () => {
  for (const name of scratchDatabases.splice(0)) {
    await dropTestDatabase(name);
  }
});

describe("migration preflight", () => {
  it("applies a fresh migration history and accepts it unchanged on rerun", async () => {
    const { url, pool } = await createScratchDatabase();
    try {
      const firstRun = await runMigrations(url);
      expect(firstRun.applied.length).toBeGreaterThan(0);

      const secondRun = await runMigrations(url);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.alreadyApplied).toEqual(firstRun.applied);
    } finally {
      await pool.end();
    }
  });

  it("refuses an untracked table without creating migration history", async () => {
    const { url, pool } = await createScratchDatabase();
    try {
      await pool.query("CREATE TABLE unrelated_data (id integer PRIMARY KEY)");

      await expect(runMigrations(url)).rejects.toThrow(
        /Refusing to run migrations: tables exist without migration history: public\.unrelated_data\. No database changes were made/
      );

      const state = await pool.query<{ table_name: string }>(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = 'public'
          ORDER BY table_name`
      );
      expect(state.rows.map((row) => row.table_name)).toEqual(["unrelated_data"]);
    } finally {
      await pool.end();
    }
  });

  it("refuses an unknown migration record without applying migrations", async () => {
    const { url, pool } = await createScratchDatabase();
    const unknownMigration = `999_unknown_${randomUUID()}.sql`;
    try {
      await pool.query(`
        CREATE TABLE schema_migrations (
          name TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await pool.query(
        "INSERT INTO schema_migrations (name) VALUES ($1)",
        [unknownMigration]
      );

      await expect(runMigrations(url)).rejects.toThrow(
        new RegExp(
          `Refusing to run migrations: unknown migration record\\(s\\): ${unknownMigration.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`
        )
      );

      const state = await pool.query<{
        name: string;
        public_table_count: string;
      }>(
        `SELECT name,
                (SELECT count(*)::text
                   FROM information_schema.tables
                  WHERE table_schema = 'public'
                    AND table_name <> 'schema_migrations') AS public_table_count
           FROM schema_migrations`
      );
      expect(state.rows).toEqual([
        { name: unknownMigration, public_table_count: "0" },
      ]);
    } finally {
      await pool.end();
    }
  });
});
