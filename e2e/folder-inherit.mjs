// End-to-end test: items created in (or moved into) a shared folder get the folder's access and show up
// for the others by live sync; a page reload keeps the vault open without the password.
// Run like e2e.mjs: node e2e/folder-inherit.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const SYNC = 20_000; // the app checks every 10 s
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
async function page(name) {
  const ctx = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1400, height: 900 } });
  const p = await ctx.newPage();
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
  await m.getByLabel('Название').fill(name); await m.locator('input.mono').fill('pw-' + name);
  await m.getByLabel('Папка').fill(folder);
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
async function shareFolder(p, folder, who, perm) {
  await p.locator('.side-item', { hasText: folder }).first().click({ button: 'right' });
  await p.locator('.ctx-menu button', { hasText: 'Поделиться папкой' }).click();
  const m = p.locator('.modal');
  await m.getByPlaceholder('Добавить пользователя или группу…').fill(who);
  await m.locator('.suggest button', { hasText: who }).first().click();
  if (perm) await m.locator('.access-list li', { hasText: who }).locator('select').selectOption({ label: perm });
  await m.getByRole('button', { name: /Выдать доступ к/ }).click();
  await m.getByText(/Изменено записей/).waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
}
const item = (p, name) => p.locator('.items li', { hasText: name });

try {
  const alice = await page('alice');
  const bob = await page('bob');
  const carol = await page('carol');
  await create(alice, 'srv-1', 'Shared');
  await create(alice, 'srv-2', 'Shared');
  await create(alice, 'private-1', 'Private');
  await shareFolder(alice, 'Shared', 'Bob Builder', 'Редактирование');
  await item(bob, 'srv-2').waitFor();
  log('alice shared folder Shared with bob (editor)');

  await create(alice, 'srv-new', 'Shared');
  await alice.locator('.toast', { hasText: 'Доступ выдан как у папки' }).waitFor();
  await item(bob, 'srv-new').waitFor();
  log('alice created a new item in Shared: it appeared in bob\'s open vault by itself');

  await create(bob, 'bob-made', 'Shared');
  await item(alice, 'bob-made').waitFor();
  await alice.locator('.items li', { hasText: 'bob-made' }).click();
  assert(await alice.locator('.detail').getByRole('button', { name: 'Поделиться' }).count() === 1, 'alice owns bob\'s item');
  log('bob created an item in Shared: alice sees it and stays its owner');

  await create(alice, 'private-2', 'Private');
  await create(alice, 'deep', 'Shared / Sub');
  await item(bob, 'deep').waitFor();
  assert(await item(bob, 'private-2').count() === 0, 'private item not shared');
  assert(await item(carol, 'srv-new').count() === 0, 'carol sees nothing');
  log('a new subfolder inherits the parent\'s access; an unshared folder stays private');

  // Moving an item into the shared folder shares it too.
  await alice.locator('.items li', { hasText: 'private-2' }).click();
  await alice.locator('.detail').getByRole('button', { name: 'Изменить' }).click();
  await alice.locator('.modal').getByLabel('Папка').fill('Shared');
  await alice.locator('.modal').getByRole('button', { name: 'Сохранить' }).click();
  await alice.locator('.modal').waitFor({ state: 'detached' });
  await item(bob, 'private-2').waitFor();
  assert(await item(bob, 'private-1').count() === 0, 'other private item untouched');
  log('alice moved an item into Shared: bob got access');

  // Reload: no password prompt, everything decrypts.
  await alice.reload();
  await alice.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  assert(await alice.getByText('Хранилище заблокировано').count() === 0, 'no unlock screen');
  await item(alice, 'srv-1').click();
  await alice.locator('.fields').getByTitle('Показать').click();
  assert((await alice.locator('.fields .value.mono').innerText()) === 'pw-srv-1', 'decrypts after reload');
  log('page reload: vault stays open without the password');

  // A new tab of the same browser (same cookie, empty sessionStorage) asks for the password.
  const tab2 = await alice.context().newPage();
  await tab2.goto(BASE);
  await tab2.getByText('Хранилище заблокировано').waitFor();
  await tab2.close();
  log('a new tab asks for the password');

  // Lock, then reload: still locked.
  await alice.getByRole('button', { name: 'Заблокировать' }).click();
  await alice.getByText('Хранилище заблокировано').waitFor();
  await alice.waitForTimeout(300);
  await alice.reload();
  await alice.getByText('Хранилище заблокировано').waitFor();
  const left = await alice.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('teamvault');
    r.onsuccess = () => { const q = r.result.transaction('session-keys').objectStore('session-keys').getAllKeys(); q.onsuccess = () => res(q.result.length + ' ' + JSON.stringify(q.result) + ' tab=' + sessionStorage.getItem('teamvault.tab')); };
  }));
  assert(left.startsWith('0'), 'key removed from IndexedDB after lock, left ' + left);
  log('after "Заблокировать" a reload asks for the password and the stored key is gone');

  // Logout then login again, reload works again.
  await alice.getByLabel('Пароль').fill('pass');
  await alice.getByRole('button', { name: 'Разблокировать' }).click();
  await alice.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  await alice.getByRole('button', { name: 'Выйти' }).click();
  await alice.getByRole('button', { name: 'Войти' }).waitFor();
  await alice.reload();
  await alice.getByRole('button', { name: 'Войти' }).waitFor();
  log('after logout a reload shows the login screen');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
