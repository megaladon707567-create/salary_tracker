import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { todayIn } from '../shared/calc.ts';
import { api, DEMO, HiddenSums, Loading, RequestError, setUnauthorizedHandler, usePersisted, type Me } from './lib.tsx';
import { PaymentsScreen } from './payments.tsx';
import { EmployerScreen, EmployersScreen, LoginScreen, OnboardingScreen, OverviewScreen, SettingsScreen } from './screens.tsx';
import './styles.css';

const route = () => location.hash.replace(/^#/, '') || '/';
const NAV: [string, string][] = [['/', 'Обзор'], ['/payments', 'Выплаты'], ['/employers', 'Работодатели'], ['/settings', 'Настройки']];

function ThemeButton() {
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? 'light');
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button onClick={() => {
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('theme', next); } catch { /* хранилище недоступно */ }
      setTheme(next);
    }}>{next === 'dark' ? 'Тёмная тема' : 'Светлая тема'}</button>
  );
}

function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState(route);
  const [hidden, setHidden] = usePersisted('hide-sums', '0');

  const load = useCallback(async () => {
    setError(null);
    try {
      setMe(await api<Me>('GET', '/me'));
    } catch (e) {
      if ((e as RequestError).code === 'unauthorized') setMe(null);
      else setError('Нет связи с сервером.');
    }
  }, []);
  useEffect(() => {
    setUnauthorizedHandler(() => setMe(null));
    const onHash = () => setPath(route());
    addEventListener('hashchange', onHash);
    void load();
    return () => removeEventListener('hashchange', onHash);
  }, [load]);

  const leave = () => { location.hash = '#/'; setMe(null); };
  const today = me ? todayIn(me.timezone) : '';
  const employer = /^\/employers\/([0-9a-f-]{36})$/.exec(path);

  return (
    <HiddenSums value={hidden === '1'}>
      <div className={hidden === '1' ? 'hide-sums' : ''}>
        <header className="top">
          <div className="bar">
            <span className="brand">Salary Tracker</span>
            {me && <nav aria-label="Разделы">{NAV.map(([to, label]) => (
              <a key={to} href={'#' + to} aria-current={path === to ? 'page' : to !== '/' && path.startsWith(to + '/') ? 'true' : undefined}>{label}</a>
            ))}</nav>}
            <div className="tools">
              {me && <button onClick={() => setHidden(hidden === '1' ? '0' : '1')}>{hidden === '1' ? 'Показать суммы' : 'Скрыть суммы'}</button>}
              <ThemeButton />
            </div>
          </div>
        </header>
        {DEMO && <p className="demo">Демо-версия. Данные вымышленные, ваши изменения хранятся только в этом браузере, письма не отправляются.</p>}
        <main className={me ? '' : 'narrow'}>
          {me === undefined ? <Loading error={error} retry={() => void load()} />
            : me === null ? <LoginScreen onLogin={load} />
              : path === '/payments' ? <PaymentsScreen today={today} />
                : path === '/employers/new' ? <OnboardingScreen today={today} />
                  : employer ? <EmployerScreen key={employer[1]} id={employer[1]!} today={today} />
                    : path === '/employers' ? <EmployersScreen />
                      : path === '/settings' ? <SettingsScreen me={me} onChange={setMe} onLogout={leave} />
                        : <OverviewScreen />}
        </main>
      </div>
    </HiddenSums>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
