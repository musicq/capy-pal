/**
 * Opens the database and brings it up to date. With a `DATABASE_URL` it is PostgreSQL; without one it is PGlite, the
 * same engine embedded in this process (a folder on disk, or memory for tests), so the terminal chat and the tests need
 * no server. Both run the same migrations and the same queries.
 */
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { migratePhoneNotices } from './migrate-phone-notices.ts';
import type { Computer } from '../computer.ts';
import * as schema from './schema.ts';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface OpenDb {
  db: Db;
  close(): Promise<void>;
}

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface DbOptions {
  computers?: Computer[];
  /** postgres://…; when absent, PGlite */
  url?: string;
  /** PGlite's folder; when absent too, the database lives in memory */
  dataDir?: string;
}

export async function openDb(options: DbOptions = {}): Promise<OpenDb> {
  if (options.url) {
    const sql = postgres(options.url, { onnotice: () => {} });
    const db = drizzlePostgres(sql, { schema });
    await migratePhoneNotices(db, options.computers ?? []);
    await migratePostgres(db, { migrationsFolder });
    return { db, close: () => sql.end() };
  }
  const lite = new PGlite(options.dataDir);
  const db = drizzlePglite(lite, { schema });
  await migratePhoneNotices(db, options.computers ?? []);
  await migratePglite(db, { migrationsFolder });
  return { db, close: () => lite.close() };
}
