// End-to-end test against the dev server (in-memory store, test users).
//   go run ./cmd/devserver &            # after building the frontend into web/dist
//   npm i -D playwright && npx playwright install chromium
//   node e2e/e2e.mjs
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'teamvault-e2e-'));
const T = 60_000;
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

const browser = await chromium.launch();
const contexts = {};

async function newUser(name) {
  const ctx = await browser.newContext({ locale: 'ru-RU', acceptDownloads: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(T);
  page.on('dialog', (d) => d.accept());
  page.on('pageerror', (e) => console.log(`  [${name} pageerror]`, e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  [${name} console]`, m.text()); });
  contexts[name] = { ctx, page };
  return page;
}

async function login(page, user, pass = 'pass') {
  await page.goto(BASE);
  await page.getByLabel('Логин').fill(user);
  await page.getByLabel('Пароль').fill(pass);
  await page.getByRole('button', { name: 'Войти' }).click();
}

async function waitVault(page) {
  await page.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  await page.locator('.spinner-wrap:has-text("Расшифровка хранилища")').waitFor({ state: 'detached' });
}

async function itemNames(page) {
  await page.locator('.spinner-wrap:has-text("Расшифровка хранилища")').waitFor({ state: 'detached' });
  return page.locator('.items li').allInnerTexts();
}

async function reloadVault(page) {
  await page.getByTitle('Обновить').click();
  await page.waitForTimeout(800);
}

async function createItem(page, { name, username, password, folder }) {
  await page.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = page.locator('.modal');
  await m.getByLabel('Название').fill(name);
  await m.getByLabel('Логин').fill(username);
  await m.locator('input.mono').fill(password);
  if (folder) await m.getByLabel('Папка').fill(folder);
  await m.getByRole('button', { name: 'Сохранить' }).click();
  await m.waitFor({ state: 'detached' });
}

async function openItem(page, name) {
  await page.locator('.items li', { hasText: name }).first().click();
  await page.locator('.detail h2', { hasText: name }).waitFor();
}

async function share(page, name, addList, removeList = []) {
  await openItem(page, name);
  await page.getByRole('button', { name: 'Поделиться' }).click();
  const m = page.locator('.modal');
  await m.locator('.access-list').waitFor();
  for (const r of removeList) {
    await m.locator('.access-list li', { hasText: r }).getByTitle('Убрать').click();
  }
  for (const [who, perm] of addList) {
    await m.getByPlaceholder('Добавить пользователя или группу…').fill(who);
    await m.locator('.suggest button', { hasText: who }).first().click();
    if (perm) await m.locator('.access-list li', { hasText: who }).locator('select').selectOption({ label: perm });
  }
  await m.getByRole('button', { name: 'Сохранить' }).click();
  await m.waitFor({ state: 'detached' });
}

async function revealPassword(page) {
  await page.locator('.fields').getByTitle('Показать').click();
  return page.locator('.fields .value.mono').innerText();
}

async function api(page, method, path, body, headers = { 'X-Requested-With': 'TeamVault', 'Content-Type': 'application/json' }) {
  return page.evaluate(async ([method, path, body, headers]) => {
    const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.text() };
  }, [method, path, body, headers]);
}

async function setAdPassword(user, password) {
  const r = await fetch(`${BASE}/dev/password`, { method: 'POST', body: JSON.stringify({ username: user, password }) });
  assert(r.ok, 'dev password change');
}

try {
  // 1. Alice first login -> key pair generated
  const alice = await newUser('alice');
  await login(alice, 'alice');
  await waitVault(alice);
  log('alice: first login, keys generated, vault open');

  // 2. Organization recovery key
  await alice.getByRole('button', { name: 'Администрирование' }).click();
  await alice.getByRole('button', { name: 'Ключ организации' }).click();
  await alice.getByLabel('Парольная фраза (не короче 12 символов)').fill('correct horse battery');
  await alice.getByLabel('Повторите').fill('correct horse battery');
  const dl = alice.waitForEvent('download');
  await alice.getByRole('button', { name: 'Создать ключ организации' }).click();
  const download = await dl;
  const keyPath = path.join(OUT, 'orgkey.json');
  await download.saveAs(keyPath);
  const keyFile = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  assert(keyFile.type === 'teamvault-recovery-key' && keyFile.private_key.data.startsWith('v1.'), 'org key file');
  await alice.getByText('Текущий ключ организации').waitFor();
  log(`org recovery key created, file downloaded (key_id ${keyFile.key_id.slice(0, 8)})`);

  // alice re-unlocks so her own key gets escrowed
  await alice.getByRole('button', { name: 'Заблокировать' }).click();
  await alice.getByLabel('Пароль').fill('pass');
  await alice.getByRole('button', { name: 'Разблокировать' }).click();
  await alice.getByRole('button', { name: 'Хранилище' }).click();
  await waitVault(alice);
  const meA = JSON.parse((await api(alice, 'GET', '/api/me')).body);
  assert(meA.keys.escrow_key_id === keyFile.key_id, 'alice escrow after unlock');
  log('alice: lock/unlock works, own key escrowed to org key');

  // 3. Create a secret
  await createItem(alice, { name: 'DB prod', username: 'postgres', password: 'S3cr3t-prod!', folder: 'Сервера / Prod' });
  assert((await itemNames(alice)).some((t) => t.includes('DB prod')), 'alice sees DB prod');
  // the server only has ciphertext
  const raw = JSON.parse((await api(alice, 'GET', '/api/secrets')).body);
  assert(raw.length === 1 && raw[0].data.startsWith('v1.') && !raw[0].data.includes('S3cr3t'), 'server stores ciphertext only');
  log('alice: created "DB prod"; server holds only ciphertext');

  // 4. Bob first login
  const bob = await newUser('bob');
  await login(bob, 'bob');
  await waitVault(bob);
  assert((await itemNames(bob)).length === 0, 'bob sees nothing yet');
  log('bob: first login, sees nothing');

  // 5. Share with group devops (read)
  await share(alice, 'DB prod', [['devops', 'Чтение']]);
  log('alice: shared "DB prod" with group devops (read) — group key created');

  // 6. Bob sees and decrypts it, cannot edit
  await reloadVault(bob);
  assert((await itemNames(bob)).some((t) => t.includes('DB prod')), 'bob sees DB prod');
  await openItem(bob, 'DB prod');
  assert((await revealPassword(bob)) === 'S3cr3t-prod!', 'bob decrypts password');
  assert(await bob.getByRole('button', { name: 'Изменить' }).count() === 0, 'bob has no edit button');
  const bobSecretId = raw[0].id;
  const put = await api(bob, 'PUT', `/api/secrets/${bobSecretId}`, { data: 'v1.x.y', version: 2 });
  assert(put.status === 403, `bob PUT must be 403, got ${put.status}`);
  const del = await api(bob, 'DELETE', `/api/secrets/${bobSecretId}`);
  assert(del.status === 403, 'bob DELETE must be 403');
  log('bob: sees & decrypts via group key; edit/delete blocked by server (403)');

  // 7. Dave joins later: pending group grant fulfilled by bob's next refresh
  const dave = await newUser('dave');
  await login(dave, 'dave');
  await waitVault(dave);
  let daveItems = await itemNames(dave);
  assert(daveItems.length === 1 && daveItems[0].includes('Нет ключа'), 'dave sees locked item: ' + daveItems);
  await reloadVault(bob); // bob's client hands the group key to dave
  await reloadVault(dave);
  daveItems = await itemNames(dave);
  assert(daveItems.some((t) => t.includes('DB prod')), 'dave sees DB prod after grant: ' + daveItems);
  log('dave: joined later, item locked until a member (bob) auto-granted the group key, then readable');

  // 8. Direct share with carol as editor, carol edits
  const carol = await newUser('carol');
  await login(carol, 'carol');
  await waitVault(carol);
  await share(alice, 'DB prod', [['Carol Counter', 'Редактирование']]);
  await reloadVault(carol);
  await openItem(carol, 'DB prod');
  await carol.getByRole('button', { name: 'Изменить' }).click();
  await carol.locator('.modal input.mono').fill('Rotated-2026!');
  await carol.locator('.modal').getByRole('button', { name: 'Сохранить' }).click();
  await carol.locator('.modal').waitFor({ state: 'detached' });
  await reloadVault(alice);
  await openItem(alice, 'DB prod');
  assert((await revealPassword(alice)) === 'Rotated-2026!', 'alice sees carol edit');
  // stale version conflict
  const stale = await api(alice, 'PUT', `/api/secrets/${bobSecretId}`, { data: 'v1.x.y', version: 1 });
  assert(stale.status === 409, 'stale update is 409');
  log('carol (editor): changed password; alice sees new value; stale write rejected (409)');

  // 9. KeePass XML import
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<KeePassFile><Meta><RecycleBinUUID>cmVjeWNsZWJpbjAwMDAwMA==</RecycleBinUUID></Meta><Root>
<Group><UUID>cm9vdDAwMDAwMDAwMDAwMA==</UUID><Name>Database</Name>
  <Entry><String><Key>Title</Key><Value>Router</Value></String><String><Key>UserName</Key><Value>admin</Value></String>
    <String><Key>Password</Key><Value ProtectInMemory="True">r0uter&amp;pass</Value></String><String><Key>URL</Key><Value>https://192.168.1.1</Value></String>
    <String><Key>PIN</Key><Value>4321</Value></String>
    <History><Entry><String><Key>Title</Key><Value>OLD</Value></String></Entry></History></Entry>
  <Group><UUID>aW5mcmEwMDAwMDAwMDAwMA==</UUID><Name>Infra</Name>
    <Entry><String><Key>Title</Key><Value>vCenter</Value></String><String><Key>UserName</Key><Value>administrator@vsphere.local</Value></String><String><Key>Password</Key><Value>vc!</Value></String></Entry>
    <Group><UUID>ZGIwMDAwMDAwMDAwMDAwMA==</UUID><Name>DB</Name>
      <Entry><String><Key>Title</Key><Value>MSSQL sa</Value></String><String><Key>UserName</Key><Value>sa</Value></String><String><Key>Password</Key><Value>sa-pass</Value></String></Entry>
    </Group>
  </Group>
  <Group><UUID>cmVjeWNsZWJpbjAwMDAwMA==</UUID><Name>Recycle Bin</Name>
    <Entry><String><Key>Title</Key><Value>Deleted thing</Value></String></Entry>
  </Group>
</Group></Root></KeePassFile>`;
  fs.writeFileSync(path.join(OUT, 'export.xml'), xml);
  await alice.getByRole('button', { name: 'Импорт', exact: true }).click();
  await alice.locator('.modal input[type=file]').setInputFiles(path.join(OUT, 'export.xml'));
  await alice.locator('.modal').getByRole('button', { name: 'Далее' }).click();
  await alice.getByText('Найдено записей:').waitFor();
  const found = await alice.locator('.modal p').first().innerText();
  assert(found.includes('Найдено записей: 3'), 'import found 3 (recycle bin & history skipped): ' + found);
  await alice.locator('.modal').getByRole('button', { name: /Импортировать 3/ }).click();
  await alice.locator('.modal').waitFor({ state: 'detached' });
  await reloadVault(alice);
  // Subfolders are collapsed in the tree: expand everything first.
  for (let t = alice.locator('.folder-tree button[aria-label="Развернуть"]'); await t.count();) await t.first().click();
  const sidebar = await alice.locator('.side-nav').innerText();
  assert(sidebar.includes('Infra') && sidebar.includes('DB'), 'folders created: ' + sidebar);
  await openItem(alice, 'Router');
  assert((await revealPassword(alice)) === 'r0uter&pass', 'imported password');
  assert((await alice.locator('.fields').innerText()).includes('PIN: 4321'), 'custom field to notes');
  assert(!(await itemNames(alice)).some((t) => t.includes('Deleted thing') || t.includes('OLD')), 'recycle bin skipped');
  const side = await alice.locator('.side-nav').innerText();
  assert(/Общие\s*1/.test(side), 'owner sees own shared item under "Общие": ' + side);
  assert(side.includes('Сервера'), 'parent folder listed');
  log('alice: imported KeePass XML — 3 entries, folders kept (KeePass/Infra/DB), recycle bin & history skipped');

  // 10. Password reset elsewhere, user remembers old password
  await setAdPassword('bob', 'new-pass-1');
  await bob.getByRole('button', { name: 'Выйти' }).click();
  await login(bob, 'bob', 'new-pass-1');
  await bob.getByText('Пароль не подходит к ключу').waitFor();
  await bob.getByLabel('Предыдущий пароль').fill('pass');
  await bob.getByRole('button', { name: 'Перешифровать ключ новым паролем' }).click();
  await waitVault(bob);
  assert((await itemNames(bob)).some((t) => t.includes('DB prod')), 'bob keeps access after rewrap');
  log('bob: password reset → re-wrapped key with old password, access kept');

  // 11. Password reset again and old one forgotten → admin recovery
  await setAdPassword('bob', 'new-pass-2');
  await bob.getByRole('button', { name: 'Выйти' }).click();
  await login(bob, 'bob', 'new-pass-2');
  await bob.getByText('Пароль не подходит к ключу').waitFor();
  await bob.getByRole('button', { name: 'Не помню' }).click();
  await bob.getByRole('button', { name: 'Отправить запрос на восстановление' }).click();
  await bob.getByText('Запрос на восстановление доступа отправлен').waitFor();
  log('bob: forgot old password → recovery request sent');

  await alice.getByRole('button', { name: 'Администрирование' }).click();
  await alice.getByRole('button', { name: 'Восстановление доступа' }).click();
  await alice.locator('.panel input[type=file]').setInputFiles(keyPath);
  await alice.getByLabel('Парольная фраза').fill('correct horse battery');
  await alice.getByRole('button', { name: 'Загрузить ключ' }).click();
  await alice.getByText('Ключ организации загружен:').waitFor();
  await alice.locator('tr', { hasText: 'bob' }).getByRole('button', { name: 'Одобрить' }).click();
  await alice.getByText('Нет ожидающих запросов').waitFor();
  log('alice (admin): loaded org key file, approved bob\'s request');

  await bob.getByLabel('Пароль').fill('new-pass-2');
  await bob.getByRole('button', { name: 'Разблокировать' }).click();
  await waitVault(bob);
  await openItem(bob, 'DB prod');
  assert((await revealPassword(bob)) === 'Rotated-2026!', 'bob decrypts after recovery');
  log('bob: recovered key from escrow, decrypts secrets with new password');

  // 12. Revocation: remove devops group; bob loses access, carol keeps
  await alice.getByRole('button', { name: 'Хранилище' }).click();
  await waitVault(alice);
  await share(alice, 'DB prod', [], ['devops']);
  await reloadVault(bob);
  assert(!(await itemNames(bob)).some((t) => t.includes('DB prod')), 'bob lost access');
  const gone = await api(bob, 'GET', `/api/secrets/${bobSecretId}`);
  assert(gone.status === 404, 'bob GET → 404 after revoke');
  await reloadVault(carol);
  assert((await itemNames(carol)).some((t) => t.includes('DB prod')), 'carol keeps access');
  log('alice: revoked devops → bob gets 404 (key rotated), carol still has access');

  // 14. Non-admin cannot reach admin API; CSRF
  const adm = await api(bob, 'GET', '/api/admin/users');
  assert(adm.status === 403, 'bob admin api 403');
  const csrf = await api(bob, 'POST', '/api/secrets', { data: 'x', access: [] }, { 'Content-Type': 'application/json' });
  assert(csrf.status === 403, 'CSRF header required');
  log('authz: non-admin → 403 on admin API; missing CSRF header → 403');

  await alice.getByRole('button', { name: 'Хранилище' }).click();
  await waitVault(alice);
  await openItem(alice, 'DB prod');
  await alice.screenshot({ path: path.join(OUT, 'vault.png') });
  console.log(`\nALL E2E CHECKS PASSED (screenshots in ${OUT})`);
} catch (e) {
  console.error('\nE2E FAILED:', e.message);
  for (const [n, { page }] of Object.entries(contexts)) await page.screenshot({ path: path.join(OUT, `fail-${n}.png`) }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
