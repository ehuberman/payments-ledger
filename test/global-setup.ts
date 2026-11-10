import { createDb } from '../src/database/create-db';
import { migrateToLatest } from '../src/database/migrate';
import { loadTestEnv } from './load-test-env';

/** Runs once before the whole test suite: bring the test DB schema up to date. */
export default async function globalSetup(): Promise<void> {
  loadTestEnv();
  const db = createDb(process.env.DATABASE_URL!);
  try {
    await migrateToLatest(db);
  } finally {
    await db.destroy();
  }
}
