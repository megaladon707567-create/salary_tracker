import { createHmac, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';

// date остаётся строкой: срок не сдвигается из-за часового пояса сервера.
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool | pg.PoolClient;
export type Mail = { to: string; subject: string; text: string };
export type Mailer = (mail: Mail) => Promise<void>;

export type Context = {
  pool: pg.Pool;
  secret: string;
  origin: string;
  sendMail: Mailer;
  deletedListPath: string;
  now: () => Date;
};

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', (e) => logError('pool', e));
  return pool;
}

/** Почтовый сервис ещё не выбран: письма складываются в локальную папку. */
export function fileMailer(dir: string): Mailer {
  return async (mail) => {
    await mkdir(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.txt`;
    await writeFile(join(dir, name), `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`, 'utf8');
  };
}

export function contextFromEnv(): Context {
  const need = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`Не задана переменная ${name}`);
    return v;
  };
  const dataDir = process.env.DATA_DIR ?? '.data';
  return {
    pool: createPool(need('DATABASE_URL')),
    secret: need('APP_SECRET'),
    origin: need('APP_ORIGIN'),
    sendMail: fileMailer(join(dataDir, 'mail')),
    deletedListPath: join(dataDir, 'deleted-accounts.txt'),
    now: () => new Date(),
  };
}

export async function tx<T>(pool: pg.Pool, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch((r: Error) => { broken = r; });
    throw e;
  } finally {
    client.release(broken);
  }
}

export async function migrate(pool: pg.Pool): Promise<void> {
  const dir = join(import.meta.dirname, 'migrations');
  await tx(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(710001)');
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await db.query(await readFile(join(dir, file), 'utf8'));
      await db.query('INSERT INTO schema_migrations VALUES ($1)', [file]);
    }
  });
}

export const hmac = (secret: string, value: string) => createHmac('sha256', secret).update(value).digest('hex');

export async function track(
  ctx: Context, db: Db, userId: string,
  name: 'signup' | 'terms_created' | 'payment_added' | 'reminder_sent',
  props: Record<string, unknown> = {},
): Promise<void> {
  await db.query('INSERT INTO analytics_events (pseudonym, name, props) VALUES ($1, $2, $3)', [
    hmac(ctx.secret, 'analytics:' + userId), name, props,
  ]);
}

/** Список хранится вне базы, чтобы пережить восстановление из копии. */
export async function rememberDeleted(ctx: Context, userId: string): Promise<void> {
  await mkdir(dirname(ctx.deletedListPath), { recursive: true });
  await appendFile(ctx.deletedListPath, `${userId}\n`, 'utf8');
}

export async function purgeDeleted(ctx: Context): Promise<number> {
  const text = await readFile(ctx.deletedListPath, 'utf8').catch((e) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  const ids = text.split(/\s+/).filter(Boolean);
  const res = await ctx.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
  return res.rowCount ?? 0;
}

/** В лог не попадает текст ошибки: он может содержать данные пользователя. */
export function logError(where: string, e: unknown, id?: string): void {
  const err = e as Error & { code?: string };
  const stack = err?.stack?.split('\n').filter((l) => l.trim().startsWith('at ')).slice(0, 6).map((l) => l.trim());
  console.error(JSON.stringify({ level: 'error', where, id, name: err?.name, code: err?.code, stack }));
}
