import { buildSchedule, todayIn, type Terms } from '../shared/calc.ts';
import type { Db } from './context.ts';

export async function loadTerms(db: Db, employerId: string): Promise<Terms[]> {
  const { rows } = await db.query<Terms>(
    `SELECT t.id, t.amount, t.amount_type, t.deduction_pct, t.currency, t.effective_from,
            (SELECT json_agg(json_build_object('slot', s.slot, 'day_of_month', s.day_of_month,
               'share_pct', s.share_pct::text, 'type', s.type) ORDER BY s.slot)
             FROM pay_schedule_items s WHERE s.terms_id = t.id) AS schedule
     FROM pay_terms t WHERE t.employer_id = $1 ORDER BY t.effective_from`,
    [employerId],
  );
  return rows;
}

/** Создаёт недостающие выплаты. Вызывающий код держит блокировку строки работодателя. */
export async function extendSchedule(db: Db, employerId: string, now: Date): Promise<void> {
  const { rows } = await db.query(
    `SELECT e.user_id, e.tracking_from, e.archived_at, u.timezone
     FROM employers e JOIN users u ON u.id = e.user_id WHERE e.id = $1`,
    [employerId],
  );
  const employer = rows[0];
  if (!employer || employer.archived_at) return;
  const plan = buildSchedule(await loadTerms(db, employerId), employer.tracking_from, todayIn(employer.timezone, now));
  if (!plan.length) return;
  await db.query(
    `INSERT INTO expected_payments (user_id, employer_id, terms_id, period_month, slot, due_date, amount_net, currency)
     SELECT $1, $2, * FROM unnest($3::uuid[], $4::date[], $5::int[], $6::date[], $7::numeric[], $8::text[])
     ON CONFLICT (employer_id, period_month, slot) DO NOTHING`,
    [
      employer.user_id, employerId, plan.map((p) => p.terms_id), plan.map((p) => p.period_month),
      plan.map((p) => p.slot), plan.map((p) => p.due_date), plan.map((p) => p.amount_net), plan.map((p) => p.currency),
    ],
  );
}

/** Удаляет выплаты со сроком не раньше from и строит график заново; ручные и оплаченные не трогает. */
export async function rebuildSchedule(db: Db, employerId: string, from: string, now: Date): Promise<void> {
  await db.query(
    `DELETE FROM expected_payments x WHERE x.employer_id = $1 AND x.due_date >= $2 AND NOT x.is_manual
       AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.expected_payment_id = x.id)`,
    [employerId, from],
  );
  await extendSchedule(db, employerId, now);
}

/**
 * Выплаты с полученной суммой и статусом. Статус не хранится, а вычисляется здесь —
 * это единственное место с правилами статуса. today — SQL-параметр с датой пользователя.
 */
export const expectedView = (today: string) => `
  SELECT x.id, x.user_id, x.employer_id, x.terms_id, x.slot, x.period_month, x.due_date, x.amount_net, x.currency,
         x.is_manual, x.reminded_at, r.received, r.received - x.amount_net AS difference,
         CASE WHEN r.received >= x.amount_net THEN 'received'
              WHEN x.due_date >= ${today}::date THEN 'expected'
              WHEN r.received > 0 THEN 'underpaid'
              ELSE 'overdue' END AS status
  FROM expected_payments x
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(p.amount), 0) AS received FROM payments p WHERE p.expected_payment_id = x.id
  ) r`;
