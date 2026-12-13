import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import { LOCAL_OWNER_DATABASE_URL } from "./config.js";

const MIGRATION_LOCK_ID = 732914620;
const migrationsDirectory = fileURLToPath(new URL("../migrations/", import.meta.url));

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

interface MigrationFile {
  name: string;
  sql: string;
}

interface DatabaseRelation {
  schema_name: string;
  relation_name: string;
  relation_kind: string;
}

interface MigrationRecord {
  name: string;
}

function createdTableNames(sql: string): string[] {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--[^\r\n]*/g, "");
  const names: string[] = [];
  const createTablePattern =
    /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"([^"]+)"|([a-z_][\w$]*))\.)?(?:"([^"]+)"|([a-z_][\w$]*))/gi;

  for (const match of withoutComments.matchAll(createTablePattern)) {
    const schema = match[1] ?? match[2] ?? "public";
    const table = match[3] ?? match[4];
    if (!table) {
      throw new Error("Could not read a CREATE TABLE name from a migration");
    }
    names.push(`${schema}.${table}`);
  }
  return names;
}

function migrationMismatch(problems: string[]): never {
  throw new Error(
    `Refusing to run migrations: ${problems.join("; ")}. No database changes were made.`
  );
}

async function validateMigrationState(
  client: PoolClient,
  migrations: MigrationFile[]
): Promise<void> {
  const relationResult = await client.query<DatabaseRelation>(
    `SELECT n.nspname AS schema_name,
            c.relname AS relation_name,
            c.relkind AS relation_kind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname <> 'information_schema'
        AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      ORDER BY n.nspname, c.relname`
  );
  const relations = relationResult.rows;
  const trackedRelation = relations.find(
    (relation) =>
      relation.schema_name === "public" &&
      relation.relation_name === "schema_migrations"
  );
  const tables = new Set(
    relations
      .filter(
        (relation) =>
          relation.relation_kind === "r" || relation.relation_kind === "p"
      )
      .map((relation) => `${relation.schema_name}.${relation.relation_name}`)
  );

  if (
    trackedRelation &&
    trackedRelation.relation_kind !== "r"
  ) {
    migrationMismatch([
      "public.schema_migrations exists but is not a regular table",
    ]);
  }

  let appliedNames = new Set<string>();
  if (trackedRelation) {
    const columns = await client.query<{
      column_name: string;
      data_type: string;
      is_nullable: "YES" | "NO";
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'schema_migrations'
        ORDER BY ordinal_position`
    );
    const validColumns =
      columns.rows.length === 2 &&
      columns.rows[0]?.column_name === "name" &&
      columns.rows[0].data_type === "text" &&
      columns.rows[0].is_nullable === "NO" &&
      columns.rows[1]?.column_name === "applied_at" &&
      columns.rows[1].data_type === "timestamp with time zone" &&
      columns.rows[1].is_nullable === "NO" &&
      columns.rows[1].column_default !== null;
    if (!validColumns) {
      migrationMismatch([
        "public.schema_migrations has a different column layout from this repository",
      ]);
    }

    const primaryKey = await client.query<{ column_name: string }>(
      `SELECT a.attname AS column_name
         FROM pg_index i
         JOIN pg_attribute a
           ON a.attrelid = i.indrelid
          AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'public.schema_migrations'::regclass
          AND i.indisprimary
        ORDER BY a.attnum`
    );
    if (
      primaryKey.rows.length !== 1 ||
      primaryKey.rows[0]?.column_name !== "name"
    ) {
      migrationMismatch([
        "public.schema_migrations does not have the repository primary key on name",
      ]);
    }

    const appliedResult = await client.query<MigrationRecord>(
      "SELECT name FROM public.schema_migrations ORDER BY name"
    );
    appliedNames = new Set(appliedResult.rows.map((row) => row.name));
  }

  const migrationNames = migrations.map((migration) => migration.name);
  const knownNames = new Set(migrationNames);
  const unknownNames = [...appliedNames].filter((name) => !knownNames.has(name));
  if (unknownNames.length > 0) {
    migrationMismatch([
      `unknown migration record(s): ${unknownNames.sort().join(", ")}`,
    ]);
  }

  const latestAppliedIndex = migrationNames.reduce(
    (latest, name, index) => (appliedNames.has(name) ? index : latest),
    -1
  );
  const missingRecords = migrationNames
    .slice(0, latestAppliedIndex + 1)
    .filter((name) => !appliedNames.has(name));
  if (missingRecords.length > 0) {
    migrationMismatch([
      `migration history has gaps before ${migrationNames[latestAppliedIndex] ?? "the latest applied migration"}: ${missingRecords.join(", ")}`,
    ]);
  }

  const expectedTables = new Set<string>();
  for (const migration of migrations.slice(0, latestAppliedIndex + 1)) {
    for (const table of createdTableNames(migration.sql)) {
      expectedTables.add(table);
    }
  }
  const actualTables = new Set(tables);
  actualTables.delete("public.schema_migrations");
  const unexpectedTables = [...actualTables]
    .filter((table) => !expectedTables.has(table))
    .sort();
  const missingTables = [...expectedTables]
    .filter((table) => !actualTables.has(table))
    .sort();

  if (!trackedRelation && actualTables.size > 0) {
    migrationMismatch([
      `tables exist without migration history: ${[...actualTables].sort().join(", ")}`,
    ]);
  }
  if (unexpectedTables.length > 0 || missingTables.length > 0) {
    const differences: string[] = [];
    if (unexpectedTables.length > 0) {
      differences.push(`unexpected table(s): ${unexpectedTables.join(", ")}`);
    }
    if (missingTables.length > 0) {
      differences.push(`missing table(s): ${missingTables.join(", ")}`);
    }
    migrationMismatch(differences);
  }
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

    const migrationNames = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const migrations = await Promise.all(
      migrationNames.map(async (name) => ({
        name,
        sql: await readFile(path.join(migrationsDirectory, name), "utf8"),
      }))
    );
    await validateMigrationState(client, migrations);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await client.query<{ name: string }>(
      "SELECT name FROM public.schema_migrations ORDER BY name"
    );
    const appliedNames = new Set(appliedResult.rows.map((row) => row.name));

    const applied: string[] = [];
    const alreadyApplied: string[] = [];

    for (const { name, sql } of migrations) {
      if (appliedNames.has(name)) {
        alreadyApplied.push(name);
        continue;
      }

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
