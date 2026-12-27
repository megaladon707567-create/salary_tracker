import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const DIR = '.data/e2e-mail';
async function codeFor(email: string, subject: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const mails = readdirSync(DIR).filter((f) => f.endsWith('.txt')).sort().reverse().map((f) => readFileSync(`${DIR}/${f}`, 'utf8'));
    const code = mails.find((m) => m.includes(`To: ${email}\n`) && m.includes(subject))?.match(/(?:входа|аккаунта): (\d{6})/)?.[1];
    if (code) return code;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('письмо не пришло');
}

async function login(page: Page): Promise<string> {
  const email = `${randomUUID()}@example.com`;
  const ip = `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
  await page.setExtraHTTPHeaders({ 'X-Forwarded-For': ip });
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Получить код' }).click();
  await page.getByLabel('Код из письма').fill(await codeFor(email, 'входа'));
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.getByRole('heading', { name: 'Обзор' })).toBeVisible();
  return email;
}

async function addEmployer(page: Page) {
  await page.getByRole('button', { name: 'Добавить' }).click();
  await page.getByLabel('Работодатель').fill('Ромашка');
  await page.getByLabel('До удержаний').check();
  await page.getByLabel('Сумма за месяц').fill('10 000 000');
  await page.getByLabel('Удержания, %').fill('12');
  await page.getByLabel('День', { exact: true }).fill('10');
  await page.getByLabel('Доля, %').fill('40');
  await page.getByRole('button', { name: 'Добавить день выплаты' }).click();
  const second = page.getByRole('group', { name: 'Выплата 2' });
  await second.getByLabel('День', { exact: true }).fill('25');
  await second.getByLabel('Доля, %').fill('60');
  await expect(page.getByLabel('Предпросмотр')).toContainText(/3\s520\s000/);
  await expect(page.getByLabel('Валюта')).toHaveValue('UZS');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByLabel('Ближайшая выплата')).toBeVisible();
}

const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

test('первый запуск и подтверждение одним нажатием', async ({ page }) => {
  await login(page);
  await addEmployer(page);
  await expect(page.getByLabel('Получено', { exact: true })).toContainText('платежей ещё нет');
  await page.getByRole('button', { name: /Получено полностью/ }).click();
  await expect(page.getByLabel('Получено', { exact: true })).toContainText(/\d\s\d{3}\s000 UZS/);
  await noOverflow(page);
});

test('частичная оплата показывает платежи и остаток', async ({ page }) => {
  await login(page);
  await addEmployer(page);
  await page.getByRole('link', { name: 'Выплаты' }).click();
  const item = page.getByRole('listitem').filter({ hasText: 'Ромашка' }).first();
  await item.getByRole('button', { name: /Другая сумма/ }).click();
  await page.getByLabel(/^Сумма/).fill('1000000');
  await page.getByLabel('Заметка').fill('первая часть');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(item).toContainText('первая часть');
  await expect(item).toContainText(/Разница\s*−\d/);
  await item.getByRole('button', { name: /Получен остаток/ }).click();
  await expect(item).toContainText('Получена');
  await expect(item).toContainText('Разницы нет');
  await noOverflow(page);
});

test('повышение оклада: рост в процентах, CSV', async ({ page }) => {
  await login(page);
  await addEmployer(page);
  await page.getByRole('link', { name: 'Работодатели' }).click();
  await page.getByRole('link', { name: 'Ромашка' }).click();
  await page.getByRole('button', { name: 'Изменился оклад или график' }).click();
  await page.getByLabel('Сумма за месяц').fill('11500000');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('dialog')).toContainText('Условия на эту дату уже есть');
  const future = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel('Действуют с').fill(future);
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByLabel('История оклада')).toContainText('+15,0%');
  await noOverflow(page);
  await page.getByRole('link', { name: 'Настройки' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Скачать CSV' }).click();
  expect(readFileSync((await (await download).path())!, 'utf8')).toContain('Ромашка');
});

test('потеря сети: данные остаются, повтор с тем же ключом', async ({ page }) => {
  await login(page);
  await addEmployer(page);
  await page.getByRole('link', { name: 'Выплаты' }).click();
  await page.getByRole('button', { name: 'Записать премию или другое' }).click();
  await page.getByLabel(/^Сумма/).fill('777');
  const keys: string[] = [];
  let first = true;
  await page.route('**/api/v1/payments', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    keys.push(r.request().headers()['idempotency-key']!);
    if (!first) return r.continue();
    first = false;
    await r.fetch(); // сервер записал платёж, но ответ потерялся
    return r.abort();
  });
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Нет связи' })).toBeVisible();
  await expect(page.getByLabel(/^Сумма/)).toHaveValue('777');
  await page.getByRole('button', { name: 'Отправить ещё раз' }).click();
  await expect(page.getByLabel('Платежи вне графика').getByText(/777/)).toHaveCount(1);
  expect(keys[0]).toBe(keys[1]);
});

test('темы и скрытие сумм сохраняются после перезагрузки', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Тёмная тема' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await login(page);
  await addEmployer(page);
  await page.getByRole('button', { name: 'Скрыть суммы' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByLabel('Ближайшая выплата')).toContainText('•••••');
  for (const link of ['Выплаты', 'Работодатели']) {
    await page.getByRole('link', { name: link }).click();
    await expect(page.getByText('Ромашка').first()).toBeVisible();
    expect(await page.locator('main').innerText()).not.toMatch(/\d\s\d{3}\s000/);
  }
  await page.getByRole('button', { name: 'Светлая тема' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('удаление аккаунта по коду', async ({ page }) => {
  const email = await login(page);
  await page.getByRole('link', { name: 'Настройки' }).click();
  await noOverflow(page);
  await page.getByRole('button', { name: 'Удалить аккаунт' }).click();
  await page.getByRole('button', { name: /Прислать код/ }).click();
  await page.getByLabel('Код из письма').fill(await codeFor(email, 'удаления'));
  await page.getByRole('button', { name: 'Удалить навсегда' }).click();
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible();
});

test('контраст текста в обеих темах не ниже 4,5', async ({ page }) => {
  await login(page);
  await addEmployer(page);
  for (const theme of ['light', 'dark']) {
    for (const hash of ['#/', '#/payments', '#/employers', '#/settings', '#/employers/new']) {
      await page.goto('/' + hash);
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await expect(page.getByText('Загрузка…')).toHaveCount(0);
      const bad = await page.evaluate(() => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
        const lum = (c: number[]) => {
          const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const out: string[] = [];
        for (const el of document.querySelectorAll('body *')) {
          const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
          if (!own || !(el as HTMLElement).checkVisibility() || el.closest(':disabled')) continue;
          let bgEl: Element | null = el;
          while (bgEl && rgb(getComputedStyle(bgEl).backgroundColor)[3] === 0) bgEl = bgEl.parentElement;
          const a = lum(rgb(getComputedStyle(el).color));
          const b = lum(rgb(getComputedStyle(bgEl ?? document.body).backgroundColor));
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          if (ratio < 4.5) out.push(`${el.tagName} ${el.textContent!.slice(0, 30)} ${ratio.toFixed(2)}`);
        }
        return out;
      });
      expect([theme, hash, bad]).toEqual([theme, hash, []]);
    }
  }
});
