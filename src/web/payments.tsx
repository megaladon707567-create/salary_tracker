import { useRef, useState } from 'react';
import { CURRENCIES, DEFAULT_CURRENCY } from '../shared/calc.ts';
import {
  api, cleanNumber, Dialog, Field, fetchAll, FormError, Loading, Money, showDate, showDay, showMonth, STATUS_LABEL, Title, TYPE_LABEL,
  useLoad, useSubmit, type Employer, type Expected, type Payment, type PaymentType, type Status,
} from './lib.tsx';

const PAYMENT_TYPES = Object.entries(TYPE_LABEL) as [PaymentType, string][];
const remaining = (x: Expected) => (x.difference.startsWith('-') ? x.difference.slice(1) : '0');

/** Новый платёж (по ожидаемой выплате или отдельный) либо правка существующего. */
export function PaymentDialog({ expected, payment, employers, today, onClose, onSaved }: {
  expected?: Expected; payment?: Payment; employers?: Employer[]; today: string; onClose: () => void; onSaved: () => void;
}) {
  const opened = useRef(performance.now());
  const [employerId, setEmployerId] = useState(employers?.[0]?.id ?? '');
  const [currency, setCurrency] = useState(payment?.currency ?? expected?.currency ?? DEFAULT_CURRENCY);
  const [amount, setAmount] = useState(payment?.amount ?? (expected ? remaining(expected) : ''));
  const [date, setDate] = useState(payment?.received_on ?? today);
  const [type, setType] = useState<PaymentType>(payment?.type ?? expected?.type ?? 'bonus');
  const [note, setNote] = useState(payment?.note ?? '');
  const { submit, busy, error, fields, retry } = useSubmit(async (key) => {
    const common = { amount: cleanNumber(amount), received_on: date, type, note };
    if (payment) await api('PATCH', `/payments/${payment.id}`, common);
    else {
      await api('POST', '/payments', {
        ...common, currency, employer_id: expected?.employer_id ?? employerId, expected_payment_id: expected?.id ?? null,
        entry_ms: Math.min(Math.round(performance.now() - opened.current), 86_400_000),
      }, key);
    }
    onSaved();
  });

  return (
    <Dialog title={payment ? 'Изменить платёж' : 'Записать платёж'} onClose={onClose}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {expected && <p>{expected.employer_name}, срок {showDate(expected.due_date)}</p>}
        {!expected && !payment && (
          <>
            <Field label="Работодатель" error={fields.employer_id}>
              {(p) => <select {...p} value={employerId} onChange={(e) => setEmployerId(e.target.value)}>{employers?.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select>}
            </Field>
            <p className="hint">Платёж без ожидаемой выплаты войдёт в итоги дохода, но не в сверку.</p>
          </>
        )}
        <div className="cols">
          <Field label={`Сумма${expected || payment ? `, ${currency}` : ''}`} error={fields.amount}>
            {(p) => <input {...p} autoFocus className="money-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
          </Field>
          {!expected && !payment && (
            <Field label="Валюта" error={fields.currency}>
              {(p) => <select {...p} value={currency} onChange={(e) => setCurrency(e.target.value)}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>}
            </Field>
          )}
          <Field label="Дата получения" error={fields.received_on}>
            {(p) => <input {...p} type="date" value={date} onChange={(e) => setDate(e.target.value)} />}
          </Field>
          <Field label="Тип">
            {(p) => <select {...p} value={type} onChange={(e) => setType(e.target.value as PaymentType)}>{PAYMENT_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
          </Field>
        </div>
        <Field label="Заметка" error={fields.note}>
          {(p) => <textarea {...p} rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
        <FormError error={error} />
        <div><button className="primary" disabled={busy}>{retry ? 'Отправить ещё раз' : 'Сохранить'}</button></div>
      </form>
    </Dialog>
  );
}

function ExpectedDialog({ expected, onClose, onSaved }: { expected: Expected; onClose: () => void; onSaved: () => void }) {
  const [due, setDue] = useState(expected.due_date);
  const [amount, setAmount] = useState(expected.amount_net);
  const { submit, busy, error, fields, retry } = useSubmit(async () => {
    await api('PATCH', `/expected-payments/${expected.id}`, { due_date: due, amount_net: cleanNumber(amount) });
    onSaved();
  });
  return (
    <Dialog title="Изменить ожидаемую выплату" onClose={onClose}>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div className="cols">
          <Field label="Срок" error={fields.due_date}>
            {(p) => <input {...p} type="date" value={due} onChange={(e) => setDue(e.target.value)} />}
          </Field>
          <Field label={`Сумма на руки, ${expected.currency}`} error={fields.amount_net}>
            {(p) => <input {...p} className="money-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
          </Field>
        </div>
        <p className="hint">Если выплаты в этом месяце не будет, поставьте 0. Новые условия оплаты эту выплату уже не изменят.</p>
        <FormError error={error} />
        <div><button className="primary" disabled={busy}>{retry ? 'Отправить ещё раз' : 'Сохранить'}</button></div>
      </form>
    </Dialog>
  );
}

function ConfirmDelete({ payment, onClose, onSaved }: { payment: Payment; onClose: () => void; onSaved: () => void }) {
  const { submit, busy, error } = useSubmit(async () => { await api('DELETE', `/payments/${payment.id}`); onSaved(); });
  return (
    <Dialog title="Удалить платёж?" onClose={onClose}>
      <p><Money value={payment.amount} currency={payment.currency} /> от {showDate(payment.received_on)}. Восстановить его не получится.</p>
      <FormError error={error} />
      <div><button className="danger" disabled={busy} onClick={() => void submit()}>Удалить платёж</button></div>
    </Dialog>
  );
}

export function ConfirmButton({ expected, onSaved }: { expected: Expected; onSaved: () => void }) {
  const { submit, busy, error, retry } = useSubmit(async (key) => {
    await api('POST', `/expected-payments/${expected.id}/confirm`, { entry_ms: 0 }, key);
    onSaved();
  });
  const partial = !/^0(\.0+)?$/.test(expected.received);
  return (
    <>
      <button className="primary" disabled={busy} onClick={() => void submit()}
        aria-label={`${partial ? 'Получен остаток' : 'Получено полностью'}: ${expected.employer_name}, ${showDate(expected.due_date)}`}>
        {retry ? 'Отправить ещё раз' : partial ? 'Получен остаток' : 'Получено полностью'}
      </button>
      <FormError error={error} />
    </>
  );
}

type Open = { kind: 'pay' | 'edit'; x: Expected } | { kind: 'payment' | 'delete'; p: Payment } | { kind: 'new' };

export function useDialogs(today: string, onSaved: () => void, employers?: Employer[]) {
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  const saved = () => { close(); onSaved(); };
  const node = !open ? null
    : open.kind === 'pay' ? <PaymentDialog expected={open.x} today={today} onClose={close} onSaved={saved} />
      : open.kind === 'edit' ? <ExpectedDialog expected={open.x} onClose={close} onSaved={saved} />
        : open.kind === 'payment' ? <PaymentDialog payment={open.p} today={today} onClose={close} onSaved={saved} />
          : open.kind === 'delete' ? <ConfirmDelete payment={open.p} onClose={close} onSaved={saved} />
            : <PaymentDialog employers={employers} today={today} onClose={close} onSaved={saved} />;
  return { open: setOpen, node };
}

function PaymentLine({ p, open, withEmployer }: { p: Payment; open: (o: Open) => void; withEmployer?: boolean }) {
  const label = `платёж от ${showDate(p.received_on)}`;
  return (
    <li className="stack" style={{ gap: 2 }}>
      <div className="row between">
        <span>{withEmployer ? `${p.employer_name}, ` : ''}{showDate(p.received_on)}, {TYPE_LABEL[p.type].toLowerCase()}</span>
        <Money value={p.amount} currency={p.currency} />
      </div>
      {p.note && <span className="hint note">{p.note}</span>}
      <div className="row">
        <button className="link" aria-label={`Изменить ${label}`} onClick={() => open({ kind: 'payment', p })}>Изменить</button>
        <button className="link" aria-label={`Удалить ${label}`} onClick={() => open({ kind: 'delete', p })}>Удалить</button>
      </div>
    </li>
  );
}

export function ExpectedItem({ x, open, onSaved }: { x: Expected; open: (o: Open) => void; onSaved: () => void }) {
  const zero = /^-?0(\.0+)?$/.test(x.difference);
  const name = `${x.employer_name}, ${showDate(x.due_date)}`;
  return (
    <li>
      <div className="row between">
        <div><strong>{showDay(x.due_date)}</strong><div>{x.employer_name}, {TYPE_LABEL[x.type].toLowerCase()}</div></div>
        <div style={{ textAlign: 'right' }}><Money value={x.amount_net} currency={x.currency} /><div className={`status ${x.status}`}>{STATUS_LABEL[x.status]}</div></div>
      </div>
      {x.is_manual && <span className="hint">Исправлено вручную</span>}
      {x.payments.length > 0 && (
        <>
          <ul className="paid">{x.payments.map((p) => <PaymentLine key={p.id} p={p} open={open} />)}</ul>
          <div className="row between">
            <span>Получено <Money value={x.received} currency={x.currency} /></span>
            <span>{zero ? 'Разницы нет' : <>Разница <Money value={x.difference} currency={x.currency} sign /></>}</span>
          </div>
        </>
      )}
      <div className="row">
        {x.status !== 'received' && (
          <>
            <ConfirmButton expected={x} onSaved={onSaved} />
            <button aria-label={`Другая сумма: ${name}`} onClick={() => open({ kind: 'pay', x })}>Другая сумма</button>
          </>
        )}
        <button className="link" aria-label={`Изменить срок или сумму: ${name}`} onClick={() => open({ kind: 'edit', x })}>Изменить срок или сумму</button>
      </div>
    </li>
  );
}

export function PaymentsScreen({ today }: { today: string }) {
  const [status, setStatus] = useState<Status | ''>('');
  const { data, error, reload } = useLoad(async () => {
    const [expected, payments, employers] = await Promise.all([
      fetchAll<Expected>('/expected-payments' + (status ? `?status=${status}` : '')),
      fetchAll<Payment>('/payments'), fetchAll<Employer>('/employers'),
    ]);
    return { expected, other: payments.filter((p) => !p.expected_payment_id), employers };
  }, [status]);
  const { open, node } = useDialogs(today, () => void reload(), data?.employers);
  const months = Map.groupBy(data?.expected ?? [], (x) => x.due_date.slice(0, 7));

  return (
    <>
      <Title>Выплаты</Title>
      <div className="row between" style={{ alignItems: 'end' }}>
        <Field label="Статус">
          {(p) => (
            <select {...p} value={status} onChange={(e) => setStatus(e.target.value as Status | '')}>
              <option value="">Все</option>{Object.entries(STATUS_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          )}
        </Field>
        {data && data.employers.length > 0 && <button onClick={() => open({ kind: 'new' })}>Записать премию или другое</button>}
      </div>
      {!data ? <Loading error={error} retry={reload} /> : (
        <>
          {error && <Loading error={error} retry={reload} />}
          {months.size === 0 && (
            <p>{status ? 'Выплат с таким статусом нет.' : <>Ожидаемых выплат пока нет. <a href="#/employers">Добавьте условия оплаты</a>.</>}</p>
          )}
          {[...months].map(([month, items]) => (
            <section className="panel" key={month} aria-label={showMonth(month + '-01')}>
              <h2>{showMonth(month + '-01')}</h2>
              <ul className="list">{items.map((x) => <ExpectedItem key={x.id} x={x} open={open} onSaved={() => void reload()} />)}</ul>
            </section>
          ))}
          {!status && data.other.length > 0 && (
            <section className="panel" aria-label="Платежи вне графика">
              <h2>Платежи вне графика</h2>
              <ul className="list">{data.other.map((p) => <PaymentLine key={p.id} p={p} open={open} withEmployer />)}</ul>
            </section>
          )}
        </>
      )}
      {node}
    </>
  );
}
