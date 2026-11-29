// End-to-end test of the interface language: Russian / English / Chinese.
// The first visit follows the browser language; the switch changes the page at once and is remembered.
// Run like e2e.mjs: node e2e/i18n.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
const htmlLang = (p) => p.evaluate(() => document.documentElement.lang);

async function open(locale) {
  const ctx = await browser.newContext({ locale, viewport: { width: 1400, height: 900 } });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(BASE);
  return p;
}

try {
  // The browser language picks the first language.
  const en = await open('en-US');
  await en.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert(await htmlLang(en) === 'en', 'html lang = en');
  assert(await en.getByRole('radio', { name: 'English' }).getAttribute('aria-checked') === 'true', 'EN selected');
  const zh = await open('zh-CN');
  await zh.getByRole('heading', { name: '登录' }).waitFor();
  const ru = await open('ru-RU');
  await ru.getByRole('heading', { name: 'Вход' }).waitFor();
  const other = await open('de-DE');
  await other.getByRole('heading', { name: 'Sign in' }).waitFor();
  log('first visit follows the browser language (en, zh, ru; others fall back to English)');

  // Server errors are translated too.
  await en.getByLabel('Username').fill('alice');
  await en.getByLabel('Password').fill('wrong');
  await en.getByRole('button', { name: 'Sign in' }).click();
  await en.locator('.error', { hasText: 'Wrong username or password' }).waitFor();
  log('error message in English');

  // Switching on the login screen changes the text at once, without a reload.
  await en.getByRole('radio', { name: '中文' }).click();
  await en.getByRole('heading', { name: '登录' }).waitFor();
  assert(await htmlLang(en) === 'zh', 'html lang = zh');
  await en.getByRole('radio', { name: 'Русский' }).click();
  await en.getByRole('heading', { name: 'Вход' }).waitFor();
  log('switch on the login screen: zh, then ru');

  // The choice is remembered and wins over the browser language.
  await en.reload();
  await en.getByRole('heading', { name: 'Вход' }).waitFor();
  log('choice survives a reload');

  // Inside the vault: switch while signed in, without a reload or a new sign-in.
  await en.getByRole('radio', { name: 'English' }).click();
  await en.getByLabel('Username').fill('alice');
  await en.getByLabel('Password').fill('pass');
  await en.getByRole('button', { name: 'Sign in' }).click();
  await en.getByRole('button', { name: 'New item', exact: true }).click();
  await en.locator('.modal').getByLabel('Name', { exact: true }).fill('i18n test');
  await en.locator('.modal').getByRole('button', { name: 'Save' }).click();
  await en.locator('.detail h2', { hasText: 'i18n test' }).waitFor();
  await en.getByText('Your permission').waitFor();
  await en.getByRole('radio', { name: '中文' }).click();
  await en.getByRole('button', { name: '新建条目', exact: true }).waitFor();
  // A click on the switch is a click outside the item panel, so the panel closes (as on any click there).
  await en.locator('.items li', { hasText: 'i18n test' }).click();
  await en.getByText('您的权限').waitFor();
  await en.getByRole('button', { name: '管理' }).click();
  await en.getByRole('button', { name: '创建用户' }).waitFor();
  log('switch inside the vault without signing in again; item and admin screen in Chinese');

  await en.getByRole('radio', { name: 'Русский' }).click();
  await en.getByRole('button', { name: 'Создать пользователя' }).waitFor();
  log('back to Russian');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('\nOK: i18n');
} catch (e) {
  console.error('\nFAIL:', e.message);
  if (errors.length) console.error('page errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
