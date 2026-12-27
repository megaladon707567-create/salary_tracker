import { mkdirSync, rmSync } from 'node:fs';
import { build } from 'vite';
import { startPostgres } from '../../scripts/postgres.ts';
import { buildApp } from '../../src/server/app.ts';
import { createPool, fileMailer, migrate } from '../../src/server/context.ts';

export default async function setup() {
  rmSync('.data/e2e-mail', { recursive: true, force: true });
  mkdirSync('.data/e2e-mail', { recursive: true });
  await build({ logLevel: 'error', build: { outDir: '../../.data/e2e-dist' } });
  const pg = await startPostgres('.data/e2e-pg', { temporary: true });
  const pool = createPool(await pg.createDatabase('e2e'));
  await migrate(pool);
  const log = console.log;
  console.log = () => {};
  // trustProxy даёт каждому тесту свой IP через X-Forwarded-For, чтобы лимит по IP не мешал.
  const app = buildApp({
    pool, secret: 'e2e', origin: 'http://localhost:4174', sendMail: fileMailer('.data/e2e-mail'),
    deletedListPath: '.data/e2e-mail/deleted', now: () => new Date(),
  }, { staticDir: '.data/e2e-dist', trustProxy: true });
  await app.listen({ port: 4174, host: 'localhost' });
  return async () => {
    console.log = log;
    await app.close();
    await pool.end();
    await pg.stop();
  };
}
