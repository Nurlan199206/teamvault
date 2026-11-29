// End-to-end test of the theme switch: light / dark / follow the system; the choice is remembered.
// Run like e2e.mjs: node e2e/theme.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const SHOTS = process.env.SHOTS;
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
const bg = (p) => p.evaluate(() => getComputedStyle(document.body.parentElement).getPropertyValue('--bg').trim());
const LIGHT = '#e3e6eb';
const DARK = '#14171d';

try {
  // The operating system prefers dark.
  const ctx = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1200, height: 640 }, colorScheme: 'dark' });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE);
  assert(await bg(p) === DARK, 'auto follows the system (dark)');
  assert(await p.getByRole('radio', { name: 'Как в системе' }).getAttribute('aria-checked') === 'true', 'auto selected by default');
  log('default: follows the system');

  await p.getByRole('radio', { name: 'Светлая тема' }).click();
  assert(await bg(p) === LIGHT, 'light forced while the system is dark');
  await p.getByLabel('Логин').fill('alice'); await p.getByLabel('Пароль').fill('pass');
  // The eye button shows and hides the typed password, and keeps the cursor in the field.
  const pw = p.getByLabel('Пароль');
  assert(await pw.getAttribute('type') === 'password', 'hidden by default');
  await pw.focus();
  await p.locator('.pw-eye').click();
  assert(await pw.getAttribute('type') === 'text', 'shown after the eye click');
  assert(await pw.evaluate((el) => el === document.activeElement), 'focus stays in the field');
  if (SHOTS) await p.locator('.auth-card').screenshot({ path: `${SHOTS}/eye-shown.png` });
  await p.getByRole('button', { name: 'Скрыть' }).click();
  assert(await pw.getAttribute('type') === 'password', 'hidden again');
  log('password eye on the login screen: show / hide');
  await p.getByRole('button', { name: 'Войти' }).click();
  await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  assert(await bg(p) === LIGHT, 'light kept after login');
  assert(await p.locator('.topbar').getByRole('radio', { name: 'Светлая тема' }).getAttribute('aria-checked') === 'true', 'header shows light');
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/theme-light.png` });
  await p.reload();
  await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  assert(await bg(p) === LIGHT, 'light kept after reload');
  log('light chosen on the login screen: kept after login and reload, although the system is dark');

  await p.locator('.topbar').getByRole('radio', { name: 'Тёмная тема' }).click();
  assert(await bg(p) === DARK, 'dark');
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/theme-dark.png` });
  await p.locator('.topbar').getByRole('radio', { name: 'Как в системе' }).click();
  assert(await bg(p) === DARK, 'auto = system dark');
  await ctx.close();
  log('dark and back to "as in the system"');

  const ctx2 = await browser.newContext({ locale: 'ru-RU', colorScheme: 'light' });
  const p2 = await ctx2.newPage();
  await p2.goto(BASE);
  assert(await bg(p2) === LIGHT, 'auto follows the system (light)');
  log('auto with a light system: light');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
