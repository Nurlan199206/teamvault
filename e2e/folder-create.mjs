// End-to-end test of creating folders and subfolders (empty until the first item is put in).
// Run like e2e.mjs: node e2e/folder-create.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
async function page(name) {
  const p = await (await browser.newContext({ locale: 'ru-RU', viewport: { width: 1400, height: 900 } })).newPage();
  p.setDefaultTimeout(20000);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await p.goto(BASE);
  await p.getByLabel('Логин').fill(name); await p.getByLabel('Пароль').fill('pass');
  await p.getByRole('button', { name: 'Войти' }).click();
  await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  return p;
}
const row = (p, label) => p.locator('.folder-row', { has: p.locator('.side-label', { hasText: new RegExp(`^${label}$`) }) });
async function newFolder(p, parent, name) {
  if (parent) {
    await row(p, parent).locator('.side-item').click({ button: 'right' });
    await p.locator('.ctx-menu button', { hasText: 'Новая подпапка' }).click();
  } else {
    await p.getByRole('button', { name: 'Новая папка' }).click();
  }
  const m = p.locator('.modal');
  await m.getByLabel(/Название/).fill(name);
  await m.getByRole('button', { name: 'Создать' }).click();
  await m.waitFor({ state: 'detached' });
}

try {
  const alice = await page('alice');
  await newFolder(alice, '', 'Infra');
  await row(alice, 'Infra').waitFor();
  assert(await alice.locator('.side-item.active', { hasText: 'Infra' }).count() === 1, 'new folder selected');
  await alice.getByText('Папка пустая').waitFor();
  log('created top-level folder Infra: shown and selected, empty');

  await newFolder(alice, 'Infra', 'DB');
  await row(alice, 'DB').waitFor();
  assert(await alice.locator('.side-item.active', { hasText: 'DB' }).count() === 1, 'subfolder selected, parent expanded');
  log('created subfolder Infra / DB via right-click: parent expanded, subfolder selected');

  // Duplicate name is refused.
  await row(alice, 'Infra').locator('.side-item').click({ button: 'right' });
  await alice.locator('.ctx-menu button', { hasText: 'Новая подпапка' }).click();
  await alice.locator('.modal').getByLabel(/Название/).fill('DB');
  await alice.locator('.modal').getByText('Такая папка уже есть').waitFor();
  assert(await alice.locator('.modal').getByRole('button', { name: 'Создать' }).isDisabled(), 'duplicate disabled');
  await alice.locator('.modal').getByRole('button', { name: 'Отмена' }).click();
  log('duplicate subfolder name refused');

  // Survives a reload; the new-item form defaults to the selected empty folder.
  await alice.reload();
  await alice.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  const expand = row(alice, 'Infra').getByRole('button', { name: 'Развернуть' });
  if (await expand.count()) await expand.click();
  await row(alice, 'DB').locator('.side-item').click();
  await alice.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = alice.locator('.modal');
  assert(await m.getByLabel('Папка').inputValue() === 'Infra / DB', 'editor defaults to the folder');
  await m.getByLabel('Название').fill('pg-main'); await m.locator('input.mono').fill('x');
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
  await alice.locator('.items li', { hasText: 'pg-main' }).waitFor();
  const stored = await alice.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('tv.emptyFolders')).map(([, v]) => v).join());
  assert(stored === '[]', 'no longer kept as empty: ' + stored);
  log('after reload the empty folder is still there; first item turns it into a real folder');

  // Deleting an empty folder.
  await newFolder(alice, '', 'Temp');
  await row(alice, 'Temp').locator('.side-item').click({ button: 'right' });
  await alice.locator('.ctx-menu button', { hasText: 'Удалить папку' }).click();
  await alice.locator('.modal').getByText('пустая').waitFor();
  await alice.locator('.modal').getByRole('button', { name: 'Удалить папку' }).click();
  await row(alice, 'Temp').waitFor({ state: 'detached' });
  log('empty folder deleted');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
