import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { isCurrency, parseDecimal, toCurrency, todayIn } from '../shared/calc.ts';
import { ApiError, decodeCursor, idParam, notFound, PAGE, page } from './app.ts';
import { track, tx, type Context } from './context.ts';
import { checkDigits, lockEmployer, zAmount, zDate } from './routes-employers.ts';
import { expectedView } from './schedule.ts';

const paymentType = z.enum(['salary', 'advance', 'bonus', 'other']);
const amount = zAmount.refine((v) => /[1-9]/.test(v), 'Сумма должна быть больше нуля');
const note = z.string().max(500, 'Не больше 500 знаков');
const entryMs = z.int().min(0).max(86_400_000).optional();
const badDigits = (field: string) =>
  new ApiError(400, 'invalid', 'Проверьте поля', { [field]: 'Слишком много знаков для этой валюты' });
const closed = () => new ApiError(409, 'already_closed', 'Выплата уже закрыта');

function idempotencyKey(req: FastifyRequest): string | null {
  const key = req.headers['idempotency-key'];
  if (key === undefined) return null;
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(key)) {
    throw new ApiError(400, 'invalid', 'Неверный Idempotency-Key');
  }
  return key;
}

const paymentOut = (p: any) => ({
  id: p.id, employer_id: p.employer_id, employer_name: p.employer_name, expected_payment_id: p.expected_payment_id,
  amount: toCurrency(p.amount, p.currency), currency: p.currency, received_on: p.received_on, type: p.type, note: p.note,
});
const expectedOut = (x: any) => ({
  id: x.id, employer_id: x.employer_id, employer_name: x.employer_name, period_month: x.period_month, due_date: x.due_date,
  amount_net: toCurrency(x.amount_net, x.currency), received: toCurrency(x.received, x.currency),
  difference: toCurrency(x.difference, x.currency), currency: x.currency, status: x.status, is_manual: x.is_manual,
  type: x.type, payments: x.payments.map(paymentOut),
});

/** Выплаты с именем работодателя, типом и привязанными платежами. $1 — пользователь, $2 — сегодня. */
const detailed = (where: string) => `
  SELECT v.*, e.name AS employer_name, coalesce(s.type, 'salary') AS type, coalesce(l.list, '[]') AS payments
  FROM (${expectedView('$2')} WHERE x.user_id = $1) v
  JOIN employers e ON e.id = v.employer_id
  LEFT JOIN pay_schedule_items s ON s.terms_id = v.terms_id AND s.slot = v.slot
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object('id', p.id, 'employer_id', p.employer_id, 'expected_payment_id', p.expected_payment_id,
      'amount', p.amount::text, 'currency', p.currency, 'received_on', p.received_on, 'type', p.type, 'note', p.note)
      ORDER BY p.received_on, p.created_at) AS list
    FROM payments p WHERE p.expected_payment_id = v.id
  ) l ON true
  WHERE ${where}`;

const csvCell = (value: unknown): string => {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function payRoutes(app: FastifyInstance, ctx: Context): void {
  const today = (req: FastifyRequest) => todayIn(req.user.timezone, ctx.now());

  async function oneExpected(db: pg.Pool | pg.PoolClient, req: FastifyRequest, id: string) {
    const { rows } = await db.query(detailed('v.id = $3'), [req.user.id, today(req), id]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  async function byKey(db: pg.PoolClient, userId: string, key: string | null) {
    if (!key) return null;
    const { rows } = await db.query('SELECT * FROM payments WHERE user_id = $1 AND idempotency_key = $2', [userId, key]);
    return rows[0] ?? null;
  }

  /** Запросы с одним ключом выполняются по очереди, даже если они относятся к разным работодателям. */
  const lockKey = (db: pg.PoolClient, userId: string, key: string | null) =>
    key ? db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [`${userId}:${key}`]) : null;

  app.get('/expected-payments', async (req) => {
    const q = z.object({
      from: zDate.optional(), to: zDate.optional(), cursor: z.string().optional(),
      status: z.enum(['expected', 'received', 'underpaid', 'overdue']).optional(),
    }).parse(req.query);
    const [due, id] = decodeCursor(q.cursor, /^\d{4}-\d\d-\d\d$/);
    const { rows } = await ctx.pool.query(
      `${detailed(`($3::date IS NULL OR v.due_date >= $3) AND ($4::date IS NULL OR v.due_date <= $4)
         AND ($5::text IS NULL OR v.status = $5) AND ($6::date IS NULL OR (v.due_date, v.id) > ($6::date, $7::uuid))`)}
       ORDER BY v.due_date, v.id LIMIT ${PAGE + 1}`,
      [req.user.id, today(req), q.from ?? null, q.to ?? null, q.status ?? null, due, id],
    );
    const p = page(rows, (r) => [r.due_date, r.id]);
    return { ...p, items: p.items.map(expectedOut) };
  });

  app.patch('/expected-payments/:id', async (req) => {
    const id = idParam(req);
    const body = z.object({ due_date: zDate.optional(), amount_net: zAmount.optional() })
      .refine((b) => b.due_date !== undefined || b.amount_net !== undefined, 'Укажите срок или сумму').parse(req.body);
    return tx(ctx.pool, async (db) => {
      const found = await oneExpected(db, req, id);
      await lockEmployer(db, req.user.id, found.employer_id);
      if (body.amount_net !== undefined && !checkDigits(body.amount_net, found.currency)) throw badDigits('amount_net');
      const res = await db.query(
        `UPDATE expected_payments SET due_date = coalesce($3, due_date), amount_net = coalesce($4, amount_net), is_manual = true,
           reminded_at = CASE WHEN $3::date >= $5::date THEN NULL ELSE reminded_at END
         WHERE id = $1 AND user_id = $2`,
        [id, req.user.id, body.due_date ?? null, body.amount_net ?? null, today(req)],
      );
      if (!res.rowCount) throw notFound();
      return expectedOut(await oneExpected(db, req, id));
    });
  });

  app.post('/expected-payments/:id/confirm', async (req, reply) => {
    const id = idParam(req);
    const body = z.object({ received_on: zDate.optional(), entry_ms: entryMs }).parse(req.body ?? {});
    const key = idempotencyKey(req);
    const { payment, created } = await tx(ctx.pool, async (db) => {
      await lockKey(db, req.user.id, key);
      const found = await oneExpected(db, req, id);
      await lockEmployer(db, req.user.id, found.employer_id);
      const locked = await db.query('SELECT 1 FROM expected_payments WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, req.user.id]);
      if (!locked.rowCount) throw notFound();
      const repeat = await byKey(db, req.user.id, key);
      if (repeat) {
        if (repeat.expected_payment_id !== id) throw keyConflict();
        return { payment: repeat, created: false };
      }
      const x = await oneExpected(db, req, id);
      const rest = parseDecimal(x.amount_net, 3) - parseDecimal(x.received, 3);
      if (rest <= 0n) throw closed();
      const { rows } = await db.query(
        `INSERT INTO payments (user_id, employer_id, expected_payment_id, amount, currency, received_on, type, idempotency_key)
         SELECT $1, $2, $3, $4::numeric / 1000, $5, $6, $7, $8 RETURNING *`,
        [req.user.id, x.employer_id, id, rest.toString(), x.currency, body.received_on ?? today(req), x.type, key],
      );
      await track(ctx, db, req.user.id, 'payment_added', { method: 'confirm', entry_ms: body.entry_ms ?? null, expected_payment_id: id });
      return { payment: rows[0], created: true };
    });
    return reply.code(created ? 201 : 200).send(paymentOut(payment));
  });

  const keyConflict = () => new ApiError(409, 'key_reused', 'Этот платёж уже записан с другими данными. Обновите страницу');

  app.get('/payments', async (req) => {
    const q = z.object({ cursor: z.string().optional() }).parse(req.query);
    const [on, id] = decodeCursor(q.cursor, /^\d{4}-\d\d-\d\d$/);
    const { rows } = await ctx.pool.query(
      `SELECT p.*, e.name AS employer_name FROM payments p JOIN employers e ON e.id = p.employer_id
       WHERE p.user_id = $1 AND ($2::date IS NULL OR (p.received_on, p.id) < ($2::date, $3::uuid))
       ORDER BY p.received_on DESC, p.id DESC LIMIT ${PAGE + 1}`,
      [req.user.id, on, id],
    );
    const p = page(rows, (r) => [r.received_on, r.id]);
    return { ...p, items: p.items.map(paymentOut) };
  });

  app.post('/payments', async (req, reply) => {
    const body = z.object({
      employer_id: z.uuid(), expected_payment_id: z.uuid().nullable().default(null), amount,
      currency: z.string().refine(isCurrency, 'Неизвестная валюта'), received_on: zDate, type: paymentType,
      note: note.default(''), entry_ms: entryMs,
    }).parse(req.body);
    if (!checkDigits(body.amount, body.currency)) throw badDigits('amount');
    const key = idempotencyKey(req);
    const { payment, created } = await tx(ctx.pool, async (db) => {
      await lockKey(db, req.user.id, key);
      await lockEmployer(db, req.user.id, body.employer_id);
      const repeat = await byKey(db, req.user.id, key);
      if (repeat) {
        const same = repeat.employer_id === body.employer_id && repeat.expected_payment_id === body.expected_payment_id
          && parseDecimal(repeat.amount, 3) === parseDecimal(body.amount, 3) && repeat.currency === body.currency
          && repeat.received_on === body.received_on && repeat.type === body.type && repeat.note === body.note;
        if (!same) throw keyConflict();
        return { payment: repeat, created: false };
      }
      if (body.expected_payment_id) {
        const x = await oneExpected(db, req, body.expected_payment_id);
        if (x.employer_id !== body.employer_id || x.currency !== body.currency) {
          throw new ApiError(400, 'invalid', 'Проверьте поля', { expected_payment_id: 'Работодатель и валюта должны совпадать с выплатой' });
        }
        if (x.status === 'received') throw closed();
      }
      const { rows } = await db.query(
        `INSERT INTO payments (user_id, employer_id, expected_payment_id, amount, currency, received_on, type, note, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [req.user.id, body.employer_id, body.expected_payment_id, body.amount, body.currency, body.received_on, body.type, body.note, key],
      );
      await track(ctx, db, req.user.id, 'payment_added', {
        method: 'form', entry_ms: body.entry_ms ?? null, expected_payment_id: body.expected_payment_id,
      });
      return { payment: rows[0], created: true };
    });
    return reply.code(created ? 201 : 200).send(paymentOut(payment));
  });

  async function lockPayment(db: pg.PoolClient, req: FastifyRequest, id: string) {
    const find = () => db.query('SELECT * FROM payments WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    const first = (await find()).rows[0];
    if (!first) throw notFound();
    await lockEmployer(db, req.user.id, first.employer_id);
    const current = (await find()).rows[0];
    if (!current) throw notFound();
    return current;
  }

  app.patch('/payments/:id', async (req) => {
    const id = idParam(req);
    const body = z.object({ amount: amount.optional(), received_on: zDate.optional(), type: paymentType.optional(), note: note.optional() })
      .parse(req.body);
    return tx(ctx.pool, async (db) => {
      const current = await lockPayment(db, req, id);
      if (body.amount !== undefined && !checkDigits(body.amount, current.currency)) throw badDigits('amount');
      const { rows } = await db.query(
        `UPDATE payments SET amount = coalesce($3, amount), received_on = coalesce($4, received_on),
           type = coalesce($5, type), note = coalesce($6, note) WHERE id = $1 AND user_id = $2 RETURNING *`,
        [id, req.user.id, body.amount ?? null, body.received_on ?? null, body.type ?? null, body.note ?? null],
      );
      return paymentOut(rows[0]);
    });
  });

  app.delete('/payments/:id', async (req, reply) => {
    const id = idParam(req);
    await tx(ctx.pool, async (db) => {
      await lockPayment(db, req, id);
      await db.query('DELETE FROM payments WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    });
    return reply.code(204).send();
  });

  app.get('/overview', async (req) => {
    const t = today(req);
    const year = t.slice(0, 4);
    const args = [req.user.id, t];
    const [next, late, totals, employers] = await Promise.all([
      ctx.pool.query(`${detailed(`v.due_date >= $2::date AND v.status = 'expected'`)} ORDER BY v.due_date, v.id LIMIT 1`, args),
      ctx.pool.query(`${detailed(`v.due_date < $2::date AND v.status IN ('overdue', 'underpaid')`)} ORDER BY v.due_date, v.id LIMIT ${PAGE}`, args),
      ctx.pool.query(
        `SELECT currency, sum(amount) AS year,
                coalesce(sum(amount) FILTER (WHERE date_trunc('month', received_on) = date_trunc('month', $2::date)), 0) AS month
         FROM payments WHERE user_id = $1 AND received_on BETWEEN $3 AND $4 GROUP BY currency ORDER BY currency`,
        [...args, `${year}-01-01`, `${year}-12-31`],
      ),
      ctx.pool.query('SELECT count(*)::int AS n FROM employers WHERE user_id = $1', [req.user.id]),
    ]);
    return {
      today: t,
      has_employers: employers.rows[0].n > 0,
      next: next.rows[0] ? expectedOut(next.rows[0]) : null,
      totals: totals.rows.map((r) => ({ currency: r.currency, month: toCurrency(r.month, r.currency), year: toCurrency(r.year, r.currency) })),
      overdue: late.rows.map(expectedOut),
    };
  });

  app.get('/export.csv', async (req, reply) => {
    const uid = req.user.id;
    const [terms, expected, payments] = await Promise.all([
      ctx.pool.query(
        `SELECT t.*, e.name, (SELECT string_agg(s.day_of_month || ' число: ' || s.share_pct || '%', '; ' ORDER BY s.slot)
           FROM pay_schedule_items s WHERE s.terms_id = t.id) AS plan
         FROM pay_terms t JOIN employers e ON e.id = t.employer_id WHERE e.user_id = $1 ORDER BY e.name, t.effective_from`, [uid]),
      ctx.pool.query(`${detailed('true')} ORDER BY v.due_date, v.id`, [uid, today(req)]),
      ctx.pool.query(
        `SELECT p.*, e.name FROM payments p JOIN employers e ON e.id = p.employer_id
         WHERE p.user_id = $1 ORDER BY p.received_on, p.id`, [uid]),
    ]);
    const types: Record<string, string> = { gross: 'до удержаний', net: 'на руки', salary: 'оклад', advance: 'аванс', bonus: 'премия', other: 'другое' };
    const statuses: Record<string, string> = { received: 'Получена', expected: 'Ожидается', underpaid: 'Недоплата', overdue: 'Просрочена' };
    const lines: unknown[][] = [
      ['Запись', 'ID', 'Работодатель', 'Дата', 'Сумма', 'Валюта', 'Тип', 'Удержания, %', 'График', 'Месяц', 'Получено', 'Статус', 'ID ожидаемой выплаты', 'Заметка'],
      ...terms.rows.map((r) => ['Условия', r.id, r.name, r.effective_from, toCurrency(r.amount, r.currency), r.currency, types[r.amount_type], r.deduction_pct, r.plan, '', '', '', '', '']),
      ...expected.rows.map((r) => ['Ожидаемая выплата', r.id, r.employer_name, r.due_date, toCurrency(r.amount_net, r.currency), r.currency, types[r.type], '', '', r.period_month.slice(0, 7), toCurrency(r.received, r.currency), statuses[r.status], '', '']),
      ...payments.rows.map((r) => ['Платёж', r.id, r.name, r.received_on, toCurrency(r.amount, r.currency), r.currency, types[r.type], '', '', '', '', '', r.expected_payment_id, r.note]),
    ];
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="salary-tracker.csv"')
      .send('\uFEFF' + lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n');
  });
}
