import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPostgres } from '../../scripts/postgres.ts';
import { buildApp } from '../../src/server/app.ts';
import { createPool, migrate, purgeDeleted, type Context, type Mail } from '../../src/server/context.ts';
import { runJob } from '../../src/server/jobs.ts';

const ORIGIN = 'http://localhost:5173';
let pg: Awaited<ReturnType<typeof startPostgres>>;
let ctx: Context;
let app: ReturnType<typeof buildApp>;
let now: Date;
let mails: Mail[] = [];
let mailFails = false;
const logs: string[] = [];

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation((l) => void logs.push(String(l)));
  vi.spyOn(console, 'error').mockImplementation((l) => void logs.push(String(l)));
  pg = await startPostgres('.data/test-pg', { temporary: true });
  ctx = {
    pool: createPool(await pg.createDatabase('test')), secret: 'test-secret', origin: ORIGIN,
    sendMail: async (m) => { if (mailFails) throw new Error('smtp down'); mails.push(m); },
    deletedListPath: '.data/test-deleted.txt', now: () => now,
  };
  await migrate(ctx.pool);
  await migrate(ctx.pool);
});
afterAll(async () => {
  await app?.close();
  await ctx?.pool.end();
  await pg?.stop();
  rmSync('.data/test-deleted.txt', { force: true });
});
beforeEach(async () => {
  now = new Date('2027-01-04T07:00:00Z'); // понедельник, 12:00 в Ташкенте
  mails = [];
  mailFails = false;
  await app?.close();
  app = buildApp(ctx);
});

type Client = { cookie: string; email: string };
async function call(c: Client | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as 'GET', url: '/api/v1' + url, payload: body as object,
    headers: { origin: ORIGIN, ...(c ? { cookie: c.cookie } : {}), ...headers },
  });
  const json = res.headers['content-type']?.toString().includes('json') ? res.json() : res.body;
  return { status: res.statusCode, body: json as any, headers: res.headers };
}
const lastCode = () => /: (\d{6})/.exec(mails.at(-1)!.text)![1]!;
async function login(email = `${randomUUID()}@example.com`): Promise<Client> {
  expect((await call(null, 'POST', '/auth/code', { email })).status).toBe(204);
  const res = await call(null, 'POST', '/auth/verify', { email, code: lastCode(), timezone: 'Asia/Tashkent' });
  expect(res.status).toBe(200);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, email };
}
const TERMS = {
  amount: '100000', amount_type: 'gross', deduction_pct: '13', currency: 'RUB', effective_from: '2027-01-01',
  schedule: [{ day_of_month: 10, share_pct: '40', type: 'advance' }, { day_of_month: 25, share_pct: '60', type: 'salary' }],
};
async function employer(c: Client, terms: object = TERMS): Promise<string> {
  const res = await call(c, 'POST', '/employers', { name: 'Ромашка', terms });
  expect(res.status).toBe(201);
  return res.body.id;
}
const expected = async (c: Client, q = '') => (await call(c, 'GET', '/expected-payments' + q)).body.items as any[];
const day = (s: string) => { now = new Date(`${s}T07:00:00Z`); };

describe('вход и сессии', () => {
  it('код срабатывает один раз, cookie защищена', async () => {
    const email = 'One@Example.com';
    await call(null, 'POST', '/auth/code', { email });
    const code = lastCode();
    const ok = await call(null, 'POST', '/auth/verify', { email: 'one@example.com', code });
    expect(ok.body.is_new).toBe(true);
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    expect((await call(null, 'POST', '/auth/verify', { email, code })).status).toBe(401);
    const stored = await ctx.pool.query('SELECT code_hash FROM login_codes WHERE email = $1', ['one@example.com']);
    expect(stored.rows[0].code_hash).not.toContain(code);
  });
  it('код истекает через 10 минут, новый отменяет прежний', async () => {
    const email = 'exp@example.com';
    await call(null, 'POST', '/auth/code', { email });
    const first = lastCode();
    await call(null, 'POST', '/auth/code', { email });
    const second = lastCode();
    if (first !== second) expect((await call(null, 'POST', '/auth/verify', { email, code: first })).status).toBe(401);
    now = new Date(now.getTime() + 10 * 60_000);
    expect((await call(null, 'POST', '/auth/verify', { email, code: second })).status).toBe(401);
  });
  it('после 5 неверных попыток верный код не работает', async () => {
    const email = 'tries@example.com';
    await call(null, 'POST', '/auth/code', { email });
    const code = lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await call(null, 'POST', '/auth/verify', { email, code: wrong })).status).toBe(401);
    expect((await call(null, 'POST', '/auth/verify', { email, code })).status).toBe(401);
  });
  it('лимиты: 5 кодов на email и 20 на IP', async () => {
    for (let i = 0; i < 5; i++) expect((await call(null, 'POST', '/auth/code', { email: 'lim@example.com' })).status).toBe(204);
    expect((await call(null, 'POST', '/auth/code', { email: 'lim@example.com' })).status).toBe(429);
    for (let i = 0; i < 14; i++) await call(null, 'POST', '/auth/code', { email: `ip${i}@example.com` });
    expect((await call(null, 'POST', '/auth/code', { email: 'ip-last@example.com' })).status).toBe(429);
  });
  it('без сессии 401, чужой Origin 403, выход завершает сессию', async () => {
    expect((await call(null, 'GET', '/overview')).status).toBe(401);
    const c = await login();
    expect((await call(c, 'PATCH', '/me', { reminders_enabled: false }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(c, 'POST', '/auth/logout')).status).toBe(204);
    expect((await call(c, 'GET', '/me')).status).toBe(401);
  });
  it('сессия живёт 30 дней', async () => {
    const c = await login();
    now = new Date(now.getTime() + 30 * 86_400_000 + 1000);
    expect((await call(c, 'GET', '/me')).status).toBe(401);
  });
});

describe('доступ', () => {
  it('чужие объекты отвечают 404', async () => {
    const a = await login();
    const b = await login();
    const id = await employer(a);
    const x = (await expected(a))[0];
    const p = (await call(a, 'POST', `/expected-payments/${x.id}/confirm`)).body;
    const t = (await call(a, 'GET', `/employers/${id}/terms`)).body.items[0];
    const tries: [string, string, unknown?][] = [
      ['PATCH', `/expected-payments/${x.id}`, { amount_net: '1' }], ['POST', `/expected-payments/${x.id}/confirm`, {}],
      ['PATCH', `/employers/${id}`, { name: 'x' }], ['GET', `/employers/${id}/terms`], ['POST', `/employers/${id}/terms`, TERMS],
      ['PATCH', `/terms/${t.id}`, { amount: '1' }], ['DELETE', `/terms/${t.id}`],
      ['PATCH', `/payments/${p.id}`, { amount: '1' }], ['DELETE', `/payments/${p.id}`],
      ['POST', '/payments', { employer_id: id, amount: '1', currency: 'RUB', received_on: '2027-01-04', type: 'other' }],
    ];
    for (const [m, u, body] of tries) expect([m, u, (await call(b, m, u, body)).status]).toEqual([m, u, 404]);
    const own = await employer(b);
    const linked = await call(b, 'POST', '/payments', { employer_id: own, expected_payment_id: x.id, amount: '1', currency: 'RUB', received_on: '2027-01-04', type: 'other' });
    expect(linked.status).toBe(404);
    expect((await call(b, 'GET', '/payments')).body.items).toEqual([]);
  });
});

describe('условия и график', () => {
  it('строит график на 3 месяца, повтор не создаёт дублей', async () => {
    const c = await login();
    await employer(c);
    const before = await expected(c);
    expect(before.slice(0, 2).map((x) => [x.due_date, x.amount_net, x.status, x.type])).toEqual([
      ['2027-01-08', '34800.00', 'expected', 'advance'], ['2027-01-25', '52200.00', 'expected', 'salary'],
    ]);
    expect(await runJob(ctx, 'extend')).toBe(true);
    expect((await expected(c)).length).toBe(before.length);
    day('2027-02-01');
    await runJob(ctx, 'extend');
    expect((await expected(c)).length).toBe(before.length + 2);
  });
  it('новые условия не меняют прошлое, ручные и оплаченные выплаты', async () => {
    const c = await login();
    const id = await employer(c);
    const [jan1, jan2, feb1, feb2] = await expected(c);
    await call(c, 'PATCH', `/expected-payments/${feb1.id}`, { amount_net: '777.00' });
    await call(c, 'POST', '/payments', { employer_id: id, expected_payment_id: feb2.id, amount: '10', currency: 'RUB', received_on: '2027-01-04', type: 'salary' });
    const res = await call(c, 'POST', `/employers/${id}/terms`, { ...TERMS, amount: '115000', effective_from: '2027-01-20' });
    expect(res.body.growth_pct).toBe('15.0');
    const after = await expected(c);
    expect(after.find((x) => x.id === jan1.id).amount_net).toBe('34800.00');
    expect(after.find((x) => x.period_month === '2027-01-01' && x.due_date === jan2.due_date).amount_net).toBe('60030.00');
    expect(after.find((x) => x.id === feb1.id)).toMatchObject({ amount_net: '777.00', is_manual: true });
    expect(after.find((x) => x.id === feb2.id).amount_net).toBe('52200.00');
    expect((await call(c, 'POST', `/employers/${id}/terms`, { ...TERMS, effective_from: '2027-01-20' })).status).toBe(409);
  });
  it('перенос и удаление условий возвращают прежний график', async () => {
    const c = await login();
    const id = await employer(c);
    const t = (await call(c, 'POST', `/employers/${id}/terms`, { ...TERMS, amount: '200000', effective_from: '2027-02-01' })).body;
    await call(c, 'PATCH', `/terms/${t.id}`, { effective_from: '2027-03-01' });
    const feb = (await expected(c, '?from=2027-02-01&to=2027-02-28')).map((x) => x.amount_net);
    expect(feb).toEqual(['34800.00', '52200.00']);
    expect((await call(c, 'DELETE', `/terms/${t.id}`)).status).toBe(204);
    expect(new Set((await expected(c)).map((x) => x.amount_net))).toEqual(new Set(['34800.00', '52200.00']));
  });
  it('проверяет поля', async () => {
    const c = await login();
    const id = await employer(c);
    const post = (over: object) => call(c, 'POST', `/employers/${id}/terms`, { ...TERMS, effective_from: '2027-05-01', ...over });
    const shares = await post({ schedule: [{ day_of_month: 1, share_pct: '99.99', type: 'salary' }] });
    expect([shares.status, shares.body.error.fields.schedule]).toEqual([400, 'Сумма долей должна быть ровно 100%']);
    expect((await post({ amount: '0' })).status).toBe(400);
    expect((await post({ amount: '1.005' })).status).toBe(400);
    expect((await post({ amount_type: 'net' })).status).toBe(400);
    expect((await post({ currency: 'ZZZ' })).status).toBe(400);
    expect((await post({ effective_from: '2027-02-30' })).status).toBe(400);
    expect((await call(c, 'GET', '/expected-payments?cursor=abc')).status).toBe(400);
  });
  it('архив убирает будущее, возврат не создаёт ложных просрочек', async () => {
    const c = await login();
    const id = await employer(c);
    day('2027-01-12');
    await call(c, 'PATCH', `/employers/${id}`, { archived: true });
    expect((await expected(c)).map((x) => x.status)).toEqual(['overdue']);
    await runJob(ctx, 'extend');
    expect((await expected(c)).length).toBe(1);
    day('2027-01-28');
    await call(c, 'PATCH', `/employers/${id}`, { archived: false });
    const items = await expected(c);
    expect(items.filter((x) => x.status === 'overdue').length).toBe(1);
    expect(items[1].due_date).toBe('2027-02-10');
  });
});

describe('платежи', () => {
  it('частичная оплата, недоплата, остаток по confirm', async () => {
    const c = await login();
    const id = await employer(c);
    const x = (await expected(c))[1];
    const pay = (amount: string) => call(c, 'POST', '/payments', { employer_id: id, expected_payment_id: x.id, amount, currency: 'RUB', received_on: '2027-01-25', type: 'salary' });
    expect((await pay('50000')).status).toBe(201);
    const get = async () => (await expected(c, '?from=2027-01-25&to=2027-01-25'))[0];
    expect((await get()).status).toBe('expected');
    day('2027-01-26');
    expect(await get()).toMatchObject({ status: 'underpaid', received: '50000.00', difference: '-2200.00' });
    const rest = await call(c, 'POST', `/expected-payments/${x.id}/confirm`);
    expect(rest.body).toMatchObject({ amount: '2200.00', received_on: '2027-01-26', type: 'salary' });
    expect((await get()).payments.length).toBe(2);
    expect((await call(c, 'POST', `/expected-payments/${x.id}/confirm`)).status).toBe(409);
    expect((await pay('1')).status).toBe(409);
    await call(c, 'DELETE', `/payments/${rest.body.id}`);
    expect((await get()).status).toBe('underpaid');
  });
  it('один ключ — один платёж, даже одновременно', async () => {
    const c = await login();
    const id = await employer(c);
    const x = (await expected(c))[0];
    const h = { 'idempotency-key': randomUUID() };
    const r = await Promise.all([1, 2, 3].map(() => call(c, 'POST', `/expected-payments/${x.id}/confirm`, {}, h)));
    expect(r.map((v) => v.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(r.map((v) => v.body.id)).size).toBe(1);
    const body = { employer_id: id, amount: '5', currency: 'USD', received_on: '2027-01-04', type: 'bonus' };
    const k = { 'idempotency-key': randomUUID() };
    const two = await Promise.all([call(c, 'POST', '/payments', body, k), call(c, 'POST', '/payments', body, k)]);
    expect(two[0].body.id).toBe(two[1].body.id);
    expect((await call(c, 'POST', '/payments', { ...body, amount: '6' }, k)).status).toBe(409);
    expect((await call(c, 'GET', '/payments')).body.items.length).toBe(2);
  });
  it('одновременные confirm без ключа не переплачивают', async () => {
    const c = await login();
    await employer(c);
    const x = (await expected(c))[0];
    const r = await Promise.all([1, 2, 3].map(() => call(c, 'POST', `/expected-payments/${x.id}/confirm`)));
    expect(r.map((v) => v.status).sort()).toEqual([201, 409, 409]);
  });
  it('другая валюта не привязывается', async () => {
    const c = await login();
    const id = await employer(c);
    const x = (await expected(c))[0];
    const res = await call(c, 'POST', '/payments', { employer_id: id, expected_payment_id: x.id, amount: '1', currency: 'USD', received_on: '2027-01-04', type: 'salary' });
    expect(res.status).toBe(400);
  });
  it('сумма 0 закрывает выплату', async () => {
    const c = await login();
    await employer(c);
    const x = (await expected(c))[0];
    expect((await call(c, 'PATCH', `/expected-payments/${x.id}`, { amount_net: '0' })).body.status).toBe('received');
  });
  it('списки листаются по 50', async () => {
    const c = await login();
    const id = await employer(c);
    await ctx.pool.query(
      `INSERT INTO payments (user_id, employer_id, amount, currency, received_on, type)
       SELECT user_id, id, g, 'RUB', '2027-01-04', 'other' FROM employers, generate_series(1, 60) g WHERE id = $1`, [id]);
    const p1 = (await call(c, 'GET', '/payments')).body;
    const p2 = (await call(c, 'GET', `/payments?cursor=${p1.next_cursor}`)).body;
    expect([p1.items.length, p2.items.length, p2.next_cursor]).toEqual([50, 10, null]);
    expect(new Set([...p1.items, ...p2.items].map((p: any) => p.id)).size).toBe(60);
  });
});

describe('обзор и экспорт', () => {
  it('итоги по валютам, ближайшая выплата и просрочки', async () => {
    const c = await login();
    expect((await call(c, 'GET', '/overview')).body).toMatchObject({ has_employers: false, next: null, totals: [] });
    const id = await employer(c);
    const pay = (amount: string, currency: string, received_on: string) =>
      call(c, 'POST', '/payments', { employer_id: id, amount, currency, received_on, type: 'bonus' });
    await pay('100', 'RUB', '2027-01-05');
    await pay('10.50', 'USD', '2027-01-05');
    await pay('200', 'RUB', '2026-12-31');
    day('2027-02-01');
    await pay('1', 'RUB', '2027-02-01');
    const o = (await call(c, 'GET', '/overview')).body;
    expect(o.totals).toEqual([{ currency: 'RUB', month: '1.00', year: '101.00' }, { currency: 'USD', month: '0.00', year: '10.50' }]);
    expect(o.next.due_date).toBe('2027-02-10');
    expect(o.overdue.map((x: any) => x.due_date)).toEqual(['2027-01-08', '2027-01-25']);
  });
  it('CSV содержит всё и экранирует формулы', async () => {
    const c = await login();
    const id = await employer(c);
    await call(c, 'PATCH', `/employers/${id}`, { name: '=HYPERLINK("x")' });
    await call(c, 'POST', '/payments', { employer_id: id, amount: '1', currency: 'RUB', received_on: '2027-01-05', type: 'bonus', note: '@a, "b"' });
    const csv = (await call(c, 'GET', '/export.csv')).body as string;
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(`"'@a, ""b"""`);
    expect(csv).toMatch(/Условия,/);
    expect(csv).toMatch(/Ожидаемая выплата,/);
    expect(csv).toMatch(/Платёж,/);
  });
  it('95% ответов обзора быстрее 300 мс на трёх годах данных', async () => {
    const c = await login();
    const id = await employer(c);
    await ctx.pool.query(
      `INSERT INTO payments (user_id, employer_id, amount, currency, received_on, type)
       SELECT user_id, id, 100, 'RUB', '2027-01-01'::date - g, 'other' FROM employers, generate_series(1, 1000) g WHERE id = $1`, [id]);
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      await call(c, 'GET', '/overview');
      times.push(performance.now() - t);
    }
    expect(times.sort((a, b) => a - b)[37]!).toBeLessThan(300);
  });
});

describe('напоминания', () => {
  const at10 = (s: string) => { now = new Date(`${s}T05:15:00Z`); };
  const reminders = (c: Client) => mails.filter((m) => m.to === c.email && m.subject.includes('Проверьте'));

  it('одно письмо в 10 часов, без сумм и названий, без повторов', async () => {
    const c = await login();
    await employer(c);
    now = new Date('2027-01-09T04:59:00Z');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(0);
    at10('2027-01-09');
    await runJob(ctx, 'reminders');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(1);
    expect(reminders(c)[0]!.text).not.toMatch(/Ромашка|34|RUB/);
  });
  it('сбой почты: повтор на следующий день; позже 3 дней не пишет', async () => {
    const c = await login();
    await employer(c);
    at10('2027-01-09');
    mailFails = true;
    await runJob(ctx, 'reminders');
    mailFails = false;
    at10('2027-01-12');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(0);
    at10('2027-01-11');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(1);
  });
  it('перенос срока сбрасывает отметку, отключение работает', async () => {
    const c = await login();
    await employer(c);
    const x = (await expected(c))[0];
    at10('2027-01-09');
    await runJob(ctx, 'reminders');
    await call(c, 'PATCH', `/expected-payments/${x.id}`, { due_date: '2027-01-13' });
    at10('2027-01-14');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(2);
    await call(c, 'PATCH', '/me', { reminders_enabled: false });
    at10('2027-01-26');
    await runJob(ctx, 'reminders');
    expect(reminders(c).length).toBe(2);
  });
  it('вторая копия пропускает занятую задачу', async () => {
    const other = await ctx.pool.connect();
    await other.query('SELECT pg_advisory_lock(710013)');
    expect(await runJob(ctx, 'cleanup')).toBe(false);
    await other.query('SELECT pg_advisory_unlock(710013)');
    other.release();
    expect(await runJob(ctx, 'cleanup')).toBe(true);
  });
});

describe('удаление и приватность', () => {
  it('удаляет всё по коду и повторно после восстановления', async () => {
    const c = await login();
    await employer(c);
    const x = (await expected(c))[0];
    await call(c, 'POST', `/expected-payments/${x.id}/confirm`);
    const { rows } = await ctx.pool.query('SELECT * FROM users WHERE email = $1', [c.email]);
    expect((await call(null, 'POST', '/auth/code', { email: c.email, purpose: 'delete' })).status).toBe(401);
    await call(c, 'POST', '/auth/code', { email: c.email, purpose: 'delete' });
    const code = lastCode();
    expect((await call(null, 'POST', '/auth/verify', { email: c.email, code })).status).toBe(401);
    expect((await call(c, 'DELETE', '/me', { code })).status).toBe(204);
    for (const t of ['employers', 'expected_payments', 'payments', 'sessions']) {
      expect((await ctx.pool.query(`SELECT 1 FROM ${t} WHERE user_id = $1`, [rows[0].id])).rowCount).toBe(0);
    }
    await ctx.pool.query('INSERT INTO users (id, email, timezone) VALUES ($1, $2, $3)', [rows[0].id, c.email, 'UTC']);
    expect(await purgeDeleted(ctx)).toBe(1);
  });
  it('логи и события не содержат личных данных', async () => {
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThan(50);
    expect(all).not.toMatch(/@example\.com|Ромашка|34800|52200/);
    expect(all).toContain('/api/v1/expected-payments/:id/confirm');
    const { rows } = await ctx.pool.query('SELECT name, pseudonym, props::text AS props FROM analytics_events');
    expect(new Set(rows.map((r) => r.name))).toEqual(new Set(['signup', 'terms_created', 'payment_added', 'reminder_sent']));
    for (const r of rows) {
      expect(r.pseudonym).toMatch(/^[0-9a-f]{64}$/);
      expect(r.props).not.toMatch(/amount|name|RUB|Ромашка/);
    }
  });
});
