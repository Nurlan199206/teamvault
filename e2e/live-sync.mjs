// End-to-end test of live sync: changes by one user reach another open vault without a manual refresh.
// Run like e2e.mjs: node e2e/live-sync.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const SYNC = 20_000; // the app checks every 10 s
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
async function create(p, name, pw) {
  await p.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = p.locator('.modal');
  await m.getByLabel('Название').fill(name); await m.locator('input.mono').fill(pw);
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
async function share(p, name, who, perm) {
  await p.locator('.items li', { hasText: name }).click();
  await p.locator('.detail').getByRole('button', { name: 'Поделиться' }).click();
  const m = p.locator('.modal');
  await m.locator('.access-list').waitFor();
  await m.getByPlaceholder('Добавить пользователя или группу…').fill(who);
  await m.locator('.suggest button', { hasText: who }).first().click();
  if (perm) await m.locator('.access-list li', { hasText: who }).locator('select').selectOption({ label: perm });
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
const shownPassword = async (p) => {
  const f = p.locator('.fields');
  if (await f.getByTitle('Показать').count()) await f.getByTitle('Показать').click();
  return f.locator('.value.mono').innerText();
};

try {
  const alice = await page('alice');
  const bob = await page('bob');
  await create(alice, 'shared-db', 'first-pass');
  await share(alice, 'shared-db', 'Bob Builder', 'Редактирование');
  await bob.locator('.items li', { hasText: 'shared-db' }).waitFor();
  log('alice shared an item: it appeared in bob\'s open vault by itself');

  await bob.locator('.items li', { hasText: 'shared-db' }).click();
  assert(await shownPassword(bob) === 'first-pass', 'bob sees first password');

  // alice edits while bob has the item open
  await alice.locator('.items li', { hasText: 'shared-db' }).click();
  await alice.locator('.detail').getByRole('button', { name: 'Изменить' }).click();
  await alice.locator('.modal input.mono').fill('second-pass');
  await alice.locator('.modal').getByRole('button', { name: 'Сохранить' }).click();
  await alice.locator('.modal').waitFor({ state: 'detached' });
  await bob.locator('.toast', { hasText: 'изменена другим пользователем' }).waitFor();
  assert(await shownPassword(bob) === 'second-pass', 'bob sees the new password in the open panel');
  log('alice changed the password: bob\'s open panel updated by itself, with a notice');

  // and the other way round: bob (editor) renames, alice sees it
  await bob.locator('.detail').getByRole('button', { name: 'Изменить' }).click();
  await bob.locator('.modal').getByLabel('Название').fill('shared-db-renamed');
  await bob.locator('.modal').getByRole('button', { name: 'Сохранить' }).click();
  await bob.locator('.modal').waitFor({ state: 'detached' });
  await alice.locator('.items li', { hasText: 'shared-db-renamed' }).waitFor();
  log('bob renamed it: alice\'s list updated by itself');

  // revoke: the item disappears from bob's vault and his open panel closes
  await bob.locator('.items li', { hasText: 'shared-db-renamed' }).click();
  await alice.locator('.items li', { hasText: 'shared-db-renamed' }).click();
  await alice.locator('.detail').getByRole('button', { name: 'Поделиться' }).click();
  const m = alice.locator('.modal');
  await m.locator('.access-list li', { hasText: 'Bob' }).getByTitle('Убрать').click();
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
  await bob.locator('.toast', { hasText: 'доступ к ней закрыт' }).waitFor();
  await bob.locator('.items li', { hasText: 'shared-db' }).waitFor({ state: 'detached' });
  assert(!(await bob.locator('section.detail').count()), 'bob\'s panel closed');
  log('alice revoked access: the item vanished from bob\'s vault and his panel closed');

  // deletion propagates too
  await create(alice, 'temp-item', 'x');
  await share(alice, 'temp-item', 'Bob Builder');
  await bob.locator('.items li', { hasText: 'temp-item' }).waitFor();
  await alice.locator('.items li', { hasText: 'temp-item' }).click({ button: 'right' });
  await alice.locator('.ctx-menu button', { hasText: 'Удалить' }).click();
  await bob.locator('.items li', { hasText: 'temp-item' }).waitFor({ state: 'detached' });
  log('alice deleted a shared item: it vanished from bob\'s vault');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
