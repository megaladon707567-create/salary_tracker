import { describe, expect, it } from 'vitest';
import {
  addMonths, buildSchedule, dueDate, formatDecimal, growthPct, hourIn, isDate, monthlyNet, parseDecimal, splitByShares, todayIn, type Terms,
} from '../../src/shared/calc.ts';

const terms = (over: Partial<Terms> = {}): Terms => ({
  id: 'a', amount: '100000', amount_type: 'gross', deduction_pct: '13', currency: 'RUB', effective_from: '2026-01-01',
  schedule: [
    { slot: 1, day_of_month: 10, share_pct: '40', type: 'advance' },
    { slot: 2, day_of_month: 25, share_pct: '60', type: 'salary' },
  ],
  ...over,
});

describe('контрольные примеры SPEC', () => {
  it('100 000 до удержаний, 13%, доли 40 и 60 → 34 800 и 52 200', () => {
    expect(monthlyNet(terms())).toBe(8_700_000n);
    const plan = buildSchedule([terms()], '2027-01-01', '2027-01-01').filter((p) => p.period_month === '2027-01-01');
    expect(plan.map((p) => p.amount_net)).toEqual(['34800.00', '52200.00']);
  });
  it('100,00 по долям 33,33 / 33,33 / 33,34', () => {
    expect(splitByShares(10_000n, ['33.33', '33.33', '33.34'])).toEqual([3333n, 3333n, 3334n]);
  });
  it('день 31 в феврале 2027 → 26 февраля', () => expect(dueDate('2027-02-01', 31)).toBe('2027-02-26'));
  it('день 1 в августе 2027 → 30 июля, месяц остаётся августом', () => {
    expect(dueDate('2027-08-01', 1)).toBe('2027-07-30');
    const t = terms({ schedule: [{ slot: 1, day_of_month: 1, share_pct: '100', type: 'salary' }] });
    const row = buildSchedule([t], '2027-07-15', '2027-07-15')[0];
    expect(row).toMatchObject({ due_date: '2027-07-30', period_month: '2027-08-01' });
  });
  it('рост со 100 000 до 115 000 → 15,0%', () => {
    expect(growthPct(terms(), terms({ amount: '115000' }))).toBe('15.0');
  });
});

describe('деньги', () => {
  it('округляет половину вверх до единицы валюты', () => {
    expect(monthlyNet(terms({ amount: '0.05', deduction_pct: '50' }))).toBe(3n);
    expect(monthlyNet(terms({ amount: '101', deduction_pct: '50', currency: 'JPY' }))).toBe(51n);
    expect(monthlyNet(terms({ amount: '1.234', amount_type: 'net', deduction_pct: null, currency: 'KWD' }))).toBe(1234n);
  });
  it('остаток достаётся последнему слоту, сумма сходится', () => {
    const parts = splitByShares(10_001n, ['50', '50']);
    expect(parts).toEqual([5000n, 5001n]);
  });
  it('разбирает и форматирует десятичные строки', () => {
    expect(parseDecimal('52200.000', 2)).toBe(5_220_000n);
    expect(() => parseDecimal('1.234', 2)).toThrow();
    expect(formatDecimal(-5n, 2)).toBe('-0.05');
    expect(formatDecimal(7n, 0)).toBe('7');
  });
  it('рост не считается при разной валюте или типе, падение — с минусом', () => {
    expect(growthPct(null, terms())).toBeNull();
    expect(growthPct(terms(), terms({ currency: 'USD' }))).toBeNull();
    expect(growthPct(terms(), terms({ amount_type: 'net' }))).toBeNull();
    expect(growthPct(terms(), terms({ amount: '95000' }))).toBe('-5.0');
  });
});

describe('график', () => {
  it('идёт до «сегодня + 3 месяца» и не раньше tracking_from', () => {
    const plan = buildSchedule([terms()], '2027-01-11', '2027-01-11');
    expect(plan[0]!.due_date).toBe('2027-01-25');
    expect(plan.at(-1)!.due_date).toBe('2027-04-09');
  });
  it('видит выплату следующего месяца, перенесённую внутрь горизонта', () => {
    const t = terms({ schedule: [{ slot: 1, day_of_month: 1, share_pct: '100', type: 'salary' }] });
    expect(buildSchedule([t], '2027-04-30', '2027-04-30').at(-1)).toMatchObject({ due_date: '2027-07-30', period_month: '2027-08-01' });
  });
  it('применяет условия по получившейся дате, слот не двоится', () => {
    const plan = buildSchedule([terms(), terms({ id: 'b', amount: '200000', effective_from: '2027-02-15' })], '2027-02-01', '2027-02-01');
    const feb = plan.filter((p) => p.period_month === '2027-02-01');
    expect(feb.map((p) => [p.terms_id, p.slot])).toEqual([['a', 1], ['b', 2]]);
  });
  it('даты', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(isDate('2027-02-29')).toBe(false);
  });
  it('«сегодня» зависит от часового пояса', () => {
    const now = new Date('2027-01-01T20:30:00Z');
    expect(todayIn('Asia/Tashkent', now)).toBe('2027-01-02');
    expect(todayIn('America/New_York', now)).toBe('2027-01-01');
    expect(hourIn('Asia/Tashkent', new Date('2027-01-01T05:10:00Z'))).toBe(10);
  });
});
