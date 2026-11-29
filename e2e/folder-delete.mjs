// End-to-end test of deleting a folder: move its items one level up, or delete them.
// Run like e2e.mjs: node e2e/folder-delete.mjs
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
async function create(p, name, folder) {
  await p.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = p.locator('.modal');
  await m.getByLabel('Название').fill(name); await m.locator('input.mono').fill('pw');
  await m.getByLabel('Папка').fill(folder);
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
const expandAll = async (p) => {
  for (let t = p.locator('.folder-tree button[aria-label="Развернуть"]'); await t.count();) await t.first().click();
};
const folderOf = async (p, name) => {
  await p.locator('.side-item', { hasText: 'Все записи' }).click();
  return p.locator('.items li', { has: p.locator('.item-name', { hasText: new RegExp(`^${name}$`) }) }).locator('.folder-tag').innerText();
};
async function openDelete(p, label) {
  await expandAll(p);
  await p.locator('.folder-row', { has: p.locator('.side-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.side-item').click({ button: 'right' });
  await p.locator('.ctx-menu button', { hasText: 'Удалить папку' }).click();
  return p.locator('.modal');
}

try {
  const alice = await page('alice');
  await create(alice, 'web', 'Infra');
  await create(alice, 'pg', 'Infra / DB');
  await create(alice, 'pg-rep', 'Infra / DB / Replicas');
  await create(alice, 'old-1', 'Archive / 2020');
  await create(alice, 'old-2', 'Archive / 2020');
  await create(alice, 'keep', 'Archive');
  log('alice: Infra / DB / Replicas and Archive / 2020');

  let m = await openDelete(alice, 'DB');
  await m.getByText('записей 2, подпапок 1').waitFor();
  await m.getByRole('button', { name: 'Перенести 2 и удалить папку' }).click();
  await m.getByText('Перенесено записей: 2').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  await expandAll(alice);
  assert(await alice.locator('.side-label', { hasText: /^DB$/ }).count() === 0, 'DB folder gone');
  assert(await folderOf(alice, 'pg-rep') === 'Infra / Replicas', 'subfolder moved up: ' + await folderOf(alice, 'pg-rep'));
  assert(await folderOf(alice, 'pg') === 'Infra', 'item moved to parent');
  log('deleted subfolder DB keeping items: pg -> Infra, Replicas -> Infra / Replicas');

  m = await openDelete(alice, '2020');
  await m.getByLabel(/вместе со всеми записями/).check();
  await m.getByRole('button', { name: 'Удалить 2 записей' }).click();
  await m.getByText('Удалено записей: 2').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  await alice.locator('.side-item', { hasText: 'Все записи' }).click();
  assert(await alice.locator('.items li', { hasText: 'old-' }).count() === 0, 'items deleted');
  assert(await alice.locator('.items li', { hasText: 'keep' }).count() === 1, 'parent item kept');
  await expandAll(alice);
  assert(await alice.locator('.side-label', { hasText: /^2020$/ }).count() === 0, '2020 folder gone');
  log('deleted subfolder 2020 with its items; Archive and its own item stay');

  // A read-only recipient cannot move or delete someone else's items.
  const bob = await page('bob');
  await alice.locator('.items li', { hasText: 'web' }).click();
  await alice.locator('.detail').getByRole('button', { name: 'Поделиться' }).click();
  const sm = alice.locator('.modal');
  await sm.getByPlaceholder('Добавить пользователя или группу…').fill('Bob Builder');
  await sm.locator('.suggest button', { hasText: 'Bob Builder' }).first().click();
  await sm.getByRole('button', { name: 'Сохранить' }).click(); await sm.waitFor({ state: 'detached' });
  await bob.getByTitle('Обновить').click();
  await bob.locator('.items li', { hasText: 'web' }).waitFor();
  m = await openDelete(bob, 'Infra');
  assert(await m.getByRole('button', { name: /Перенести 0/ }).isDisabled(), 'read-only: move disabled');
  await m.getByLabel(/вместе со всеми записями/).check();
  assert(await m.getByRole('button', { name: /Удалить 0/ }).isDisabled(), 'read-only: delete disabled');
  log('read-only recipient: both actions disabled');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
