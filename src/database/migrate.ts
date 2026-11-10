import { promises as fs } from 'fs';
import * as path from 'path';
import {
  FileMigrationProvider,
  Kysely,
  MigrationResultSet,
  Migrator,
} from 'kysely';
import { createDb } from './create-db';

function migratorFor(db: Kysely<any>): Migrator {
  return new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(__dirname, 'migrations'),
    }),
  });
}

function report({ error, results }: MigrationResultSet): void {
  results?.forEach((r) =>
    console.log(
      `${r.status === 'Success' ? '✔' : '✖'} ${r.direction} ${r.migrationName}`,
    ),
  );
  if (error) {
    throw error instanceof Error
      ? error
      : new Error('Migration failed', { cause: error });
  }
}

export async function migrateToLatest(db: Kysely<any>): Promise<void> {
  report(await migratorFor(db).migrateToLatest());
}

export async function migrateDown(db: Kysely<any>): Promise<void> {
  report(await migratorFor(db).migrateDown());
}

// CLI: `npm run migrate` / `npm run migrate:down`
if (require.main === module) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = createDb(url);
  const run = process.argv[2] === 'down' ? migrateDown : migrateToLatest;
  run(db)
    .then(() => console.log('migrations complete'))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void db.destroy());
}
