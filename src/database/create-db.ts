import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';
import { Database } from './schema';

// Postgres BIGINT (int8, OID 20) arrives as a string by default because it can
// exceed Number.MAX_SAFE_INTEGER. Money is stored as bigint minor units, so we
// parse it to a JS BigInt rather than risk silent precision loss.
types.setTypeParser(20, (value) => BigInt(value));

export function createDb(connectionString: string): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: 10 }),
    }),
  });
}
