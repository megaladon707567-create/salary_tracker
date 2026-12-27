import { addDays, hourIn, todayIn } from '../shared/calc.ts';
import { logError, track, tx, type Context } from './context.ts';
import { expectedView, extendSchedule } from './schedule.ts';

const LOCKS = { extend: 710011, reminders: 710012, cleanup: 710013 } as const;
export type JobName = keyof typeof LOCKS;

/** Блокировка в PostgreSQL: вторая копия процесса пропускает задачу, пока первая работает. */
export async function runJob(ctx: Context, name: JobName): Promise<boolean> {
  const client = await ctx.pool.connect();
  let failed: Error | undefined;
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCKS[name]]);
    if (!rows[0].ok) return false;
    try {
      await JOBS[name](ctx);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCKS[name]]).catch((e: Error) => { failed = e; });
    }
    return true;
  } finally {
    client.release(failed);
  }
}

const JOBS: Record<JobName, (ctx: Context) => Promise<void>> = {
  async extend(ctx) {
    const { rows } = await ctx.pool.query('SELECT id FROM employers WHERE archived_at IS NULL');
    for (const { id } of rows) {
      try {
        await tx(ctx.pool, async (db) => {
          await db.query('SELECT 1 FROM employers WHERE id = $1 FOR UPDATE', [id]);
          await extendSchedule(db, id, ctx.now());
        });
      } catch (e) {
        logError('job:extend', e);
      }
    }
  },

  async reminders(ctx) {
    const now = ctx.now();
    const { rows: users } = await ctx.pool.query('SELECT id, email, timezone FROM users WHERE reminders_enabled');
    for (const user of users) {
      try {
        if (hourIn(user.timezone, now) !== 10) continue;
        const today = todayIn(user.timezone, now);
        const { rows } = await ctx.pool.query(
          `SELECT v.id FROM (${expectedView('$2')} WHERE x.user_id = $1 AND x.reminded_at IS NULL
             AND x.due_date BETWEEN $3 AND $4) v WHERE v.status IN ('overdue', 'underpaid')`,
          [user.id, today, addDays(today, -3), addDays(today, -1)],
        );
        if (!rows.length) continue;
        const ids = rows.map((r) => r.id);
        await ctx.sendMail({
          to: user.email,
          subject: 'Проверьте выплату в Salary Tracker',
          text: `Срок выплаты прошёл, но она не отмечена полностью.\n\nОткрыть приложение: ${ctx.origin}/#/payments\n\n`
            + `Отключить напоминания: ${ctx.origin}/#/settings`,
        });
        await ctx.pool.query('UPDATE expected_payments SET reminded_at = $2 WHERE id = ANY($1::uuid[])', [ids, now]);
        await track(ctx, ctx.pool, user.id, 'reminder_sent', { expected_payment_ids: ids });
      } catch (e) {
        logError('job:reminders', e);
      }
    }
  },

  async cleanup(ctx) {
    // Коды живут ещё час после истечения: по ним считается часовой лимит на email.
    await ctx.pool.query(`DELETE FROM login_codes WHERE expires_at < $1::timestamptz - interval '1 hour'`, [ctx.now()]);
    await ctx.pool.query('DELETE FROM sessions WHERE expires_at < $1', [ctx.now()]);
  },
};
