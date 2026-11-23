import { Migration } from 'kysely';
import * as m0001 from './0001_ledger';
import * as m0002 from './0002_platform_accounts';
import * as m0003 from './0003_payments';

/**
 * Every migration, in order. Listed explicitly (instead of scanning the folder)
 * so the same code works under ts-node, Jest, and the compiled dist/ build.
 */
export const migrations: Record<string, Migration> = {
  '0001_ledger': m0001,
  '0002_platform_accounts': m0002,
  '0003_payments': m0003,
};
