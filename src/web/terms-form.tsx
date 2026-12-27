import { useMemo, useState } from 'react';
import { buildSchedule, CURRENCIES, DEFAULT_CURRENCY, isDate, parseDecimal, type AmountType, type Terms } from '../shared/calc.ts';
import { cleanNumber, Field, FormError, Money, showDate, useSubmit } from './lib.tsx';

const currencyName = new Intl.DisplayNames('ru', { type: 'currency' });
const MAIN = ['UZS', 'USD', 'EUR', 'RUB', 'KZT'];
const OPTIONS = [...MAIN, ...CURRENCIES.filter((c) => !MAIN.includes(c))];

type Draft = {
  amount: string; amount_type: AmountType; deduction_pct: string; currency: string; effective_from: string;
  schedule: { day: string; share: string; type: 'salary' | 'advance' }[];
};

const draftFrom = (t: Terms | null, today: string): Draft => t
  ? {
    amount: t.amount, amount_type: t.amount_type, deduction_pct: t.deduction_pct ? String(Number(t.deduction_pct)) : '', currency: t.currency,
    effective_from: t.effective_from,
    schedule: t.schedule.map((s) => ({ day: String(s.day_of_month), share: String(Number(s.share_pct)), type: s.type })),
  }
  : {
    amount: '', amount_type: 'net', deduction_pct: '', currency: DEFAULT_CURRENCY, effective_from: today,
    schedule: [{ day: '', share: '100', type: 'salary' }],
  };

const toBody = (d: Draft) => ({
  amount: cleanNumber(d.amount), amount_type: d.amount_type,
  deduction_pct: d.amount_type === 'gross' ? cleanNumber(d.deduction_pct) : null,
  currency: d.currency, effective_from: d.effective_from,
  schedule: d.schedule.map((s) => ({ day_of_month: Number(s.day), share_pct: cleanNumber(s.share), type: s.type })),
});
export type TermsBody = ReturnType<typeof toBody>;

/** Предпросмотр считает тот же модуль, что и сервер. Пока форма не заполнена — null. */
function preview(body: TermsBody, today: string) {
  try {
    if (!isDate(body.effective_from) || parseDecimal(body.amount, 3) <= 0n) return null;
    if (body.schedule.some((s) => !(s.day_of_month >= 1 && s.day_of_month <= 31))) return null;
    if (body.schedule.reduce((a, s) => a + parseDecimal(s.share_pct, 2), 0n) !== 10_000n) return null;
    if (body.deduction_pct !== null && parseDecimal(body.deduction_pct, 3) > 100_000n) return null;
    return buildSchedule([{ ...body, id: 'draft', schedule: body.schedule.map((s, i) => ({ ...s, slot: i + 1 })) }], today, today);
  } catch {
    return null;
  }
}

export function TermsForm({ initial, today, withName, submitLabel, onSubmit }: {
  initial: Terms | null; today: string; withName?: boolean; submitLabel: string;
  onSubmit: (terms: TermsBody, name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [d, setD] = useState(() => draftFrom(initial, today));
  const set = (patch: Partial<Draft>) => setD((old) => ({ ...old, ...patch }));
  const setSlot = (i: number, patch: Partial<Draft['schedule'][number]>) =>
    set({ schedule: d.schedule.map((s, j) => (i === j ? { ...s, ...patch } : s)) });
  const plan = useMemo(() => preview(toBody(d), today), [d, today]);
  const { submit, busy, error, fields, retry } = useSubmit(() => onSubmit(toBody(d), name));
  // При первом запуске условия вложены в запрос, поэтому у полей есть приставка.
  const err = (path: string) => fields[path] ?? fields[`terms.${path}`];

  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {withName && (
        <Field label="Работодатель" error={fields.name}>
          {(p) => <input {...p} value={name} maxLength={200} autoComplete="organization" onChange={(e) => setName(e.target.value)} />}
        </Field>
      )}
      <fieldset>
        <legend>Какую сумму вы знаете</legend>
        <div className="row">
          <label className="check"><input type="radio" name="amount_type" checked={d.amount_type === 'net'} onChange={() => set({ amount_type: 'net' })} />На руки</label>
          <label className="check"><input type="radio" name="amount_type" checked={d.amount_type === 'gross'} onChange={() => set({ amount_type: 'gross' })} />До удержаний</label>
        </div>
      </fieldset>
      <div className="cols">
        <Field label="Сумма за месяц" error={err('amount')}>
          {(p) => <input {...p} className="money-input" inputMode="decimal" value={d.amount} onChange={(e) => set({ amount: e.target.value })} />}
        </Field>
        <Field label="Валюта" error={err('currency')}>
          {(p) => (
            <select {...p} value={d.currency} onChange={(e) => set({ currency: e.target.value })}>
              {OPTIONS.map((c) => <option key={c} value={c}>{c} — {currencyName.of(c)}</option>)}
            </select>
          )}
        </Field>
        {d.amount_type === 'gross' && (
          <Field label="Удержания, %" error={err('deduction_pct')} hint="Это оценка. Сумму каждой выплаты можно исправить.">
            {(p) => <input {...p} inputMode="decimal" value={d.deduction_pct} onChange={(e) => set({ deduction_pct: e.target.value })} />}
          </Field>
        )}
        <Field label="Действуют с" error={err('effective_from')}>
          {(p) => <input {...p} type="date" value={d.effective_from} onChange={(e) => set({ effective_from: e.target.value })} />}
        </Field>
      </div>
      <fieldset>
        <legend>Дни выплат</legend>
        {d.schedule.map((s, i) => (
          <div className="slot" key={i} role="group" aria-label={`Выплата ${i + 1}`}>
            <Field label="День" error={err(`schedule.${i}.day_of_month`)}>
              {(p) => <input {...p} type="number" min={1} max={31} value={s.day} onChange={(e) => setSlot(i, { day: e.target.value })} />}
            </Field>
            <Field label="Доля, %" error={err(`schedule.${i}.share_pct`)}>
              {(p) => <input {...p} inputMode="decimal" value={s.share} onChange={(e) => setSlot(i, { share: e.target.value })} />}
            </Field>
            <div className="kind">
              <Field label="Тип">
                {(p) => (
                  <select {...p} value={s.type} onChange={(e) => setSlot(i, { type: e.target.value as 'salary' })}>
                    <option value="salary">Оклад</option><option value="advance">Аванс</option>
                  </select>
                )}
              </Field>
            </div>
            {d.schedule.length > 1 && (
              <button type="button" className="link" onClick={() => set({ schedule: d.schedule.filter((_, j) => j !== i) })}>
                Убрать выплату {i + 1}
              </button>
            )}
          </div>
        ))}
        {err('schedule') && <p className="error">{err('schedule')}</p>}
        <div><button type="button" onClick={() => set({ schedule: [...d.schedule, { day: '', share: '', type: 'advance' }] })}>Добавить день выплаты</button></div>
        <p className="hint">Выплата в выходной переносится на пятницу. Сумма долей должна быть 100%.</p>
      </fieldset>
      <section className="stack" aria-label="Предпросмотр">
        <h3>Ближайшие выплаты</h3>
        {plan === null ? <p className="hint">Заполните сумму, дни и доли — здесь появятся даты и суммы.</p>
          : plan.length === 0 ? <p className="hint">В ближайшие 3 месяца выплат по этим условиям нет.</p>
            : <ul className="paid">{plan.slice(0, 4).map((x) => (
              <li key={x.period_month + x.slot} className="row between"><span>{showDate(x.due_date)}</span><Money value={x.amount_net} currency={x.currency} /></li>
            ))}</ul>}
      </section>
      <FormError error={error} />
      <div><button className="primary" disabled={busy}>{retry ? 'Отправить ещё раз' : submitLabel}</button></div>
    </form>
  );
}
