import { useEffect, useState } from 'react';
import {
  api, DEMO, Dialog, Field, fetchAll, FormError, Loading, Money, showDate, Title, useLoad, useSubmit,
  type Employer, type Me, type Overview, type TermsRow,
} from './lib.tsx';
import { ConfirmButton, ExpectedItem, useDialogs } from './payments.tsx';
import { TermsForm } from './terms-form.tsx';

function CodeField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <Field label="Код из письма" error={error} hint="6 цифр, действует 10 минут">
      {(p) => <input {...p} autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))} />}
    </Field>
  );
}

function Resend({ send }: { send: () => Promise<void> }) {
  const [left, setLeft] = useState(60);
  const { submit, busy, error } = useSubmit(async () => { await send(); setLeft(60); });
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  return (
    <>
      {left > 0 ? <p className="hint">Новый код можно запросить через {left} с</p>
        : <div><button type="button" disabled={busy} onClick={() => void submit()}>Отправить код ещё раз</button></div>}
      <FormError error={error} />
    </>
  );
}

export function LoginScreen({ onLogin }: { onLogin: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const send = () => api('POST', '/auth/code', { email });
  const ask = useSubmit(async () => { await send(); setCode(''); setSent(true); });
  const verify = useSubmit(async () => {
    await api('POST', '/auth/verify', { email, code, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    await onLogin();
  });
  if (!sent) {
    return (
      <>
        <Title>Вход</Title>
        <p>Salary Tracker показывает, сколько вам должны были заплатить и сколько пришло.</p>
        <form noValidate onSubmit={(e) => { e.preventDefault(); void ask.submit(); }}>
          <Field label="Email" error={ask.fields.email} hint="Пришлём код для входа. Пароль не нужен.">
            {(p) => <input {...p} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
          {!ask.fields.email && <FormError error={ask.error} />}
          <div><button className="primary" disabled={ask.busy}>{ask.retry ? 'Отправить ещё раз' : 'Получить код'}</button></div>
        </form>
      </>
    );
  }
  return (
    <>
      <Title>Введите код</Title>
      <p>Письмо отправлено на {email}.</p>
      <form noValidate onSubmit={(e) => { e.preventDefault(); void verify.submit(); }}>
        <CodeField value={code} onChange={setCode} error={verify.fields.code} />
        {!verify.fields.code && <FormError error={verify.error} />}
        <div className="row">
          <button className="primary" disabled={verify.busy}>Войти</button>
          <button type="button" className="link" onClick={() => setSent(false)}>Изменить email</button>
        </div>
      </form>
      <Resend send={send} />
    </>
  );
}

export function OnboardingScreen({ today }: { today: string }) {
  return (
    <>
      <Title>Добавить работодателя</Title>
      <section className="panel" aria-label="Условия работы">
        <TermsForm initial={null} today={today} withName submitLabel="Сохранить" onSubmit={async (terms, name) => {
          await api('POST', '/employers', { name, terms });
          location.hash = '#/';
        }} />
      </section>
    </>
  );
}

export function OverviewScreen() {
  const { data, error, reload } = useLoad(() => api<Overview>('GET', '/overview'), []);
  const { open, node } = useDialogs(data?.today ?? '', () => void reload());
  if (!data) return <><Title>Обзор</Title><Loading error={error} retry={reload} /></>;
  const { next } = data;
  return (
    <>
      <Title>Обзор</Title>
      {error && <Loading error={error} retry={reload} />}
      {!data.has_employers ? (
        <section className="panel" aria-label="Начало работы">
          <p>Добавьте работодателя и дни выплат — здесь появится ближайшая выплата.</p>
          <div><button className="primary" onClick={() => { location.hash = '#/employers/new'; }}>Добавить</button></div>
        </section>
      ) : next ? (
        <section className="panel next" aria-label="Ближайшая выплата">
          <div>
            <h2>Ближайшая выплата</h2>
            <p className="big"><Money value={next.difference.replace('-', '')} currency={next.currency} /></p>
            <p>{showDate(next.due_date)}, {next.employer_name}</p>
            {next.payments.length > 0 && <p className="hint">Остаток. Уже получено <Money value={next.received} currency={next.currency} /></p>}
          </div>
          <div className="row">
            <ConfirmButton key={next.id} expected={next} onSaved={() => void reload()} />
            <button className="ghost" onClick={() => open({ kind: 'pay', x: next })}>Другая сумма</button>
          </div>
        </section>
      ) : <p>Ближайших выплат нет. <a href="#/employers">Проверьте условия оплаты</a>.</p>}

      {data.overdue.length > 0 && (
        <section className="panel" aria-label="Просрочки">
          <h2>Не получено в срок</h2>
          <ul className="list">{data.overdue.map((x) => <ExpectedItem key={x.id} x={x} open={open} onSaved={() => void reload()} />)}</ul>
        </section>
      )}

      {data.has_employers && (
        <section className="panel" aria-label="Получено">
          <h2>Получено</h2>
          {data.totals.length === 0 ? <p className="hint">В этом году платежей ещё нет.</p> : (
            <div className="scroll">
              <table>
                <thead><tr><th scope="col">Валюта</th><th scope="col">Этот месяц</th><th scope="col">Этот год</th></tr></thead>
                <tbody>{data.totals.map((t) => (
                  <tr key={t.currency}><th scope="row">{t.currency}</th><td><Money value={t.month} currency={t.currency} /></td><td><Money value={t.year} currency={t.currency} /></td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {node}
    </>
  );
}

export function EmployersScreen() {
  const { data, error, reload } = useLoad(() => fetchAll<Employer>('/employers'), []);
  return (
    <>
      <div className="row between"><Title>Работодатели</Title><button className="primary" onClick={() => { location.hash = '#/employers/new'; }}>Добавить</button></div>
      {!data ? <Loading error={error} retry={reload} /> : data.length === 0 ? <p>Пока никого нет.</p> : (
        <section className="panel" aria-label="Список"><ul className="list">{data.map((e) => (
          <li key={e.id}><div className="row between"><a href={`#/employers/${e.id}`}>{e.name}</a>{e.archived && <span className="hint">В архиве</span>}</div></li>
        ))}</ul></section>
      )}
    </>
  );
}

const amountType = (t: TermsRow) => (t.amount_type === 'gross' ? `до удержаний, −${Number(t.deduction_pct)}%` : 'на руки');
const growth = (v: string) => `${v.startsWith('-') ? '−' : '+'}${v.replace('-', '').replace('.', ',')}%`;

export function EmployerScreen({ id, today }: { id: string; today: string }) {
  const { data, error, reload } = useLoad(async () => {
    const [employers, terms] = await Promise.all([fetchAll<Employer>('/employers'), fetchAll<TermsRow>(`/employers/${id}/terms`)]);
    return { employer: employers.find((e) => e.id === id)!, terms };
  }, [id]);
  const [open, setOpen] = useState<{ kind: 'new' } | { kind: 'edit' | 'delete'; t: TermsRow } | { kind: 'rename' } | { kind: 'archive' } | null>(null);
  const [name, setName] = useState('');
  const done = () => { setOpen(null); void reload(); };
  const patch = useSubmit(async () => {
    await api('PATCH', `/employers/${id}`, open?.kind === 'rename' ? { name } : { archived: !data!.employer.archived });
    done();
  });
  const remove = useSubmit(async () => {
    if (open?.kind === 'delete') await api('DELETE', `/terms/${open.t.id}`);
    done();
  });
  if (!data) return <><Title>Работодатель</Title><Loading error={error} retry={reload} /></>;
  const { employer, terms } = data;
  const current = terms.find((t) => t.effective_from <= today) ?? terms.at(-1);
  return (
    <>
      <div className="stack" style={{ gap: 8 }}>
        <a href="#/employers">Все работодатели</a>
        <Title>{employer.name}</Title>
        {employer.archived && <p className="hint">В архиве: новые выплаты не создаются, история сохранена.</p>}
        <div className="row">
          <button onClick={() => { setName(employer.name); setOpen({ kind: 'rename' }); }}>Переименовать</button>
          <button onClick={() => setOpen({ kind: 'archive' })}>{employer.archived ? 'Вернуть из архива' : 'В архив'}</button>
        </div>
      </div>
      <section className="panel" aria-label="Текущие условия">
        <h2>Текущие условия</h2>
        {current ? (
          <>
            <div><p className="big"><Money value={current.amount} currency={current.currency} /></p><p>{amountType(current)}, с {showDate(current.effective_from)}</p></div>
            <ul>{current.schedule.map((s) => <li key={s.slot}>{s.day_of_month}-го числа: {Number(s.share_pct).toLocaleString('ru-RU')}%, {s.type === 'salary' ? 'оклад' : 'аванс'}</li>)}</ul>
          </>
        ) : <p>Условий пока нет, поэтому график не строится.</p>}
        <div><button className="primary" onClick={() => setOpen({ kind: 'new' })}>{current ? 'Изменился оклад или график' : 'Добавить условия'}</button></div>
      </section>
      {terms.length > 0 && (
        <section className="panel" aria-label="История оклада">
          <h2>История оклада</h2>
          <ul className="list">{terms.map((t, i) => (
            <li key={t.id}>
              <div className="row between">
                <div><strong>с {showDate(t.effective_from)}</strong><div><Money value={t.amount} currency={t.currency} />, {amountType(t)}</div></div>
                <span>{t.growth_pct !== null ? growth(t.growth_pct) : i === terms.length - 1 ? 'Первые условия' : 'Не сравнить: другая валюта или тип суммы'}</span>
              </div>
              <div className="row">
                <button className="link" aria-label={`Исправить условия с ${showDate(t.effective_from)}`} onClick={() => setOpen({ kind: 'edit', t })}>Исправить</button>
                <button className="link" aria-label={`Удалить условия с ${showDate(t.effective_from)}`} onClick={() => setOpen({ kind: 'delete', t })}>Удалить</button>
              </div>
            </li>
          ))}</ul>
        </section>
      )}
      {open?.kind === 'new' && (
        <Dialog title="Новые условия" onClose={() => setOpen(null)}>
          <p className="hint">Выплаты до даты начала не изменятся, будущие пересчитаются.</p>
          <TermsForm initial={current ? { ...current, effective_from: today } : null} today={today} submitLabel="Сохранить"
            onSubmit={async (body) => { await api('POST', `/employers/${id}/terms`, body); done(); }} />
        </Dialog>
      )}
      {open?.kind === 'edit' && (
        <Dialog title="Исправить условия" onClose={() => setOpen(null)}>
          <TermsForm initial={open.t} today={today} submitLabel="Сохранить"
            onSubmit={async (body) => { await api('PATCH', `/terms/${open.t.id}`, body); done(); }} />
        </Dialog>
      )}
      {open?.kind === 'delete' && (
        <Dialog title="Удалить условия?" onClose={() => setOpen(null)}>
          <p>Условия с {showDate(open.t.effective_from)} исчезнут из истории, график пересчитается. Оплаченные и исправленные вручную выплаты останутся.</p>
          <FormError error={remove.error} />
          <div><button className="danger" disabled={remove.busy} onClick={() => void remove.submit()}>Удалить условия</button></div>
        </Dialog>
      )}
      {open?.kind === 'rename' && (
        <Dialog title="Переименовать" onClose={() => setOpen(null)}>
          <form noValidate onSubmit={(e) => { e.preventDefault(); void patch.submit(); }}>
            <Field label="Название" error={patch.fields.name}>{(p) => <input {...p} autoFocus maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            {!patch.fields.name && <FormError error={patch.error} />}
            <div><button className="primary" disabled={patch.busy}>Сохранить</button></div>
          </form>
        </Dialog>
      )}
      {open?.kind === 'archive' && (
        <Dialog title={employer.archived ? 'Вернуть из архива?' : 'Перенести в архив?'} onClose={() => setOpen(null)}>
          <p>{employer.archived ? 'График снова начнёт строиться с сегодняшнего дня.' : 'Будущие выплаты без платежей удалятся. История и прошлые выплаты останутся.'}</p>
          <FormError error={patch.error} />
          <div><button className="primary" disabled={patch.busy} onClick={() => void patch.submit()}>{employer.archived ? 'Вернуть' : 'В архив'}</button></div>
        </Dialog>
      )}
    </>
  );
}

const ZONES = Intl.supportedValuesOf('timeZone');

export function SettingsScreen({ me, onChange, onLogout }: { me: Me; onChange: (me: Me) => void; onLogout: () => void }) {
  const [zone, setZone] = useState(me.timezone);
  const [remind, setRemind] = useState(me.reminders_enabled);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = useSubmit(async () => {
    onChange(await api<Me>('PATCH', '/me', { timezone: zone, reminders_enabled: remind }));
    setSaved(true);
  });
  const logout = useSubmit(async () => { await api('POST', '/auth/logout'); onLogout(); });
  return (
    <>
      <Title>Настройки</Title>
      <section className="panel" aria-label="Напоминания и время">
        <form onSubmit={(e) => { e.preventDefault(); setSaved(false); void save.submit(); }}>
          <Field label="Часовой пояс" error={save.fields.timezone} hint="По нему определяется, прошёл ли срок выплаты.">
            {(p) => <select {...p} value={zone} onChange={(e) => { setZone(e.target.value); setSaved(false); }}>{[...new Set([me.timezone, ...ZONES])].map((z) => <option key={z}>{z}</option>)}</select>}
          </Field>
          <label className="check"><input type="checkbox" checked={remind} onChange={(e) => { setRemind(e.target.checked); setSaved(false); }} />Напоминать по email, если выплата не пришла</label>
          <FormError error={save.error} />
          <div className="row"><button className="primary" disabled={save.busy}>Сохранить</button><span role="status">{saved ? 'Сохранено' : ''}</span></div>
        </form>
      </section>
      {!DEMO && <section className="panel" aria-label="Экспорт">
        <h2>Экспорт</h2>
        <p>Все условия и выплаты в одном файле CSV.</p>
        <div><a href="/api/v1/export.csv" download="salary-tracker.csv">Скачать CSV</a></div>
      </section>}
      {!DEMO && <section className="panel" aria-label="Аккаунт">
        <h2>Аккаунт</h2>
        <p>{me.email}</p>
        <FormError error={logout.error} />
        <div className="row"><button disabled={logout.busy} onClick={() => void logout.submit()}>Выйти</button><button className="danger" onClick={() => setDeleting(true)}>Удалить аккаунт</button></div>
      </section>}
      {deleting && <DeleteDialog email={me.email} onClose={() => setDeleting(false)} onDeleted={onLogout} />}
    </>
  );
}

function DeleteDialog({ email, onClose, onDeleted }: { email: string; onClose: () => void; onDeleted: () => void }) {
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const send = () => api('POST', '/auth/code', { email, purpose: 'delete' });
  const ask = useSubmit(async () => { await send(); setSent(true); });
  const remove = useSubmit(async () => { await api('DELETE', '/me', { code }); onDeleted(); });
  return (
    <Dialog title="Удалить аккаунт?" onClose={onClose}>
      <p>Все работодатели, условия и платежи удалятся сразу. Из резервных копий — в течение 30 дней. Отменить удаление нельзя.</p>
      {!sent ? (
        <><FormError error={ask.error} /><div><button className="danger" disabled={ask.busy} onClick={() => void ask.submit()}>Прислать код на {email}</button></div></>
      ) : (
        <>
          <form noValidate onSubmit={(e) => { e.preventDefault(); void remove.submit(); }}>
            <CodeField value={code} onChange={setCode} error={remove.fields.code} />
            {!remove.fields.code && <FormError error={remove.error} />}
            <div><button className="danger" disabled={remove.busy}>Удалить навсегда</button></div>
          </form>
          <Resend send={send} />
        </>
      )}
    </Dialog>
  );
}
