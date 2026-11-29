// End-to-end test of the export: .kdbx with a password, KeePass XML and CSV without one.
// Round trip: what is exported is imported back and compared. Run like e2e.mjs: node e2e/export.mjs
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'teamvault-export-'));
let step = 0;
const log = (m) => console.log(`[${++step}] ${m}`);
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const browser = await chromium.launch();
const errors = [];
async function page(name) {
  const p = await (await browser.newContext({ locale: 'ru-RU', viewport: { width: 1400, height: 900 }, acceptDownloads: true })).newPage();
  p.setDefaultTimeout(30000);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await p.goto(BASE);
  await p.getByLabel('Логин').fill(name); await p.getByLabel('Пароль').fill('pass');
  await p.getByRole('button', { name: 'Войти' }).click();
  await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
  return p;
}
async function create(p, d) {
  await p.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const m = p.locator('.modal');
  await m.getByLabel('Название').fill(d.name); await m.getByLabel('Логин').fill(d.username || '');
  await m.locator('input.mono').fill(d.password); await m.getByLabel('URL').fill(d.url || '');
  await m.getByLabel('Папка').fill(d.folder || ''); await m.getByLabel('Заметки').fill(d.notes || '');
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
}
async function exportFile(p, format, { password, folderOnly, onlyMine } = {}) {
  await p.getByRole('button', { name: 'Экспорт', exact: true }).click();
  const m = p.locator('.modal');
  if (folderOnly) await m.getByLabel(/Только папку/).check();
  if (onlyMine) await m.getByLabel('Только записи, где я владелец').check();
  await m.getByLabel(format).check();
  if (password) {
    await m.getByLabel(/^Пароль для файла/).fill(password);
    await m.getByLabel('Повторите пароль').fill(password);
  }
  const btn = m.getByRole('button', { name: /^Скачать/ });
  const label = await btn.innerText();
  const [dl] = await Promise.all([p.waitForEvent('download'), btn.click()]);
  const file = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(file);
  await m.getByText('Экспорт готов').waitFor();
  await m.locator('.modal-foot').getByRole('button', { name: 'Закрыть' }).click();
  return { file, label };
}
async function importFile(p, file, { password, prefix }) {
  await p.getByRole('button', { name: 'Импорт', exact: true }).click();
  const m = p.locator('.modal');
  await m.locator('input[type=file]').first().setInputFiles(file);
  if (password) await m.getByLabel(/Мастер-пароль/).fill(password);
  await m.getByRole('button', { name: 'Далее' }).click();
  await m.getByText('Найдено записей:').waitFor();
  const found = Number((await m.getByText('Найдено записей:').innerText()).match(/\d+/)[0]);
  await m.getByLabel(/Поместить в папку/).fill(prefix);
  await m.getByRole('button', { name: /Импортировать/ }).click();
  await m.waitFor({ state: 'detached' });
  return found;
}
const ITEMS = [
  { name: 'pg-main', username: 'postgres', password: '-starts with dash "q" <tag> & ок', url: 'https://db.local', folder: 'Infra / DB', notes: 'line 1\nline 2, with "quotes"' },
  { name: 'web', username: 'root', password: '=SUM(A1)', url: '', folder: 'Infra', notes: '' },
  { name: 'mail', username: 'info', password: 'Пароль№1', url: 'https://mail.local', folder: 'Office', notes: 'кириллица' },
  { name: 'loose', username: '', password: 'p', url: '', folder: '', notes: '' },
];
const detail = async (p, name, folder) => {
  await p.locator('.side-item', { hasText: 'Все записи' }).click();
  const li = p.locator('.items li', { has: p.locator('.item-name', { hasText: new RegExp(`^${name}$`) }) })
    .filter({ has: p.locator('.folder-tag', { hasText: new RegExp(`^${folder.replace(/[/]/g, '\\/')}$`) }) });
  await li.click();
  const f = p.locator('.fields');
  if (await f.getByTitle('Показать').count()) await f.getByTitle('Показать').click();
  return f.locator('.value.mono').innerText();
};

try {
  const alice = await page('alice');
  for (const it of ITEMS) await create(alice, it);
  log('alice: 4 items with tricky characters in 3 folders');

  // .kdbx with a password, round trip
  const kdbx = await exportFile(alice, 'KeePass (.kdbx) с паролем', { password: 'export-pass-1' });
  assert(kdbx.label === 'Скачать 4 записи', kdbx.label);
  assert(kdbx.file.endsWith('.kdbx') && fs.readFileSync(kdbx.file).subarray(0, 4).toString('hex') === '03d9a29a', 'kdbx signature');
  assert(!fs.readFileSync(kdbx.file).includes(Buffer.from('postgres')), 'kdbx content is encrypted');
  // wrong password is refused
  await alice.getByRole('button', { name: 'Импорт', exact: true }).click();
  let m = alice.locator('.modal');
  await m.locator('input[type=file]').first().setInputFiles(kdbx.file);
  await m.getByLabel(/Мастер-пароль/).fill('wrong');
  await m.getByRole('button', { name: 'Далее' }).click();
  await m.getByText('Неверный пароль').waitFor();
  await m.getByRole('button', { name: 'Отмена' }).click().catch(() => alice.keyboard.press('Escape'));
  await m.waitFor({ state: 'detached' });
  assert(await importFile(alice, kdbx.file, { password: 'export-pass-1', prefix: 'FromKdbx' }) === 4, 'kdbx has 4');
  assert(await detail(alice, 'pg-main', 'FromKdbx / Infra / DB') === ITEMS[0].password, 'kdbx password exact');
  log('.kdbx: encrypted, wrong password refused, imported back with folders and exact passwords');

  // KeePass XML without a password, round trip
  const xml = await exportFile(alice, 'KeePass XML без пароля');
  const xtext = fs.readFileSync(xml.file, 'utf8');
  assert(xtext.includes('&lt;tag&gt; &amp; ок') && xtext.includes('<KeePassFile>'), 'xml escaped');
  assert(await importFile(alice, xml.file, { prefix: 'FromXml' }) === 8, 'xml has the 8 items now in the vault');
  assert(await detail(alice, 'web', 'FromXml / Infra') === '=SUM(A1)', 'xml password exact');
  log('KeePass XML: unencrypted, escaped, imported back');

  // CSV of one folder only
  await alice.locator('.side-item', { hasText: 'Все записи' }).click();
  const infra = alice.locator('.folder-row', { has: alice.locator('.side-label', { hasText: /^Infra$/ }) }).locator('.side-item');
  await infra.click();
  const csv = await exportFile(alice, 'CSV без пароля', { folderOnly: true });
  assert(csv.label === 'Скачать 2 записи', 'folder scope: ' + csv.label);
  const ctext = fs.readFileSync(csv.file, 'utf8');
  assert(ctext.startsWith('﻿"Group","Title","Username","Password","URL","Notes"\r\n'), 'csv header with BOM');
  assert(ctext.includes('"Infra / DB","pg-main","postgres","-starts with dash ""q"" <tag> & ок"'), 'csv quoting, value kept as is');
  assert(ctext.includes('"line 1\nline 2, with ""quotes"""'), 'multi-line notes');
  assert(ctext.includes('"Infra","web","root","=SUM(A1)"'), 'formula-like password kept exact');
  log('CSV of folder Infra only: 2 rows, BOM, quoting, exact values');

  // A read-only recipient: "only mine" leaves nothing to export.
  const bob = await page('bob'); // a user can be picked once they have logged in (keys created)
  await alice.locator('.side-item', { hasText: 'Все записи' }).click();
  await alice.locator('.items li', { hasText: 'mail' }).first().click();
  await alice.locator('.detail').getByRole('button', { name: 'Поделиться' }).click();
  m = alice.locator('.modal');
  await m.getByPlaceholder('Добавить пользователя или группу…').fill('Bob Builder');
  await m.locator('.suggest button', { hasText: 'Bob Builder' }).first().click();
  await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
  await bob.getByTitle('Обновить').click();
  await bob.locator('.items li', { hasText: 'mail' }).waitFor();
  await bob.getByRole('button', { name: 'Экспорт', exact: true }).click();
  m = bob.locator('.modal');
  await m.getByRole('button', { name: 'Скачать 1 запись' }).waitFor();
  await m.getByLabel('Только записи, где я владелец').check();
  await m.getByRole('button', { name: 'Скачать 0 записей' }).waitFor();
  assert(await m.getByRole('button', { name: 'Скачать 0 записей' }).isDisabled(), 'nothing to export');
  await m.getByLabel('KeePass (.kdbx) с паролем').check();
  await m.getByLabel('Только записи, где я владелец').uncheck();
  await m.getByLabel(/^Пароль для файла/).fill('short');
  assert(await m.getByRole('button', { name: /^Скачать/ }).isDisabled(), 'short kdbx password refused');
  log('bob: shared item exportable; "only mine" -> 0; short .kdbx password refused');

  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  console.log('ALL OK');
} catch (e) {
  console.error('FAILED:', e.message, errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  fs.rmSync(OUT, { recursive: true, force: true });
}
