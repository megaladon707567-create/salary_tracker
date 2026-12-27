import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError, COOKIE, findUser, sessionToken, sha256 } from './app.ts';
import { hmac, rememberDeleted, track, tx, type Context } from './context.ts';

type Purpose = 'login' | 'delete';
const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const EMAIL_PER_HOUR = 5;
const IP_PER_HOUR = 20;
const SESSION_DAYS = 30;

const isTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return /^[A-Za-z]/.test(tz);
  } catch {
    return false;
  }
};
const timezone = z.string().max(64).refine(isTimezone, 'Неизвестный часовой пояс');
const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Введите email'));
const code = z.string().regex(/^\d{6}$/, 'Введите 6 цифр');

const tooMany = () => new ApiError(429, 'rate_limited', 'Слишком много запросов. Попробуйте через час');
const badCode = () => new ApiError(401, 'bad_code', 'Код неверен или истёк', { code: 'Код неверен или истёк' });

export function authRoutes(app: FastifyInstance, ctx: Context): void {
  const codeHash = (address: string, purpose: Purpose, value: string) =>
    hmac(ctx.secret, `code:${purpose}:${address}:${value}`);

  // API работает в одном процессе, поэтому счётчик по IP хранится в памяти.
  const byIp = new Map<string, number[]>();
  const hitIp = (ip: string) => {
    const now = ctx.now().getTime();
    const since = now - 3_600_000;
    if (byIp.size > 10_000) for (const [k, v] of byIp) if (v.at(-1)! <= since) byIp.delete(k);
    const hits = (byIp.get(ip) ?? []).filter((t) => t > since);
    if (hits.length >= IP_PER_HOUR) throw tooMany();
    byIp.set(ip, [...hits, now]);
  };

  /** Проверяет код. Счётчик попыток фиксируется, даже если код неверен. */
  const checkCode = (address: string, purpose: Purpose, value: string) =>
    tx(ctx.pool, async (db) => {
      const { rows } = await db.query(
        `SELECT id, code_hash, attempts FROM login_codes
         WHERE lower(email) = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > $3
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [address, purpose, ctx.now()],
      );
      const row = rows[0];
      if (!row || row.attempts >= MAX_ATTEMPTS) return false;
      const ok = timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(codeHash(address, purpose, value)));
      await db.query('UPDATE login_codes SET attempts = attempts + 1, used_at = $2 WHERE id = $1', [row.id, ok ? ctx.now() : null]);
      return ok;
    });

  app.post('/auth/code', { config: { public: true } }, async (req, reply) => {
    const body = z.object({ email, purpose: z.enum(['login', 'delete']).default('login') }).parse(req.body);
    if (body.purpose === 'delete') {
      const user = await findUser(ctx, req);
      if (!user || user.email.toLowerCase() !== body.email) throw new ApiError(401, 'unauthorized', 'Войдите, чтобы продолжить');
    }
    hitIp(req.ip);
    const now = ctx.now();
    const value = String(randomInt(1_000_000)).padStart(6, '0');
    await tx(ctx.pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [body.email]);
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM login_codes WHERE lower(email) = $1 AND created_at > $2::timestamptz - interval '1 hour'`,
        [body.email, now],
      );
      if (rows[0].n >= EMAIL_PER_HOUR) throw tooMany();
      await db.query('UPDATE login_codes SET used_at = $3 WHERE lower(email) = $1 AND purpose = $2 AND used_at IS NULL', [body.email, body.purpose, now]);
      await db.query(
        'INSERT INTO login_codes (created_at, email, purpose, code_hash, expires_at) VALUES ($1, $2, $3, $4, $5)',
        [now, body.email, body.purpose, codeHash(body.email, body.purpose, value), new Date(now.getTime() + CODE_MINUTES * 60_000)],
      );
    });
    await ctx.sendMail({
      to: body.email,
      subject: body.purpose === 'login' ? 'Код для входа в Salary Tracker' : 'Код для удаления аккаунта Salary Tracker',
      text: `${body.purpose === 'login' ? 'Код для входа' : 'Код для удаления аккаунта'}: ${value}\n\nКод действует ${CODE_MINUTES} минут. `
        + 'Если вы его не запрашивали, ничего не делайте.',
    });
    return reply.code(204).send();
  });

  app.post('/auth/verify', { config: { public: true } }, async (req, reply) => {
    const body = z.object({ email, code, timezone: timezone.default('UTC') }).parse(req.body);
    if (!(await checkCode(body.email, 'login', body.code))) throw badCode();
    const token = randomBytes(32).toString('base64url');
    const isNew = await tx(ctx.pool, async (db) => {
      const created = await db.query(
        'INSERT INTO users (email, timezone) VALUES ($1, $2) ON CONFLICT ((lower(email))) DO NOTHING RETURNING id',
        [body.email, body.timezone],
      );
      const id = created.rows[0]?.id ?? (await db.query('SELECT id FROM users WHERE lower(email) = $1', [body.email])).rows[0].id;
      await db.query('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
        id, sha256(token), new Date(ctx.now().getTime() + SESSION_DAYS * 86_400_000),
      ]);
      if (created.rowCount) await track(ctx, db, id, 'signup');
      return Boolean(created.rowCount);
    });
    reply.header('Set-Cookie', `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86_400}; HttpOnly; Secure; SameSite=Lax`);
    return { is_new: isNew };
  });

  const clearCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

  app.post('/auth/logout', async (req, reply) => {
    await ctx.pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash = $2', [req.user.id, sha256(sessionToken(req)!)]);
    return reply.header('Set-Cookie', clearCookie).code(204).send();
  });

  const me = (u: { email: string; timezone: string; reminders_enabled: boolean }) =>
    ({ email: u.email, timezone: u.timezone, reminders_enabled: u.reminders_enabled });

  app.get('/me', async (req) => me(req.user));

  app.patch('/me', async (req) => {
    const body = z.object({ timezone: timezone.optional(), reminders_enabled: z.boolean().optional() }).parse(req.body);
    const { rows } = await ctx.pool.query(
      `UPDATE users SET timezone = coalesce($2, timezone), reminders_enabled = coalesce($3, reminders_enabled)
       WHERE id = $1 RETURNING email, timezone, reminders_enabled`,
      [req.user.id, body.timezone ?? null, body.reminders_enabled ?? null],
    );
    return me(rows[0]);
  });

  app.delete('/me', async (req, reply) => {
    const body = z.object({ code }).parse(req.body);
    const address = req.user.email.toLowerCase();
    if (!(await checkCode(address, 'delete', body.code))) throw badCode();
    await tx(ctx.pool, async (db) => {
      await db.query('DELETE FROM login_codes WHERE lower(email) = $1', [address]);
      await db.query('DELETE FROM users WHERE id = $1', [req.user.id]);
      await rememberDeleted(ctx, req.user.id);
    });
    return reply.header('Set-Cookie', clearCookie).code(204).send();
  });
}
