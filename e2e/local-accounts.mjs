// End-to-end test of accounts against the dev server (admin/admin bootstrap, forced change,
// admin-created users, reset, groups, disable). Run like e2e.mjs: node e2e/local-accounts.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
const pages = {};
async function page(name) {
  const ctx = await browser.newContext({ locale: 'ru-RU' });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  pages[name] = p;
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  return p;
}
async function login(p, u, pw) {
  await p.goto(BASE);
  await p.getByLabel('Логин').fill(u);
  await p.getByLabel('Пароль').fill(pw);
  await p.getByRole('button', { name: 'Войти' }).click();
}
async function forcedChange(p, pw) {
  await p.getByRole('heading', { name: 'Смените пароль' }).waitFor();
  await p.locator('input[autocomplete="new-password"]').nth(0).fill(pw);
  await p.locator('input[autocomplete="new-password"]').nth(1).fill(pw);
  await p.getByRole('button', { name: 'Сменить пароль и войти' }).click();
}
const waitVault = (p) => p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
async function logout(p) { await p.getByRole('button', { name: 'Выйти' }).click(); await p.getByRole('button', { name: 'Войти' }).waitFor(); }

try {
  const a = await page('admin');
  await login(a, 'admin', 'wrong');
  await a.locator('.error', { hasText: 'Неверный логин или пароль' }).waitFor();
  log('wrong password rejected');

  await login(a, 'admin', 'admin');
  await a.getByRole('heading', { name: 'Смените пароль' }).waitFor();
  await a.locator('input[autocomplete="new-password"]').nth(0).fill('my-admin-pass-1');
  await a.locator('input[autocomplete="new-password"]').nth(1).fill('my-admin-pass-1');
  await a.getByRole('button', { name: 'Сменить пароль и войти' }).click();
  await a.locator('.error', { hasText: 'не должен содержать логин' }).waitFor();
  log('admin/admin -> forced change screen; password with login rejected');

  await forcedChange(a, 'Strong pass 2026!');
  await waitVault(a);
  log('admin changed password, vault open (key created with new password)');

  await a.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = a.locator('.modal');
  await m.getByLabel('Название').fill('srv1');
  await m.locator('input.mono').fill('s3cret-value');
  await m.getByRole('button', { name: 'Сохранить' }).click();
  await m.waitFor({ state: 'detached' });
  log('admin created a secret');

  await a.getByRole('button', { name: 'Администрирование' }).click();
  await a.getByRole('button', { name: 'Пользователи' }).click();
  await a.getByRole('button', { name: 'Создать пользователя' }).click();
  const cm = a.locator('.modal');
  await cm.getByLabel('Логин').fill('ivan');
  await cm.getByLabel('Имя').fill('Ivan Petrov');
  await cm.getByLabel('Временный пароль').fill('temporary 12345');
  await cm.getByRole('button', { name: 'Создать' }).click();
  await cm.waitFor({ state: 'detached' });
  await a.locator('tr', { hasText: 'ivan' }).locator('text=ждёт смены пароля').waitFor();
  log('admin created user ivan');

  const iv = await page('ivan');
  await login(iv, 'ivan', 'temporary 12345');
  await forcedChange(iv, 'Petrov secret 11');
  await waitVault(iv);
  assert(!(await iv.getByRole('button', { name: 'Администрирование' }).count()), 'ivan sees admin tab');
  log('ivan: forced change, vault open, no admin tab');

  // admin changes own password from the top bar; key must be re-encrypted
  await a.getByRole('button', { name: 'Сменить пароль' }).click();
  const pm = a.locator('.modal');
  await pm.getByLabel('Текущий пароль').fill('Strong pass 2026!');
  await pm.locator('input[autocomplete="new-password"]').nth(0).fill('Even stronger 2027');
  await pm.locator('input[autocomplete="new-password"]').nth(1).fill('Even stronger 2027');
  await pm.getByRole('button', { name: 'Сменить пароль' }).click();
  await pm.waitFor({ state: 'detached' });
  await logout(a);
  await login(a, 'admin', 'Strong pass 2026!');
  await a.locator('.error', { hasText: 'Неверный логин или пароль' }).waitFor();
  await login(a, 'admin', 'Even stronger 2027');
  await waitVault(a);
  await a.locator('.items li', { hasText: 'srv1' }).waitFor();
  log('admin changed own password; old rejected; new opens vault; secret still decrypts');

  // reset ivan's password -> after forced change he gets the key problem screen
  await a.getByRole('button', { name: 'Администрирование' }).click();
  await a.getByRole('button', { name: 'Пользователи' }).click();
  await a.locator('tr', { hasText: 'ivan' }).getByRole('button', { name: 'Сбросить пароль' }).click();
  const rm = a.locator('.modal');
  await rm.locator('.notice').waitFor();
  await rm.getByLabel('Временный пароль').fill('second temp 999');
  await rm.getByRole('button', { name: 'Сбросить пароль' }).click();
  await rm.waitFor({ state: 'detached' });
  await iv.reload();
  await iv.getByRole('button', { name: 'Войти' }).waitFor();
  log('reset ivan: his session was terminated');
  await login(iv, 'ivan', 'second temp 999');
  await forcedChange(iv, 'Brand new pass 77');
  await iv.getByRole('heading', { name: 'Пароль не подходит к ключу' }).waitFor();
  await iv.getByRole('button', { name: 'Помню старый пароль' }).click();
  await iv.getByLabel('Предыдущий пароль').fill('Petrov secret 11');
  await iv.getByRole('button', { name: 'Перешифровать ключ новым паролем' }).click();
  await waitVault(iv);
  log('ivan after reset: forced change -> key problem -> old password re-encrypts key -> vault open');

  // groups: create, add ivan, share with the group, remove ivan -> he loses access
  await a.getByRole('button', { name: 'Группы' }).click();
  await a.getByLabel('Новая группа').fill('ops');
  await a.getByRole('button', { name: 'Создать группу' }).click();
  await a.getByLabel('Пользователь').selectOption({ label: 'Ivan Petrov (ivan)' });
  await a.getByRole('button', { name: 'Добавить', exact: true }).click();
  await a.locator('.group-members li', { hasText: 'ivan' }).waitFor();
  log('admin created group ops and added ivan');

  await a.getByRole('button', { name: 'Хранилище' }).click();
  await a.locator('.items li', { hasText: 'srv1' }).click();
  await a.getByRole('button', { name: 'Поделиться' }).click();
  const sm = a.locator('.modal');
  await sm.getByPlaceholder('Добавить пользователя или группу…').fill('ops');
  await sm.locator('.suggest').getByRole('button', { name: /^ops\b/ }).click();
  await sm.getByRole('button', { name: 'Сохранить' }).click();
  await sm.waitFor({ state: 'detached' });
  await iv.getByTitle('Обновить').click();
  await iv.locator('.items li', { hasText: 'srv1' }).waitFor();
  await iv.locator('.items li', { hasText: 'srv1' }).click();
  await iv.locator('.fields').getByTitle('Показать').click();
  assert((await iv.locator('.fields .value.mono').innerText()) === 's3cret-value', 'ivan decrypts via group');
  log('admin shared srv1 with group ops; ivan decrypts it via the group key');

  await a.getByRole('button', { name: 'Администрирование' }).click();
  await a.getByRole('button', { name: 'Группы' }).click();
  await a.getByRole('button', { name: '▸ ops' }).click();
  await a.locator('.group-members li', { hasText: 'ivan' }).getByRole('button', { name: 'Исключить' }).click();
  await a.locator('.group-members li', { hasText: 'ivan' }).waitFor({ state: 'detached' });
  await iv.getByTitle('Обновить').click();
  await iv.waitForTimeout(800);
  const ivItems = await iv.locator('.items li').allInnerTexts();
  assert(!ivItems.some((t) => t.includes('srv1') && !t.includes('Нет ключа')), 'ivan still reads srv1: ' + ivItems);
  log('admin removed ivan from ops: he can no longer decrypt srv1');

  // disable ivan
  await a.getByRole('button', { name: 'Пользователи' }).click();
  await a.locator('tr', { hasText: 'ivan' }).getByRole('button', { name: 'Отключить' }).click();
  await a.locator('tr', { hasText: 'ivan' }).locator('text=отключён').waitFor();
  await login(iv, 'ivan', 'Brand new pass 77');
  await iv.locator('.error', { hasText: 'Учётная запись отключена' }).waitFor();
  log('disabled ivan cannot log in');

  // A user created without the forced change goes straight into the vault with a 6-character password.
  await a.getByRole('button', { name: 'Создать пользователя' }).click();
  const newUser = a.locator('.modal');
  await newUser.getByLabel('Логин').fill('petr');
  await newUser.getByLabel('Сменить пароль при первом входе').uncheck();
  await newUser.getByLabel(/^Пароль/).fill('abc12');
  assert(await newUser.getByRole('button', { name: 'Создать' }).isDisabled(), '5 characters: button disabled');
  await newUser.getByLabel(/^Пароль/).fill('abc123');
  await newUser.getByRole('button', { name: 'Создать' }).click();
  await newUser.waitFor({ state: 'detached' });
  assert(await a.locator('tr', { hasText: 'petr' }).locator('text=ждёт смены пароля').count() === 0, 'petr not waiting for a change');
  const pt = await page('petr');
  await login(pt, 'petr', 'abc123');
  await waitVault(pt);
  log('petr created without forced change: 6-char password, straight into the vault');

  // The logo leads home: vault tab, "All items", no open panel, search cleared.
  await a.locator('.brand-link').click();
  await waitVault(a);
  await a.locator('.side-item', { hasText: 'Все записи' }).waitFor();
  assert(await a.locator('.side-item.active', { hasText: 'Все записи' }).count() === 1, 'All items active after logo click');
  await a.getByPlaceholder(/Поиск/).fill('zzz');
  await a.locator('.brand-link').click();
  assert(await a.getByPlaceholder(/Поиск/).inputValue() === '', 'search cleared by logo click');
  log('logo click: back to the vault home from admin and from a search');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  for (const [n, p] of Object.entries(pages)) console.error(`--- ${n}:`, (await p.locator('body').innerText()).slice(0, 600));
  process.exitCode = 1;
} finally {
  await browser.close();
}
