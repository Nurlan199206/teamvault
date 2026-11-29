// End-to-end test of sharing a whole folder against the dev server.
// Run like e2e.mjs: node e2e/folder-share.mjs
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
  await m.getByLabel('Название').fill(name); await m.locator('input.mono').fill('pw-' + name);
  await m.getByLabel('Папка').fill(folder);
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
const names = async (p) => {
  await p.getByTitle('Обновить').click(); await p.waitForTimeout(700);
  return (await p.locator('.items li .item-name').allInnerTexts()).sort();
};
async function folderDialog(p, folder) {
  await p.locator('.side-item', { hasText: folder }).first().click({ button: 'right' });
  await p.locator('.ctx-menu button', { hasText: 'Поделиться папкой' }).click();
  return p.locator('.modal');
}
async function pick(m, text) {
  await m.getByPlaceholder('Добавить пользователя или группу…').fill(text);
  await m.locator('.suggest button', { hasText: text }).first().click();
}

try {
  const alice = await page('alice');
  await create(alice, 'web-1', 'Infra');
  await create(alice, 'web-2', 'Infra');
  await create(alice, 'pg-main', 'Infra / DB');
  await create(alice, 'payroll', 'Finance');
  log('alice: 4 items in Infra, Infra / DB, Finance');

  const bob = await page('bob');
  assert((await names(bob)).length === 0, 'bob sees nothing');

  let m = await folderDialog(alice, 'Infra');
  await m.getByText('записей 3, из них вы владелец 3').waitFor();
  await pick(m, 'Bob Builder');
  await m.getByRole('button', { name: 'Выдать доступ к 3 записям' }).click();
  await m.getByText('Изменено записей: 3').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  let b = await names(bob);
  assert(JSON.stringify(b) === JSON.stringify(['pg-main', 'web-1', 'web-2']), 'bob sees Infra incl. subfolder: ' + b);
  log('alice shared folder Infra (with subfolder) with bob: bob sees exactly its 3 items');

  await bob.locator('.items li', { hasText: 'web-1' }).click();
  await bob.locator('.fields').getByTitle('Показать').click();
  assert((await bob.locator('.fields .value.mono').innerText()) === 'pw-web-1', 'bob decrypts');
  assert(await bob.getByRole('button', { name: 'Изменить' }).count() === 0, 'bob is read-only');
  assert(!(await bob.getByRole('button', { name: 'Поделиться папкой' }).count()), 'no folder button outside folder view');
  log('bob decrypts the shared items, read-only');

  // Upgrade bob to editor, share with group finance; second run on the same items reports "unchanged".
  m = await folderDialog(alice, 'Infra');
  await pick(m, 'Bob Builder');
  await m.locator('.access-list li', { hasText: 'Bob' }).locator('select').selectOption({ label: 'Редактирование' });
  await m.getByRole('button', { name: 'Выдать доступ к 3 записям' }).click();
  await m.getByText('Изменено записей: 3').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  m = await folderDialog(alice, 'Infra');
  await pick(m, 'Bob Builder');
  await m.locator('.access-list li', { hasText: 'Bob' }).locator('select').selectOption({ label: 'Редактирование' });
  await m.getByRole('button', { name: 'Выдать доступ к 3 записям' }).click();
  await m.getByText('Изменено записей: 0, без изменений: 3').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  await bob.getByTitle('Обновить').click(); await bob.waitForTimeout(500);
  await bob.locator('.items li', { hasText: 'web-2' }).click();
  await bob.getByRole('button', { name: 'Изменить' }).waitFor();
  log('permission changed to editor for the whole folder; repeat run changes nothing');

  // Revoke bob from Infra only (without subfolders): he keeps Infra / DB.
  m = await folderDialog(alice, 'Infra');
  await m.getByRole('button', { name: 'Забрать доступ' }).click();
  await m.getByLabel('Включая подпапки').uncheck();
  await m.getByText('записей 2, из них вы владелец 2').waitFor();
  await pick(m, 'Bob Builder');
  await m.getByRole('button', { name: 'Забрать доступ к 2 записям' }).click();
  await m.getByText('Изменено записей: 2').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  b = await names(bob);
  assert(JSON.stringify(b) === JSON.stringify(['pg-main']), 'bob keeps only the subfolder item: ' + b);
  log('revoke without subfolders: bob lost Infra items, kept Infra / DB');

  // Group share via the header button.
  await alice.locator('.side-item', { hasText: 'Finance' }).click();
  await alice.getByRole('button', { name: 'Поделиться папкой' }).click();
  m = alice.locator('.modal');
  await pick(m, 'finance');
  await m.getByRole('button', { name: 'Выдать доступ к 1 записям' }).click();
  await m.getByText('Изменено записей: 1').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  const carol = await page('carol');
  await names(alice); // alice (a finance member) hands the group key to carol, who logged in for the first time
  const c = await names(carol);
  assert(c.includes('payroll'), 'carol (finance) sees payroll: ' + c);
  log('folder Finance shared with group finance via header button: carol sees it');

  // Folder tree: subfolders are hidden until the parent is expanded; the choice survives a reload.
  const dbRow = bob.locator('.folder-row', { hasText: 'DB' });
  const infraRow = bob.locator('.folder-row', { has: bob.locator('.side-label', { hasText: /^Infra$/ }) });
  assert(await dbRow.count() === 0, 'subfolder DB hidden while Infra is collapsed');
  await infraRow.getByRole('button', { name: 'Развернуть' }).click();
  await dbRow.waitFor();
  await bob.reload();
  await dbRow.waitFor();
  await infraRow.getByRole('button', { name: 'Свернуть' }).click();
  await dbRow.waitFor({ state: 'detached' });
  await infraRow.getByRole('button', { name: 'Развернуть' }).click();
  log('folder tree: Infra expands and collapses, DB shows only when expanded, state kept after reload');

  // Bob cannot share a folder he does not own.
  await bob.locator('.side-item', { hasText: 'DB' }).first().click({ button: 'right' });
  await bob.locator('.ctx-menu button', { hasText: 'Поделиться папкой' }).click();
  await bob.getByText('из них вы владелец 0').waitFor();
  assert(await bob.locator('.modal-foot .btn-primary').isDisabled(), 'button disabled for non-owner');
  log('non-owner sees "you own 0" and cannot run it');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
