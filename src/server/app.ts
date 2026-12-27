import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { logError, type Context } from './context.ts';
import { authRoutes } from './routes-auth.ts';
import { payRoutes } from './routes-pay.ts';
import { employerRoutes } from './routes-employers.ts';

export type User = { id: string; email: string; timezone: string; reminders_enabled: boolean };
declare module 'fastify' {
  interface FastifyRequest { user: User }
  interface FastifyContextConfig { public?: boolean }
}

export class ApiError extends Error {
  status: number;
  code: string;
  fields?: Record<string, string>;
  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}
export const notFound = () => new ApiError(404, 'not_found', 'Объект не найден');

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
export const COOKIE = 'session';

export function sessionToken(req: FastifyRequest): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && value) return value;
  }
  return undefined;
}

export async function findUser(ctx: Context, req: FastifyRequest): Promise<User | null> {
  const token = sessionToken(req);
  if (!token) return null;
  const { rows } = await ctx.pool.query(
    `SELECT u.id, u.email, u.timezone, u.reminders_enabled FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > $2`,
    [sha256(token), ctx.now()],
  );
  return rows[0] ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function idParam(req: FastifyRequest): string {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) throw notFound();
  return id;
}

export const PAGE = 50;
export function encodeCursor(values: string[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}
/** Курсор — пара «ключ сортировки, id». Неверный курсор — ошибка 400, а не 500. */
export function decodeCursor(cursor: string | undefined, key: RegExp): [string, string] | [null, null] {
  if (!cursor) return [null, null];
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(v) && v.length === 2 && key.test(v[0]) && UUID.test(v[1])) return [v[0], v[1]];
  } catch { /* ниже */ }
  throw new ApiError(400, 'invalid', 'Неверный курсор', { cursor: 'Неверный курсор' });
}
export function page<T>(rows: T[], cursorOf: (row: T) => string[]) {
  const items = rows.slice(0, PAGE);
  return { items, next_cursor: rows.length > PAGE ? encodeCursor(cursorOf(items.at(-1)!)) : null };
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
};

export function buildApp(ctx: Context, opts: { staticDir?: string; trustProxy?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: false, trustProxy: opts.trustProxy ?? false, bodyLimit: 64 * 1024 });

  app.decorateRequest('user', null as unknown as User);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!req.url.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== ctx.origin) {
      throw new ApiError(403, 'bad_origin', 'Запрос отправлен с чужого сайта');
    }
    if (req.is404 || req.routeOptions.config.public) return;
    const user = await findUser(ctx, req);
    if (!user) throw new ApiError(401, 'unauthorized', 'Войдите, чтобы продолжить');
    req.user = user;
  });

  app.addHook('onResponse', async (req, reply) => {
    console.log(JSON.stringify({
      method: req.method, route: req.routeOptions.url ?? 'unknown', status: reply.statusCode,
      ms: Math.round(reply.elapsedTime), id: req.id,
    }));
  });

  app.setErrorHandler((e, req, reply) => {
    let err: ApiError;
    const raw = e as Error & { statusCode?: number; code?: string };
    if (e instanceof ApiError) err = e;
    else if (e instanceof ZodError) {
      const fields: Record<string, string> = {};
      for (const issue of e.issues) fields[issue.path.join('.') || 'body'] ??= issue.message;
      err = new ApiError(400, 'invalid', 'Проверьте поля', fields);
    } else if (raw.statusCode && raw.statusCode >= 400 && raw.statusCode < 500) {
      err = new ApiError(raw.statusCode, 'bad_request', 'Неверный запрос');
    } else {
      logError('request', e, req.id);
      err = new ApiError(500, 'internal', 'Ошибка сервера. Попробуйте ещё раз');
    }
    return reply.code(err.status).send({ error: { code: err.code, message: err.message, fields: err.fields ?? {} } });
  });

  app.register(async (api) => {
    authRoutes(api, ctx);
    employerRoutes(api, ctx);
    payRoutes(api, ctx);
  }, { prefix: '/api/v1' });

  // Файлы интерфейса читаются один раз при запуске, поэтому путь из запроса не попадает в файловую систему.
  const files = new Map<string, { body: Buffer; type: string }>();
  if (opts.staticDir) {
    try {
      for (const f of readdirSync(opts.staticDir, { recursive: true, withFileTypes: true })) {
        if (!f.isFile()) continue;
        const full = join(f.parentPath, f.name);
        const url = '/' + relative(opts.staticDir, full).split(sep).join('/');
        files.set(url, { body: readFileSync(full), type: MIME[extname(f.name)] ?? 'application/octet-stream' });
      }
    } catch { /* интерфейс ещё не собран: работает только API */ }
  }
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!;
    const file = req.method === 'GET' ? files.get(path === '/' ? '/index.html' : path) : undefined;
    if (!file) return reply.code(404).send({ error: { code: 'not_found', message: 'Не найдено', fields: {} } });
    reply.header('Cache-Control', path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.type(file.type).send(file.body);
  });
  return app;
}
