import { Migration } from 'kysely';
import * as m0001 from './0001_ledger';

/**
 * Every migration, in order. Listed explicitly (instead of scanning the folder)
 * so the same code works under ts-node, Jest, and the compiled dist/ build.
 */
export const migrations: Record<string, Migration> = {
  '0001_ledger': m0001,
};
