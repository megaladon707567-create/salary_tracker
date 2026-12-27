import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { currencyDigits, growthPct, isCurrency, isDate, parseDecimal, toCurrency, todayIn, type Terms } from '../shared/calc.ts';
import { ApiError, decodeCursor, idParam, notFound, PAGE, page } from './app.ts';
import { track, tx, type Context } from './context.ts';
import { extendSchedule, loadTerms, rebuildSchedule } from './schedule.ts';

export const zDate = z.string().refine(isDate, 'Введите дату в формате ГГГГ-ММ-ДД');
export const zAmount = z.string().regex(/^\d{1,15}(\.\d{1,3})?$/, 'Введите сумму');
const zPct = (digits: number, message: string) =>
  z.string().regex(new RegExp(`^\\d{1,3}(\\.\\d{1,${digits}})?$`), message)
    .refine((v) => Number(v) <= 100, 'Не больше 100');

export function checkDigits(amount: string, currency: string): boolean {
  try {
    parseDecimal(amount, currencyDigits(currency));
    return true;
  } catch {
    return false;
  }
}

const name = z.string().trim().min(1, 'Введите название').max(200, 'Не больше 200 знаков');

const termsSchema = z.object({
  amount: zAmount.refine((v) => /[1-9]/.test(v), 'Сумма должна быть больше нуля'),
  amount_type: z.enum(['gross', 'net']),
  deduction_pct: zPct(3, 'Введите процент от 0 до 100').nullable().default(null),
  currency: z.string().refine(isCurrency, 'Неизвестная валюта'),
  effective_from: zDate,
  schedule: z.array(z.object({
    day_of_month: z.int().min(1, 'От 1 до 31').max(31, 'От 1 до 31'),
    share_pct: zPct(2, 'Введите долю в процентах').refine((v) => /[1-9]/.test(v), 'Доля должна быть больше нуля'),
    type: z.enum(['salary', 'advance']),
  })).min(1, 'Добавьте хотя бы одну выплату').max(31),
}).superRefine((t, c) => {
  if (!checkDigits(t.amount, t.currency)) c.addIssue({ code: 'custom', path: ['amount'], message: 'Слишком много знаков для этой валюты' });
  if (t.amount_type === 'gross' && t.deduction_pct === null) c.addIssue({ code: 'custom', path: ['deduction_pct'], message: 'Укажите процент удержаний' });
  if (t.amount_type === 'net' && t.deduction_pct !== null) c.addIssue({ code: 'custom', path: ['deduction_pct'], message: 'Для суммы на руки процент не нужен' });
  if (t.schedule.reduce((a, s) => a + parseDecimal(s.share_pct, 2), 0n) !== 10_000n) {
    c.addIssue({ code: 'custom', path: ['schedule'], message: 'Сумма долей должна быть ровно 100%' });
  }
});
type TermsInput = z.infer<typeof termsSchema>;

/** Все изменения одного работодателя идут по очереди: строка работодателя блокируется первой. */
export async function lockEmployer(db: pg.PoolClient, userId: string, employerId: string) {
  const { rows } = await db.query('SELECT * FROM employers WHERE id = $1 AND user_id = $2 FOR UPDATE', [employerId, userId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

const conflict = (e: unknown): never => {
  if ((e as { code?: string }).code === '23505') {
    throw new ApiError(409, 'terms_exist', 'Условия на эту дату уже есть', { effective_from: 'Условия на эту дату уже есть' });
  }
  throw e;
};

async function saveSchedule(db: pg.PoolClient, termsId: string, schedule: TermsInput['schedule']) {
  await db.query('DELETE FROM pay_schedule_items WHERE terms_id = $1', [termsId]);
  await db.query(
    `INSERT INTO pay_schedule_items (terms_id, slot, day_of_month, share_pct, type)
     SELECT $1, * FROM unnest($2::int[], $3::int[], $4::numeric[], $5::text[])`,
    [termsId, schedule.map((_, i) => i + 1), schedule.map((s) => s.day_of_month), schedule.map((s) => s.share_pct), schedule.map((s) => s.type)],
  );
}

const employerOut = (e: Record<string, unknown>) =>
  ({ id: e.id, name: e.name, tracking_from: e.tracking_from, archived: e.archived_at !== null });
const termsOut = (t: Terms, prev: Terms | null) =>
  ({ ...t, amount: toCurrency(t.amount, t.currency), growth_pct: growthPct(prev, t) });

export function employerRoutes(app: FastifyInstance, ctx: Context): void {
  async function insertTerms(db: pg.PoolClient, userId: string, employerId: string, t: TermsInput): Promise<string> {
    const { rows } = await db.query(
      `INSERT INTO pay_terms (employer_id, amount, amount_type, deduction_pct, currency, effective_from)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [employerId, t.amount, t.amount_type, t.deduction_pct, t.currency, t.effective_from],
    ).catch(conflict);
    await saveSchedule(db, rows[0].id, t.schedule);
    await rebuildSchedule(db, employerId, t.effective_from, ctx.now());
    const first = await db.query(
      `SELECT count(*)::int AS n FROM pay_terms t JOIN employers e ON e.id = t.employer_id WHERE e.user_id = $1`, [userId]);
    await track(ctx, db, userId, 'terms_created', { first: first.rows[0].n === 1 });
    return rows[0].id;
  }

  async function oneTerms(db: pg.PoolClient, employerId: string, id: string) {
    const all = await loadTerms(db, employerId);
    const i = all.findIndex((t) => t.id === id);
    return termsOut(all[i]!, all[i - 1] ?? null);
  }

  app.get('/employers', async (req) => {
    const q = z.object({ cursor: z.string().optional() }).parse(req.query);
    const [at, id] = decodeCursor(q.cursor, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d)?$/);
    const { rows } = await ctx.pool.query(
      `SELECT *, created_at::text AS at FROM employers
       WHERE user_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::uuid))
       ORDER BY created_at, id LIMIT ${PAGE + 1}`,
      [req.user.id, at, id],
    );
    const p = page(rows, (r) => [r.at, r.id]);
    return { ...p, items: p.items.map(employerOut) };
  });

  // Условия можно передать сразу: первый запуск сохраняется одной транзакцией.
  app.post('/employers', async (req, reply) => {
    const body = z.object({ name, terms: termsSchema.optional() }).parse(req.body);
    const employer = await tx(ctx.pool, async (db) => {
      const { rows } = await db.query('INSERT INTO employers (user_id, name, tracking_from) VALUES ($1, $2, $3) RETURNING *', [
        req.user.id, body.name, todayIn(req.user.timezone, ctx.now()),
      ]);
      if (body.terms) await insertTerms(db, req.user.id, rows[0].id, body.terms);
      return rows[0];
    });
    return reply.code(201).send(employerOut(employer));
  });

  app.patch('/employers/:id', async (req) => {
    const id = idParam(req);
    const body = z.object({ name: name.optional(), archived: z.boolean().optional() }).parse(req.body);
    return tx(ctx.pool, async (db) => {
      const current = await lockEmployer(db, req.user.id, id);
      const today = todayIn(req.user.timezone, ctx.now());
      if (body.name !== undefined) await db.query('UPDATE employers SET name = $2 WHERE id = $1', [id, body.name]);
      if (body.archived === true && !current.archived_at) {
        await db.query('UPDATE employers SET archived_at = $2 WHERE id = $1', [id, ctx.now()]);
        await db.query(
          `DELETE FROM expected_payments x WHERE x.employer_id = $1 AND x.due_date > $2
             AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.expected_payment_id = x.id)`,
          [id, today],
        );
      }
      if (body.archived === false && current.archived_at) {
        await db.query('UPDATE employers SET archived_at = NULL, tracking_from = $2 WHERE id = $1', [id, today]);
        await extendSchedule(db, id, ctx.now());
      }
      return employerOut((await db.query('SELECT * FROM employers WHERE id = $1', [id])).rows[0]);
    });
  });

  app.get('/employers/:id/terms', async (req) => {
    const id = idParam(req);
    const q = z.object({ cursor: z.string().optional() }).parse(req.query);
    const [from, after] = decodeCursor(q.cursor, /^\d{4}-\d\d-\d\d$/);
    const own = await ctx.pool.query('SELECT 1 FROM employers WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    if (!own.rowCount) throw notFound();
    const all = await loadTerms(ctx.pool, id);
    const rows = all.map((t, i) => termsOut(t, all[i - 1] ?? null)).reverse()
      .filter((t) => from === null || t.effective_from < from || (t.effective_from === from && t.id < after!));
    return page(rows, (t) => [t.effective_from, t.id]);
  });

  app.post('/employers/:id/terms', async (req, reply) => {
    const id = idParam(req);
    const body = termsSchema.parse(req.body);
    const out = await tx(ctx.pool, async (db) => {
      await lockEmployer(db, req.user.id, id);
      return oneTerms(db, id, await insertTerms(db, req.user.id, id, body));
    });
    return reply.code(201).send(out);
  });

  /** Находит условия пользователя и блокирует их работодателя. */
  async function lockTerms(db: pg.PoolClient, userId: string, id: string) {
    const { rows } = await db.query(
      'SELECT t.employer_id FROM pay_terms t JOIN employers e ON e.id = t.employer_id WHERE t.id = $1 AND e.user_id = $2', [id, userId]);
    if (!rows[0]) throw notFound();
    await lockEmployer(db, userId, rows[0].employer_id);
    const current = (await loadTerms(db, rows[0].employer_id)).find((t) => t.id === id);
    if (!current) throw notFound();
    return { employerId: rows[0].employer_id as string, current };
  }

  app.patch('/terms/:id', async (req) => {
    const id = idParam(req);
    const patch = z.record(z.string(), z.unknown()).parse(req.body);
    return tx(ctx.pool, async (db) => {
      const { employerId, current } = await lockTerms(db, req.user.id, id);
      const t = termsSchema.parse({ ...current, ...patch });
      await db.query(
        `UPDATE pay_terms SET amount = $2, amount_type = $3, deduction_pct = $4, currency = $5, effective_from = $6 WHERE id = $1`,
        [id, t.amount, t.amount_type, t.deduction_pct, t.currency, t.effective_from],
      ).catch(conflict);
      await saveSchedule(db, id, t.schedule);
      const from = t.effective_from < current.effective_from ? t.effective_from : current.effective_from;
      await rebuildSchedule(db, employerId, from, ctx.now());
      return oneTerms(db, employerId, id);
    });
  });

  app.delete('/terms/:id', async (req, reply) => {
    const id = idParam(req);
    await tx(ctx.pool, async (db) => {
      const { employerId, current } = await lockTerms(db, req.user.id, id);
      await db.query('DELETE FROM pay_terms WHERE id = $1', [id]);
      await rebuildSchedule(db, employerId, current.effective_from, ctx.now());
    });
    return reply.code(204).send();
  });
}
