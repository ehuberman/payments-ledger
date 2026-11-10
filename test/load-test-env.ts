import { existsSync } from 'fs';
import { join } from 'path';

/**
 * Point every test at the TEST database, never the dev one.
 * Shared by jest's globalSetup (migrations) and setupFiles (each test file).
 */
export function loadTestEnv(): void {
  const envFile = join(__dirname, '..', '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const testUrl = process.env.DATABASE_URL_TEST;
  if (!testUrl) throw new Error('DATABASE_URL_TEST is not set');
  process.env.DATABASE_URL = testUrl;
}
