// End-to-end test of moving folders by drag and drop in the folder tree.
// Run like e2e.mjs: node e2e/folder-move.mjs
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
const expandAll = async (p) => {
  for (let t = p.locator('.folder-tree button[aria-label="Развернуть"]'); await t.count();) await t.first().click();
};
const row = (p, label) => p.locator('.folder-row', { has: p.locator('.side-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.side-item');
const folderOf = async (p, name) => {
  await p.locator('.side-item', { hasText: 'Все записи' }).click();
  return p.locator('.items li', { has: p.locator('.item-name', { hasText: new RegExp(`^${name}$`) }) }).locator('.folder-tag').innerText();
};
async function drop(p, from, to) {
  await expandAll(p);
  if (to !== '') { await row(p, from).dragTo(row(p, to)); return; }
  // The top-level zone appears only once a drag has started: drive the mouse by hand.
  const box = await row(p, from).boundingBox();
  await p.mouse.move(box.x + 20, box.y + box.height / 2);
  await p.mouse.down();
  await p.mouse.move(box.x + 30, box.y + box.height / 2 + 5, { steps: 3 });
  const zone = await p.locator('.folder-drop-root').boundingBox();
  await p.mouse.move(zone.x + 20, zone.y + zone.height / 2, { steps: 5 });
  await p.mouse.up();
}
async function confirmMove(p, expectDone) {
  const m = p.locator('.modal');
  await m.getByRole('button', { name: 'Переместить' }).click();
  if (expectDone !== undefined) await m.getByText(`Перенесено записей: ${expectDone}`).waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
}

try {
  const alice = await page('alice');
  const bob = await page('bob');
  await create(alice, 'pg', 'Infra / DB');
  await create(alice, 'pg-rep', 'Infra / DB / Replicas');
  await create(alice, 'web', 'Infra');
  await create(alice, 'old', 'Archive');
  await create(alice, 'team-doc', 'Shared');
  // Share folder Shared with bob.
  await row(alice, 'Shared').click({ button: 'right' });
  await alice.locator('.ctx-menu button', { hasText: 'Поделиться папкой' }).click();
  let m = alice.locator('.modal');
  await m.getByPlaceholder('Добавить пользователя или группу…').fill('Bob Builder');
  await m.locator('.suggest button', { hasText: 'Bob Builder' }).first().click();
  await m.getByRole('button', { name: /Выдать доступ к/ }).click();
  await m.getByText(/Изменено записей/).waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  log('alice: Infra / DB / Replicas, Archive, Shared (shared with bob)');

  // Put DB (with its subfolder) into Archive.
  await drop(alice, 'DB', 'Archive');
  m = alice.locator('.modal');
  await m.getByText('Новый путь: Archive / DB').waitFor();
  await confirmMove(alice, 2);
  assert(await folderOf(alice, 'pg') === 'Archive / DB', 'pg moved');
  assert(await folderOf(alice, 'pg-rep') === 'Archive / DB / Replicas', 'subfolder moved along');
  assert(await folderOf(alice, 'web') === 'Infra', 'sibling item untouched');
  log('dragged DB onto Archive: Archive / DB and Archive / DB / Replicas');

  // Back to the top level.
  await drop(alice, 'Replicas', '');
  await alice.locator('.modal').getByText('на верхний уровень').waitFor();
  await confirmMove(alice, 1);
  assert(await folderOf(alice, 'pg-rep') === 'Replicas', 'moved to top level: ' + await folderOf(alice, 'pg-rep'));
  log('dragged Replicas onto "На верхний уровень": now a top-level folder');

  // Into a shared folder: bob gets the items.
  assert(await bob.locator('.items li', { hasText: 'web' }).count() === 0, 'bob does not see Infra yet');
  await drop(alice, 'Infra', 'Shared');
  await confirmMove(alice, 1);
  await bob.locator('.items li', { hasText: 'web' }).waitFor();
  assert(await folderOf(bob, 'web') === 'Shared / Infra', 'bob sees it inside Shared');
  log('dragged Infra into the shared folder: bob got access by live sync');

  // A folder cannot be dropped into itself or its own subfolder: no dialog opens.
  await create(alice, 'x', 'Archive / DB / Deep');
  await drop(alice, 'Archive', 'Deep');
  await alice.waitForTimeout(300);
  assert(await alice.locator('.modal').count() === 0, 'drop into own subfolder ignored');
  log('dropping a folder into its own subfolder is ignored');

  // An empty folder (kept in the browser) moves too.
  await alice.getByRole('button', { name: 'Новая папка' }).click();
  await alice.locator('.modal').getByLabel(/Название/).fill('Empty');
  await alice.locator('.modal').getByRole('button', { name: 'Создать' }).click();
  await drop(alice, 'Empty', 'Archive');
  await alice.locator('.modal').getByRole('button', { name: 'Переместить' }).click();
  await alice.locator('.modal').waitFor({ state: 'detached' });
  await expandAll(alice);
  assert(await alice.locator('.folder-row', { hasText: 'Empty' }).getAttribute('style').then((st) => st.includes('14px')), 'Empty is under Archive');
  log('an empty folder moves into another one');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
