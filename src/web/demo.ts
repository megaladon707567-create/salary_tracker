// Демо-версия без сервера: вымышленные данные лежат в браузере посетителя.
// Правила повторяют src/server, суммы и график считает общий модуль calc.ts.
import {
  addDays, addMonths, buildSchedule, currencyDigits, formatDecimal, growthPct, isCurrency, isDate, parseDecimal, toCurrency, todayIn, type Terms,
} from '../shared/calc.ts';
import { RequestError, type Employer, type Expected, type Me, type Payment, type Status } from './lib.tsx';

type StoredTerms = Terms & { employer_id: string };
type StoredExpected = {
  id: string; employer_id: string; terms_id: string | null; period_month: string; slot: number; due_date: string;
  amount_net: string; currency: string; is_manual: boolean; type: 'salary' | 'advance';
};
type State = { me: Me; employers: Employer[]; terms: StoredTerms[]; expected: StoredExpected[]; payments: Payment[] };

const KEY = 'salary-tracker-demo-v1';
const uid = () => crypto.randomUUID();
const missing = () => new RequestError('not_found', 'Объект не найден');
const invalid = (fields: Record<string, string>) => new RequestError('invalid', 'Проверьте поля', fields);
const byDate = <T extends { id: string }>(date: (v: T) => string) => (a: T, b: T) =>
  date(a) < date(b) ? -1 : date(a) > date(b) ? 1 : a.id < b.id ? -1 : 1;

const today = (s: State) => todayIn(s.me.timezone);
const termsOf = (s: State, employerId: string) =>
  s.terms.filter((t) => t.employer_id === employerId).sort(byDate((t) => t.effective_from));
const hasPayments = (s: State, id: string) => s.payments.some((p) => p.expected_payment_id === id);

function extend(s: State, employerId: string): void {
  const employer = s.employers.find((e) => e.id === employerId)!;
  if (employer.archived) return;
  for (const p of buildSchedule(termsOf(s, employerId), employer.tracking_from, today(s))) {
    if (s.expected.some((x) => x.employer_id === employerId && x.period_month === p.period_month && x.slot === p.slot)) continue;
    s.expected.push({ ...p, id: uid(), employer_id: employerId, is_manual: false });
  }
}

function rebuild(s: State, employerId: string, from: string): void {
  s.expected = s.expected.filter((x) =>
    x.employer_id !== employerId || x.due_date < from || x.is_manual || hasPayments(s, x.id));
  extend(s, employerId);
}

function view(s: State, x: StoredExpected): Expected {
  const digits = currencyDigits(x.currency);
  const payments = s.payments.filter((p) => p.expected_payment_id === x.id).sort(byDate((p) => p.received_on));
  const received = payments.reduce((a, p) => a + parseDecimal(p.amount, digits), 0n);
  const net = parseDecimal(x.amount_net, digits);
  const status: Status = received >= net ? 'received' : x.due_date >= today(s) ? 'expected' : received > 0n ? 'underpaid' : 'overdue';
  return {
    id: x.id, employer_id: x.employer_id, employer_name: s.employers.find((e) => e.id === x.employer_id)!.name,
    period_month: x.period_month, due_date: x.due_date, amount_net: formatDecimal(net, digits), received: formatDecimal(received, digits),
    difference: formatDecimal(received - net, digits), currency: x.currency, status, is_manual: x.is_manual, type: x.type, payments,
  };
}
const views = (s: State) => [...s.expected].sort(byDate((x) => x.due_date)).map((x) => view(s, x));

function amount(value: unknown, currency: string, field: string, allowZero = false): string {
  const v = String(value ?? '');
  if (!/^\d{1,15}(\.\d{1,3})?$/.test(v)) throw invalid({ [field]: 'Введите сумму' });
  if (!allowZero && !/[1-9]/.test(v)) throw invalid({ [field]: 'Сумма должна быть больше нуля' });
  try {
    return toCurrency(v, currency);
  } catch {
    throw invalid({ [field]: 'Слишком много знаков для этой валюты' });
  }
}
function date(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isDate(value)) throw invalid({ [field]: 'Введите дату' });
  return value;
}
function employerName(value: unknown): string {
  const name = String(value ?? '').trim();
  if (!name) throw invalid({ name: 'Введите название' });
  return name;
}
const isPct = (v: string | null, scale: number) =>
  v !== null && new RegExp(`^\\d{1,3}(\\.\\d{1,${scale}})?$`).test(v) && Number(v) <= 100;

function checkTerms(b: any): Omit<Terms, 'id'> {
  if (!isCurrency(b.currency)) throw invalid({ currency: 'Неизвестная валюта' });
  const fields: Record<string, string> = {};
  if (b.amount_type === 'gross' && !isPct(b.deduction_pct, 3)) fields.deduction_pct = 'Введите процент от 0 до 100';
  let shares = 0n;
  (b.schedule as any[]).forEach((x, i) => {
    if (!Number.isInteger(x.day_of_month) || x.day_of_month < 1 || x.day_of_month > 31) fields[`schedule.${i}.day_of_month`] = 'От 1 до 31';
    if (!isPct(x.share_pct, 2) || Number(x.share_pct) === 0) fields[`schedule.${i}.share_pct`] = 'Введите долю в процентах';
    else shares += parseDecimal(x.share_pct, 2);
  });
  if (!Object.keys(fields).some((f) => f.endsWith('share_pct')) && shares !== 10_000n) fields.schedule = 'Сумма долей должна быть ровно 100%';
  try { amount(b.amount, b.currency, 'amount'); } catch (e) { Object.assign(fields, (e as RequestError).fields); }
  try { date(b.effective_from, 'effective_from'); } catch (e) { Object.assign(fields, (e as RequestError).fields); }
  if (Object.keys(fields).length) throw invalid(fields);
  return {
    amount: toCurrency(b.amount, b.currency), amount_type: b.amount_type, deduction_pct: b.amount_type === 'gross' ? b.deduction_pct : null,
    currency: b.currency, effective_from: b.effective_from, schedule: b.schedule.map((x: any, i: number) => ({ ...x, slot: i + 1 })),
  };
}

function saveTerms(s: State, employerId: string, body: unknown, current?: StoredTerms): string {
  const t = checkTerms(body);
  if (s.terms.some((x) => x.employer_id === employerId && x !== current && x.effective_from === t.effective_from)) {
    throw new RequestError('terms_exist', 'Условия на эту дату уже есть', { effective_from: 'Условия на эту дату уже есть' });
  }
  const from = current && current.effective_from < t.effective_from ? current.effective_from : t.effective_from;
  const id = current?.id ?? uid();
  s.terms = [...s.terms.filter((x) => x !== current), { ...t, id, employer_id: employerId }];
  rebuild(s, employerId, from);
  return id;
}

function addPayment(s: State, p: Omit<Payment, 'id'>): Payment {
  const payment = { ...p, id: uid() };
  s.payments.push(payment);
  return payment;
}

/** Пример строится от сегодняшней даты, поэтому не устаревает. */
function seed(): State {
  const s: State = {
    me: { email: 'demo@example.com', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', reminders_enabled: true },
    employers: [], terms: [], expected: [], payments: [],
  };
  const now = today(s);
  const month = now.slice(0, 8) + '01';
  const add = (name: string) => {
    const e = { id: uid(), name, tracking_from: addMonths(month, -4), archived: false };
    s.employers.push(e);
    return e.id;
  };
  const main = add('Ромашка');
  const schedule = [{ day_of_month: 10, share_pct: '40', type: 'advance' }, { day_of_month: 25, share_pct: '60', type: 'salary' }];
  const base = { amount_type: 'gross', deduction_pct: '12', currency: 'UZS', schedule };
  saveTerms(s, main, { ...base, amount: '10000000', effective_from: addMonths(month, -14) });
  saveTerms(s, main, { ...base, amount: '11500000', effective_from: addMonths(month, -2) });
  const side = add('Студия «Север»');
  saveTerms(s, side, {
    amount: '800', amount_type: 'net', deduction_pct: null, currency: 'USD', effective_from: addMonths(month, -4),
    schedule: [{ day_of_month: 15, share_pct: '100', type: 'salary' }],
  });
  const past = views(s).filter((x) => x.due_date < now);
  const late = past.filter((x) => x.employer_id === main).slice(-2);
  for (const x of past) {
    if (x === late[1]) continue; // последняя выплата просрочена
    addPayment(s, {
      employer_id: x.employer_id, expected_payment_id: x.id, amount: x === late[0] ? '3000000.00' : x.amount_net,
      currency: x.currency, received_on: x.due_date, type: x.type, note: '',
    });
  }
  addPayment(s, {
    employer_id: main, expected_payment_id: null, amount: '2000000.00', currency: 'UZS',
    received_on: addDays(now, -5), type: 'bonus', note: 'Премия за квартал',
  });
  return s;
}

let memory: State | null = null;
function load(): State {
  if (memory) return structuredClone(memory);
  let s: State | null = null;
  try { s = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* хранилище недоступно или повреждено */ }
  s ??= seed();
  for (const e of s.employers) extend(s, e.id);
  return s;
}
function save(s: State): void {
  memory = s;
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* данные останутся до закрытия вкладки */ }
}

function handle(s: State, method: string, path: string, query: URLSearchParams, b: any): unknown {
  const [root, id, action] = path.split('/').filter(Boolean);
  const route = `${method} ${root}${id ? '/:id' : ''}${action ? '/' + action : ''}`;
  const find = <T extends { id: string }>(list: T[]): T => {
    const item = list.find((v) => v.id === id);
    if (!item) throw missing();
    return item;
  };
  const list = (items: unknown[]) => ({ items, next_cursor: null });
  const paymentOut = (p: Payment) => ({ ...p, employer_name: s.employers.find((e) => e.id === p.employer_id)!.name });

  switch (route) {
    case 'GET me': return s.me;
    case 'PATCH me': return Object.assign(s.me, b);
    case 'GET employers': return list(s.employers);
    case 'POST employers': {
      const e = { id: uid(), name: employerName(b.name), tracking_from: today(s), archived: false };
      s.employers.push(e);
      if (b.terms) saveTerms(s, e.id, b.terms);
      return e;
    }
    case 'PATCH employers/:id': {
      const e = find(s.employers);
      if (b.name !== undefined) e.name = employerName(b.name);
      if (b.archived === true && !e.archived) {
        e.archived = true;
        s.expected = s.expected.filter((x) => x.employer_id !== e.id || x.due_date <= today(s) || hasPayments(s, x.id));
      } else if (b.archived === false && e.archived) {
        Object.assign(e, { archived: false, tracking_from: today(s) });
        extend(s, e.id);
      }
      return e;
    }
    case 'GET employers/:id/terms': {
      const all = termsOf(s, find(s.employers).id);
      return list(all.map((t, i) => ({ ...t, growth_pct: growthPct(all[i - 1] ?? null, t) })).reverse());
    }
    case 'POST employers/:id/terms': return { id: saveTerms(s, find(s.employers).id, b) };
    case 'PATCH terms/:id': {
      const t = find(s.terms);
      return { id: saveTerms(s, t.employer_id, { ...t, ...b }, t) };
    }
    case 'DELETE terms/:id': {
      const t = find(s.terms);
      s.terms = s.terms.filter((x) => x !== t);
      for (const x of s.expected) if (x.terms_id === t.id) x.terms_id = null;
      return void rebuild(s, t.employer_id, t.effective_from);
    }
    case 'GET expected-payments': {
      const status = query.get('status');
      return list(views(s).filter((x) => !status || x.status === status));
    }
    case 'PATCH expected-payments/:id': {
      const x = find(s.expected);
      if (b.due_date !== undefined) x.due_date = date(b.due_date, 'due_date');
      if (b.amount_net !== undefined) x.amount_net = amount(b.amount_net, x.currency, 'amount_net', true);
      x.is_manual = true;
      return view(s, x);
    }
    case 'POST expected-payments/:id/confirm': {
      const x = view(s, find(s.expected));
      if (x.status === 'received') throw new RequestError('already_closed', 'Выплата уже закрыта');
      return addPayment(s, {
        employer_id: x.employer_id, expected_payment_id: x.id, amount: x.difference.slice(1), currency: x.currency,
        received_on: today(s), type: x.type, note: '',
      });
    }
    case 'GET payments': return list([...s.payments].sort(byDate((p) => p.received_on)).reverse().map(paymentOut));
    case 'POST payments': {
      if (!s.employers.some((e) => e.id === b.employer_id)) throw missing();
      return addPayment(s, {
        employer_id: b.employer_id, expected_payment_id: b.expected_payment_id, amount: amount(b.amount, b.currency, 'amount'),
        currency: b.currency, received_on: date(b.received_on, 'received_on'), type: b.type, note: b.note,
      });
    }
    case 'PATCH payments/:id': {
      const p = find(s.payments);
      return Object.assign(p, {
        amount: amount(b.amount, p.currency, 'amount'), received_on: date(b.received_on, 'received_on'), type: b.type, note: b.note,
      });
    }
    case 'DELETE payments/:id': {
      const p = find(s.payments);
      s.payments = s.payments.filter((x) => x !== p);
      return undefined;
    }
    case 'GET overview': {
      const now = today(s);
      const all = views(s);
      const paid = s.payments.filter((p) => p.received_on.slice(0, 4) === now.slice(0, 4));
      const sum = (items: Payment[], currency: string) => {
        const d = currencyDigits(currency);
        return formatDecimal(items.filter((p) => p.currency === currency).reduce((a, p) => a + parseDecimal(p.amount, d), 0n), d);
      };
      return {
        today: now, has_employers: s.employers.length > 0,
        next: all.find((x) => x.status === 'expected') ?? null,
        overdue: all.filter((x) => x.status === 'overdue' || x.status === 'underpaid'),
        totals: [...new Set(paid.map((p) => p.currency))].sort().map((currency) => ({
          currency, year: sum(paid, currency), month: sum(paid.filter((p) => p.received_on.slice(0, 7) === now.slice(0, 7)), currency),
        })),
      };
    }
    default: throw missing();
  }
}

export async function demoApi(method: string, path: string, body?: unknown): Promise<unknown> {
  const [pathname, query] = path.split('?');
  const s = load(); // копия: при ошибке изменения не сохраняются
  const result = handle(s, method, pathname!, new URLSearchParams(query), structuredClone(body));
  save(s);
  return structuredClone(result);
}
