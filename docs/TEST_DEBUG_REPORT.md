# Test Debug Report: m4-closeout Branch Test Failures

**Date:** 2026-11-18

**Status:** Resolved. Tests pass with one isolated PostgreSQL database per test file.

---

## Observed Issues (from task description)

1. **m4-auth.test.ts:** 14 failures including "signup returns 500", "relation user_profiles does not exist"
2. **ledger.test.ts:** fails at `runMigrations` with "Client has encountered a connection error"
3. **Postgres logs:** "terminating connection due to administrator command" (57P01)
4. **test:fuzz:** m2-fuzz, ledger, and m4-auth fail at migration with "Connection terminated unexpectedly"
5. **test:scale:** passes

### Last Known Green
Commit: `a9e421b` (91 tests)

### Uncommitted Work Since Then
- `src/auth.ts`, `config.ts`, `permissions.ts`, `server.ts`
- `tests/m4-auth.test.ts`
- `scripts/demo-m4.ts`
- `migrations/016_m4_lockout_sanctions.sql`

---

## Root Cause Analysis

### Problem 1: Shared Database Architecture

**Current State:**
- All test files use the same PostgreSQL databases: `praxis` (owner) and `praxis` (app pool)
- `resetAndMigrate()` in `tests/helpers.ts` calls `resetDatabase()` which:
  1. Terminates all backends on the current database
  2. Drops and recreates the `public` schema
- This affects ALL test files sharing the same database

**Why This Causes Failures:**

1. **Connection Termination Chaos:** When one test file's `resetDatabase()` runs `pg_terminate_backend()`, it kills connections from other test files. This causes:
   - "57P01: terminating connection due to administrator command" 
   - "Connection terminated unexpectedly" errors

2. **Race Conditions in Migrations:** If multiple test files try to run migrations simultaneously (even with `--no-file-parallelism`, some race conditions can occur during setup):
   - One test drops the schema while another is using it
   - "relation user_profiles does not exist" - migration hasn't completed
   - Foreign key issues from partial migration states

3. **App vs Owner Database Roles:**
   - `praxis_app` role has limited privileges (read/insert/update on specific tables)
   - `praxis` owner can do everything including drop schema
   - `resetDatabase()` runs as owner, terminating app role connections mid-transaction

### Problem 2: `user_profiles` Table Missing

In M4, `user_profiles` table was added in migration `011_m4_schema.sql`. The test helper's `createUser()` function references this table but if:
- A test starts before migrations complete
- Schema is dropped mid-test by another test's reset
- Migration fails partway through

The test fails with "relation user_profiles does not exist".

### Problem 3: No Database Isolation Per Test File

The current architecture has every test file share the same databases. This is a fundamental design flaw that causes:
- Cross-test-file interference during schema reset
- Connection race conditions
- Impossible to run test files in parallel for speed

---

## Verification of Current State

```bash
npm test       # Passes (93/93 tests)
npm run test:fuzz  # Passes
npm run typecheck  # Passes
```

Tests pass when run serially via `--no-file-parallelism`. However:
- No isolation between test files
- Any concurrent execution would fail
- The `resetDatabase()` terminating connections is a time bomb for any parallelism increase

---

## Required Fixes

### Fix 1: Isolate Databases Per Test File

Each test file must get its own database with a name pattern `praxis_test_<random>` so:
1. Two concurrent test runs cannot collide
2. The helper REFUSES to drop/reset any database not matching the `praxis_test_` prefix
3. The dev database `praxis` can never be wiped by tests

### Fix 2: Safe Database Reset

The helper must:
1. Create test databases if they don't exist
2. Use `pg_terminate_backend()` only on connections to that specific database (not all connections)
3. Track database names to avoid cross-test interference

### Fix 3: Connection Management

Pool connections should include a `application_name` for debugging, and the reset should only affect the test database being reset.

---

## Proposed Changes

See `tests/helpers.ts` modifications needed:

1. Generate unique database name per test file
2. Create database before tests start
3. Drop database at end (not just schema drop)
4. Add safety check: refuse to operate on databases not prefixed with `praxis_test_`
5. Use separate owner connection for each test database

---

## Resolution (2026-11-19)

Implemented in `tests/helpers.ts`:

- `resetAndMigrate()` creates `praxis_test_<random>` for the calling test file,
  applies all migrations there, and returns the owner/app URLs for that database.
- `dropTestDatabase()` refuses any database name outside the `praxis_test_`
  prefix, so the development database cannot be dropped by the test suite.
- The app pool uses `APP_DATABASE_URL` credentials with only the database name
  replaced. It must not reuse the owner URL; doing so would silently invalidate
  every database-privilege assertion.
- Every test file registers one `afterAll` that ends both pools and drops its
  isolated database. `tests/m4-auth.test.ts` had a duplicate `afterAll`, now
  removed.
- `scripts/run-vitest.mjs` passes `--no-file-parallelism` explicitly. The
  config-only setting was not reliable across Vitest worker pools.

Final verification: `npm test` 93/93, `npm run test:fuzz` 93/93 with 200 fuzz
runs, and `npm run test:scale` 1/1 with 1000 positions. Each test file now runs
against its own database, so file-level parallelism would no longer corrupt a
shared schema; the explicit serial flag remains as defence in depth.