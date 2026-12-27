// Запускает всё для разработки: PostgreSQL, API, фоновый процесс и интерфейс.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'vite';
import { freePort, startPostgres } from './postgres.ts';

const port = Number(process.env.PORT ?? 5173);
mkdirSync('.data', { recursive: true });
if (!existsSync('.data/secret')) writeFileSync('.data/secret', randomBytes(32).toString('hex'));

const postgres = await startPostgres('.data/pg');
const apiPort = await freePort();
const env = {
  ...process.env,
  DATABASE_URL: await postgres.createDatabase('salary_tracker'),
  APP_SECRET: readFileSync('.data/secret', 'utf8'),
  APP_ORIGIN: `http://localhost:${port}`,
  PORT: String(apiPort),
};

const { contextFromEnv, migrate } = await import('../src/server/context.ts');
Object.assign(process.env, env);
const ctx = contextFromEnv();
await migrate(ctx.pool);
await ctx.pool.end();

const children = ['src/server/main.ts', 'src/server/worker.ts'].map((f) => spawn(process.execPath, [f], { env, stdio: 'inherit' }));
// Интерфейс открывается только после того, как API начал отвечать.
for (let i = 0; i < 100; i++) {
  if (await fetch(`http://127.0.0.1:${apiPort}/api/v1/me`).then(() => true, () => false)) break;
  await new Promise((r) => setTimeout(r, 100));
}
const vite = await createServer({
  server: { port, strictPort: true, proxy: { '/api': { target: `http://127.0.0.1:${apiPort}` } } },
});
await vite.listen();
console.log(`\nSalary Tracker: http://localhost:${port}\nПисьма с кодами: папка .data/mail\nОстановить: Ctrl+C\n`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await vite.close();
  children.forEach((c) => c.kill());
  await postgres.stop();
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
