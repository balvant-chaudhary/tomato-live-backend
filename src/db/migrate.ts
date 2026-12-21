import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, withTransaction } from './pool.js';

const currentFilePath = fileURLToPath(import.meta.url);
const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));

export async function runMigrations(): Promise<void> {
  const sql = await readFile(schemaPath, 'utf8');

  await withTransaction(async (client) => {
    await client.query(sql);
  });
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(currentFilePath).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectExecution) {
  runMigrations()
    .then(() => {
      console.log('[db:migrate] Schema applied successfully.');
    })
    .catch((err: unknown) => {
      console.error('[db:migrate] Migration failed:', err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool();
    });
}
