// End-to-end test of renaming folders. Run like e2e.mjs: node e2e/folder-rename.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const SYNC = 20_000;
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
async function page(name) {
  const p = await (await browser.newContext({ locale: 'ru-RU', viewport: { width: 1400, height: 900 } })).newPage();
  p.setDefaultTimeout(SYNC);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await p.goto(BASE);
  await p.getByLabel('Логин').fill(name); await p.getByLabel('Пароль').fill('pass');
  await p.getByRole('button', { name: 'Войти' }).click();
  await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  return p;
}
async function create(p, name, folder) {
  await p.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = p.locator('.modal');
  await m.getByLabel('Название').fill(name); await m.locator('input.mono').fill('pw');
  await m.getByLabel('Папка').fill(folder);
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
const row = (p, label) => p.locator('.folder-row', { has: p.locator('.side-label', { hasText: new RegExp(`^${label}$`) }) });
const expandAll = async (p) => {
  for (let t = p.locator('.folder-tree button[aria-label="Развернуть"]'); await t.count();) await t.first().click();
};
const folderOf = async (p, name) => {
  await p.locator('.side-item', { hasText: 'Все записи' }).click();
  return p.locator('.items li', { has: p.locator('.item-name', { hasText: new RegExp(`^${name}$`) }) }).locator('.folder-tag').innerText();
};
async function rename(p, label, name, { viaF2 } = {}) {
  await expandAll(p);
  if (viaF2) { await row(p, label).locator('.side-item').focus(); await p.keyboard.press('F2'); } else {
    await row(p, label).locator('.side-item').click({ button: 'right' });
    await p.locator('.ctx-menu button', { hasText: 'Переименовать' }).click();
  }
  const m = p.locator('.modal');
  await m.getByLabel('Новое название').fill(name);
  return m;
}

try {
  const alice = await page('alice');
  const bob = await page('bob');
  await create(alice, 'pg', 'Infra / DB');
  await create(alice, 'pg-rep', 'Infra / DB / Replicas');
  await create(alice, 'web', 'Infra');
  await create(alice, 'mysql', 'Infra / MySQL');
  await row(alice, 'Infra').locator('.side-item').click({ button: 'right' });
  await alice.locator('.ctx-menu button', { hasText: 'Поделиться папкой' }).click();
  let m = alice.locator('.modal');
  await m.getByPlaceholder('Добавить пользователя или группу…').fill('Bob Builder');
  await m.locator('.suggest button', { hasText: 'Bob Builder' }).first().click();
  await m.getByRole('button', { name: /Выдать доступ к/ }).click();
  await m.getByText(/Изменено записей/).waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  await bob.locator('.items li', { hasText: 'pg-rep' }).waitFor();
  log('alice: Infra / DB / Replicas, Infra / MySQL; Infra shared with bob');

  // Invalid names are refused.
  m = await rename(alice, 'DB', 'a / b');
  await m.getByText('не может содержать «/»').waitFor();
  assert(await m.getByRole('button', { name: 'Переименовать' }).isDisabled(), '"/" refused');
  await m.getByLabel('Новое название').fill('DB');
  assert(await m.getByRole('button', { name: 'Переименовать' }).isDisabled(), 'same name: nothing to do');
  await m.getByRole('button', { name: 'Отмена' }).click();
  log('names with "/" or the same name are refused');

  // Rename via the menu: subfolders follow, the tree stays expanded, bob sees it by live sync.
  m = await rename(alice, 'DB', 'Databases');
  await m.getByRole('button', { name: 'Переименовать' }).click();
  await m.getByText('Изменено записей: 2').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  await row(alice, 'Replicas').waitFor(); // expanded state carried over to the new path
  assert(await folderOf(alice, 'pg') === 'Infra / Databases', 'renamed');
  assert(await folderOf(alice, 'pg-rep') === 'Infra / Databases / Replicas', 'subfolder follows');
  assert(await folderOf(alice, 'web') === 'Infra', 'parent untouched');
  await bob.locator('.items li .folder-tag', { hasText: 'Infra / Databases / Replicas' }).waitFor();
  log('renamed Infra / DB -> Infra / Databases: subfolder follows, tree stays open, bob sees it');

  // F2 and merging into an existing sibling.
  m = await rename(alice, 'MySQL', 'Databases', { viaF2: true });
  await m.getByText('уже есть — содержимое объединится').waitFor();
  await m.getByRole('button', { name: 'Переименовать' }).click();
  await m.getByText('Изменено записей: 1').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  assert(await folderOf(alice, 'mysql') === 'Infra / Databases', 'merged');
  await expandAll(alice);
  assert(await row(alice, 'MySQL').count() === 0, 'old folder gone');
  log('F2 opens rename; renaming onto an existing name merges the folders');

  // The selected folder stays selected under its new name; a top-level folder can be renamed too.
  await row(alice, 'Infra').locator('.side-item').click();
  m = await rename(alice, 'Infra', 'Infrastructure');
  await m.getByRole('button', { name: 'Переименовать' }).click();
  await m.getByText('Изменено записей: 4').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  assert(await alice.locator('.side-item.active', { hasText: 'Infrastructure' }).count() === 1, 'selection follows');
  assert(await alice.locator('.items li').count() === 4, 'list shows the renamed folder');
  log('renamed the selected top-level folder: it stays selected');

  // A read-only recipient cannot rename.
  await bob.getByTitle('Обновить').click();
  await bob.locator('.items li .folder-tag', { hasText: 'Infrastructure' }).first().waitFor();
  m = await rename(bob, 'Infrastructure', 'Mine');
  assert(await m.getByRole('button', { name: 'Переименовать' }).isDisabled(), 'read-only: disabled');
  await m.getByText('переименовать можно у 0').waitFor();
  log('read-only recipient cannot rename');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
