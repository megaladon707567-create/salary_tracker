// Единый модуль расчётов: его используют API, фоновый процесс и предпросмотр в интерфейсе.
// Деньги считаются в BigInt, даты — строки YYYY-MM-DD без времени.

const ZERO_DECIMAL = new Set(
  'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'.split(' '),
);
const THREE_DECIMAL = new Set('BHD IQD JOD KWD LYD OMR TND'.split(' '));
// Валюты с четырьмя знаками не помещаются в numeric(18,3).
const UNSUPPORTED = new Set(['CLF', 'UYW']);

export const DEFAULT_CURRENCY = 'UZS';
export const CURRENCIES = Intl.supportedValuesOf('currency').filter((c) => !UNSUPPORTED.has(c));
const CURRENCY_SET = new Set(CURRENCIES);
export const isCurrency = (c: string) => CURRENCY_SET.has(c);
export const currencyDigits = (c: string) =>
  ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;

/** Десятичная строка → целое число единиц 10^-scale. Лишние ненулевые знаки — ошибка. */
export function parseDecimal(value: string, scale: number): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m) throw new RangeError('invalid decimal');
  const frac = (m[3] ?? '').replace(/0+$/, '');
  if (frac.length > scale) throw new RangeError('too many decimals');
  const n = BigInt(m[2]! + frac.padEnd(scale, '0'));
  return m[1] ? -n : n;
}

export function formatDecimal(value: bigint, scale: number): string {
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  return (value < 0n ? '-' : '') + whole + (scale ? '.' + digits.slice(-scale) : '');
}

/** Приводит сумму из базы (три знака) к числу знаков валюты. */
export function toCurrency(value: string, currency: string): string {
  const d = currencyDigits(currency);
  return formatDecimal(parseDecimal(value, d), d);
}

export type AmountType = 'gross' | 'net';
export type ScheduleItem = {
  slot: number;
  day_of_month: number;
  share_pct: string;
  type: 'salary' | 'advance';
};
export type Terms = {
  id: string;
  amount: string;
  amount_type: AmountType;
  deduction_pct: string | null;
  currency: string;
  effective_from: string;
  schedule: ScheduleItem[];
};

/** Сумма на руки за месяц в минимальных единицах валюты, половина — вверх. */
export function monthlyNet(t: Pick<Terms, 'amount' | 'amount_type' | 'deduction_pct' | 'currency'>): bigint {
  const keep = t.amount_type === 'gross' ? 100_000n - parseDecimal(t.deduction_pct ?? '0', 3) : 100_000n;
  const num = parseDecimal(t.amount, 3) * keep;
  const den = 100_000n * 10n ** BigInt(3 - currencyDigits(t.currency));
  return (2n * num + den) / (2n * den);
}

/** Делит сумму месяца по долям: вниз, остаток — последнему слоту. */
export function splitByShares(total: bigint, shares: string[]): bigint[] {
  const parts = shares.map((s) => (total * parseDecimal(s, 2)) / 10_000n);
  const rest = total - parts.reduce((a, b) => a + b, 0n);
  if (parts.length) parts[parts.length - 1]! += rest;
  return parts;
}

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const parts = (date: string) => date.split('-').map(Number) as [number, number, number];

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900-01-01') return false;
  const [y, m, d] = parts(value);
  return iso(y, m - 1, d) === value;
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date);
  return iso(y, m - 1, d + n);
}

/** Прибавляет месяцы; если дня нет, берёт последний день месяца. */
export function addMonths(date: string, n: number): string {
  const [y, m, d] = parts(date);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return iso(y, m - 1 + n, Math.min(d, last));
}

export function dueDate(periodMonth: string, dayOfMonth: number): string {
  const [y, m] = parts(periodMonth);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const date = iso(y, m - 1, Math.min(dayOfMonth, last));
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  return weekday === 6 ? addDays(date, -1) : weekday === 0 ? addDays(date, -2) : date;
}

export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function hourIn(timezone: string, now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
}

export type PlannedPayment = {
  terms_id: string;
  period_month: string;
  slot: number;
  due_date: string;
  amount_net: string;
  currency: string;
  type: 'salary' | 'advance';
};

export const HORIZON_MONTHS = 3;

/** Выплаты от trackingFrom до «сегодня + 3 месяца» включительно. */
export function buildSchedule(terms: Terms[], trackingFrom: string, today: string): PlannedPayment[] {
  const sorted = [...terms].sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1));
  const first = sorted[0];
  if (!first) return [];
  const horizon = addMonths(today, HORIZON_MONTHS);
  const activeAt = (date: string) => sorted.findLast((t) => t.effective_from <= date);
  const start = trackingFrom > first.effective_from ? trackingFrom : first.effective_from;
  // Выплата 1-го числа может перейти на конец прошлого месяца, поэтому берём месяц с запасом.
  const lastMonth = addMonths(horizon.slice(0, 8) + '01', 1);
  const result: PlannedPayment[] = [];

  for (let month = start.slice(0, 8) + '01'; month <= lastMonth; month = addMonths(month, 1)) {
    const candidates: PlannedPayment[] = [];
    for (const t of sorted) {
      const digits = currencyDigits(t.currency);
      const items = [...t.schedule].sort((a, b) => a.slot - b.slot);
      const amounts = splitByShares(monthlyNet(t), items.map((i) => i.share_pct));
      items.forEach((item, i) => {
        const due = dueDate(month, item.day_of_month);
        if (due < start || due > horizon || activeAt(due) !== t) return;
        candidates.push({
          terms_id: t.id, period_month: month, slot: item.slot, due_date: due,
          amount_net: formatDecimal(amounts[i]!, digits), currency: t.currency, type: item.type,
        });
      });
    }
    // При смене условий в середине месяца слот занимает более ранняя выплата.
    candidates.sort((a, b) => (a.due_date === b.due_date ? a.slot - b.slot : a.due_date < b.due_date ? -1 : 1));
    const taken = new Set<number>();
    for (const c of candidates) {
      if (taken.has(c.slot)) continue;
      taken.add(c.slot);
      result.push(c);
    }
  }
  return result.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.slot - b.slot));
}

type Comparable = Pick<Terms, 'amount' | 'amount_type' | 'currency'>;

/** Рост оклада в процентах с одним знаком или null, если сравнивать нельзя. */
export function growthPct(prev: Comparable | null, next: Comparable): string | null {
  if (!prev || prev.currency !== next.currency || prev.amount_type !== next.amount_type) return null;
  const a = parseDecimal(prev.amount, 3);
  const diff = (parseDecimal(next.amount, 3) - a) * 1000n;
  const abs = diff < 0n ? -diff : diff;
  const rounded = (2n * abs + a) / (2n * a);
  return formatDecimal(diff < 0n ? -rounded : rounded, 1);
}
