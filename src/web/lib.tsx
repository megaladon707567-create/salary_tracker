import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { currencyDigits, type Terms } from '../shared/calc.ts';

export type Me = { email: string; timezone: string; reminders_enabled: boolean };
export type Employer = { id: string; name: string; tracking_from: string; archived: boolean };
export type Status = 'expected' | 'received' | 'underpaid' | 'overdue';
export type PaymentType = 'salary' | 'advance' | 'bonus' | 'other';
export type Payment = {
  id: string; employer_id: string; employer_name?: string; expected_payment_id: string | null;
  amount: string; currency: string; received_on: string; type: PaymentType; note: string;
};
export type Expected = {
  id: string; employer_id: string; employer_name: string; period_month: string; due_date: string; amount_net: string;
  received: string; difference: string; currency: string; status: Status; is_manual: boolean; type: 'salary' | 'advance'; payments: Payment[];
};
export type TermsRow = Terms & { growth_pct: string | null };
export type Overview = {
  today: string; has_employers: boolean; next: Expected | null;
  totals: { currency: string; month: string; year: string }[]; overdue: Expected[];
};

export const TYPE_LABEL: Record<PaymentType, string> = { salary: 'Оклад', advance: 'Аванс', bonus: 'Премия', other: 'Другое' };
export const STATUS_LABEL: Record<Status, string> = { expected: 'Ожидается', received: 'Получена', underpaid: 'Недоплата', overdue: 'Просрочена' };

export class RequestError extends Error {
  code: string;
  fields: Record<string, string>;
  constructor(code: string, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

/** Демо-версия для GitHub Pages работает без сервера; в обычную сборку её код не попадает. */
export const DEMO = import.meta.env.MODE === 'demo';

export async function api<T = void>(method: string, path: string, body?: unknown, key?: string): Promise<T> {
  if (import.meta.env.MODE === 'demo') return (await import('./demo.ts')).demoApi(method, path, body) as Promise<T>;
  let res: Response;
  try {
    res = await fetch('/api/v1' + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(key ? { 'Idempotency-Key': key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined as T;
    const json = await res.json();
    if (res.ok) return json as T;
    if (json.error?.code === 'unauthorized') onUnauthorized();
    throw new RequestError(json.error?.code ?? 'internal', json.error?.message ?? 'Ошибка сервера', json.error?.fields);
  } catch (e) {
    if (e instanceof RequestError) throw e;
    throw new RequestError('network', 'Нет связи с сервером. Данные в форме сохранены, отправьте их ещё раз.');
  }
}

export async function fetchAll<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : '';
    const page: { items: T[]; next_cursor: string | null } = await api('GET', path + query);
    items.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor);
  return items;
}

export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const turn = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const value = await load();
      if (mine === turn.current) { setData(value); setError(null); }
    } catch (e) {
      if (mine === turn.current) setError((e as RequestError).code === 'network' ? 'Нет связи с сервером.' : (e as Error).message);
    }
  }, deps);
  useEffect(() => { void reload(); return () => { turn.current++; }; }, [reload]);
  return { data, error, reload };
}

export function Loading({ error, retry }: { error: string | null; retry: () => void }) {
  if (!error) return <p role="status">Загрузка…</p>;
  return <div className="panel" role="alert"><p>{error}</p><div><button onClick={retry}>Повторить</button></div></div>;
}

export const HiddenSums = createContext(false);

export function Money({ value, currency, sign }: { value: string; currency: string; sign?: boolean }) {
  const hidden = useContext(HiddenSums);
  if (hidden) return <span className="sum"><span aria-hidden="true">•••••</span><span className="sr">сумма скрыта</span> {currency}</span>;
  const digits = currencyDigits(currency);
  const text = new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: /\.0*$/.test(value) || !value.includes('.') ? 0 : digits, maximumFractionDigits: digits,
    signDisplay: sign ? 'exceptZero' : 'auto',
  }).format(value as unknown as number); // строка сохраняет все знаки
  return <span className="sum">{text.replace('-', '−')} {currency}</span>;
}

const utc = (d: string) => new Date(d + 'T00:00:00Z');
export const showDate = (d: string) => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utc(d));
export const showDay = (d: string) => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', weekday: 'short', timeZone: 'UTC' }).format(utc(d));
export const showMonth = (d: string) => {
  const s = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utc(d));
  return s[0]!.toUpperCase() + s.slice(1);
};
/** «52 200,50» → «52200.50» */
export const cleanNumber = (v: string) => v.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');

type FieldProps = { label: string; error?: string; hint?: string; children: (p: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true }) => ReactNode };
export function Field({ label, error, hint, children }: FieldProps) {
  const id = useId();
  const described = [hint && `${id}-h`, error && `${id}-e`].filter(Boolean).join(' ');
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': described || undefined, 'aria-invalid': error ? true : undefined })}
      {hint && <span className="hint" id={`${id}-h`}>{hint}</span>}
      {error && <span className="error" id={`${id}-e`}>{error}</span>}
    </div>
  );
}

/** Отправка формы: ошибки полей, потеря сети и повтор с тем же Idempotency-Key. */
export function useSubmit(action: (key: string) => Promise<void>) {
  const key = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  const running = useRef(false);
  const submit = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await action(key.current);
      key.current = crypto.randomUUID();
    } catch (e) {
      setError(e instanceof RequestError ? e : new RequestError('internal', 'Что-то пошло не так. Попробуйте ещё раз.'));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { submit, busy, error, fields: error?.fields ?? {}, retry: error?.code === 'network' };
}

export function FormError({ error }: { error: RequestError | null }) {
  return <div role="alert">{error && <p className="error">{error.message}</p>}</div>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => opener?.focus?.();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="stack">
        <div className="row between"><h2 id={id}>{title}</h2><button type="button" onClick={onClose}>Закрыть</button></div>
        {children}
      </div>
    </dialog>
  );
}

export function Title({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${children} — Salary Tracker`;
    ref.current?.focus();
  }, [children]);
  return <h1 ref={ref} tabIndex={-1}>{children}</h1>;
}

export function usePersisted(name: string, initial: string): [string, (v: string) => void] {
  const [value, setValue] = useState(() => {
    try { return localStorage.getItem(name) ?? initial; } catch { return initial; }
  });
  return [value, (v) => {
    setValue(v);
    try { localStorage.setItem(name, v); } catch { /* хранилище недоступно */ }
  }];
}
