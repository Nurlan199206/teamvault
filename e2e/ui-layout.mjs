// End-to-end test of the vault layout against the dev server: resizable detail panel
// and the right-click menu (copy, edit, share, new, delete). Run like e2e.mjs: node e2e/ui-layout.mjs
import { chromium } from 'playwright';
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };
const b = await chromium.launch();
const ctx = await b.newContext({ locale: 'ru-RU', viewport: { width: 1400, height: 800 } });
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
const p = await ctx.newPage();
p.setDefaultTimeout(15000);
const errs = []; p.on('pageerror', (e) => errs.push(e.message));
p.on('dialog', (d) => d.accept());
await p.goto(BASE);
await p.getByLabel('Логин').fill('alice'); await p.getByLabel('Пароль').fill('pass');
await p.getByRole('button', { name: 'Войти' }).click();
await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
const w = async () => Math.round((await p.locator('section.detail').boundingBox()).width);
const s = p.locator('.splitter');
const newItem = async (name, user, pw, url) => {
  await p.getByRole('button', { name: 'Новая запись', exact: true }).click();
  const md = p.locator('.modal');
  await md.getByLabel('Название').fill(name); await md.getByLabel('Логин').fill(user); await md.locator('input.mono').fill(pw);
  if (url) await md.getByLabel('URL').fill(url);
  await md.getByRole('button', { name: 'Сохранить' }).click(); await md.waitFor({ state: 'detached' });
};
await newItem('layout-item', 'u', 'p');
assert(await p.locator('section.detail').count(), 'a new item opens in the panel');
await p.locator('ul.items').click({ position: { x: 300, y: 400 } });
// Nothing selected: no detail panel, the list takes the space.
assert(!(await p.locator('section.detail').count()) && !(await s.count()), 'no panel without selection');
const listFull = Math.round((await p.locator('section.list').boundingBox()).width);
await p.locator('.items li', { hasText: 'layout-item' }).click();
const w0 = await w();
const box = await s.boundingBox();
await p.mouse.move(box.x + 3, box.y + 200); await p.mouse.down();
await p.mouse.move(box.x - 250, box.y + 200, { steps: 10 }); await p.mouse.up();
const w1 = await w();
assert(w1 - w0 > 200, `drag widened panel ${w0} -> ${w1}`);
await p.reload(); // the vault stays open after a reload
await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
await p.locator('.items li', { hasText: 'layout-item' }).click();
assert(await w() === w1, 'width persisted after reload: ' + await w());
let bx = await s.boundingBox();
await p.mouse.move(bx.x + 3, 300); await p.mouse.down(); await p.mouse.move(bx.x + 3000, 300, { steps: 5 }); await p.mouse.up();
assert(await w() === 320, 'min clamp 320: ' + await w());
bx = await s.boundingBox();
await p.mouse.move(bx.x + 3, 300); await p.mouse.down(); await p.mouse.move(0, 300, { steps: 5 }); await p.mouse.up();
const listW = Math.round((await p.locator('section.list').boundingBox()).width);
assert(listW >= 259, 'list keeps min width: ' + listW);
await s.dblclick(); assert(await w() === 480, 'dblclick reset: ' + await w());
await s.focus(); await p.keyboard.press('ArrowLeft'); assert(await w() === 500, 'arrow key: ' + await w());
await p.setViewportSize({ width: 800, height: 800 }); assert(!(await s.isVisible()), 'splitter hidden on narrow screens');
await p.setViewportSize({ width: 1400, height: 800 });
await p.waitForFunction(() => Math.round(document.querySelector('section.detail').getBoundingClientRect().width) === 500, null, { timeout: 3000 })
  .catch(() => {});
assert(await w() === 500, 'width restored after the window was narrowed and widened again: ' + await w());
// Closing the panel: click on empty space, Esc, the close button. Esc in the search box does not close it.
await p.locator('ul.items').click({ position: { x: 300, y: 400 } });
assert(!(await p.locator('section.detail').count()), 'empty click closes the panel');
assert(Math.round((await p.locator('section.list').boundingBox()).width) === listFull, 'list expands back');
await p.locator('.items li', { hasText: 'layout-item' }).click();
assert(await w() === 500, 'panel reopens with remembered width: ' + await w());
await p.keyboard.press('Escape');
assert(!(await p.locator('section.detail').count()), 'Esc closes the panel');
await p.locator('.items li', { hasText: 'layout-item' }).click();
await p.getByPlaceholder('Поиск по названию, логину, URL…').click();
await p.keyboard.press('Escape');
assert(await p.locator('section.detail').count(), 'Esc in search keeps the panel');
await p.getByTitle('Закрыть (Esc)').click();
assert(!(await p.locator('section.detail').count()), 'close button closes the panel');
// Clicks outside the panel close it too, even when the list has no free space.
for (const [what, target] of [
  ['sidebar', p.locator('.side-item', { hasText: 'Все записи' })],
  ['top tab', p.getByRole('button', { name: 'Хранилище' })],
  ['top bar', p.locator('.topbar .brand')],
]) {
  await p.locator('.items li', { hasText: 'layout-item' }).click();
  assert(await p.locator('section.detail').count(), 'panel open before ' + what);
  await target.click();
  assert(!(await p.locator('section.detail').count()), 'click on ' + what + ' closes the panel');
}
await p.locator('.items li', { hasText: 'layout-item' }).click();
await p.getByTitle('Обновить').click();
assert(await p.locator('section.detail').count(), 'refresh keeps the panel');
await p.locator('section.detail h2').click();
assert(await p.locator('section.detail').count(), 'click inside the panel keeps it');
await p.getByRole('button', { name: 'Администрирование' }).click();
await p.getByRole('button', { name: 'Хранилище' }).click();
await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
assert(!(await p.locator('section.detail').count()), 'switching to admin and back: panel closed');
console.log('clicks on sidebar / top tabs / top bar close the panel; refresh and the panel itself keep it');
console.log('panel closes on empty click / Esc / ✕, list expands; reopens with remembered width');
await p.locator('.items li', { hasText: 'layout-item' }).click();
console.log(`splitter OK: ${w0} -> drag ${w1}, persisted, clamps 320/list ${listW}, reset 480, keys, hidden on mobile`);

// context menu on empty list: only "new"
await p.locator('ul.items').click({ button: 'right', position: { x: 300, y: 400 } });
let labels = await p.locator('.ctx-menu button').allInnerTexts();
assert(labels.length === 1 && labels[0].includes('Новая запись'), 'empty-area menu: ' + labels);
await p.locator('.ctx-menu button', { hasText: 'Новая запись' }).click();
const m = p.locator('.modal');
await m.getByLabel('Название').fill('ctx-test'); await m.getByLabel('Логин').fill('root'); await m.locator('input.mono').fill('Pa55-ctx');
await m.getByLabel('URL').fill('https://example.local');
await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
console.log('menu on empty area -> "Новая запись" -> created ctx-test');

const item = p.locator('.items li', { hasText: 'ctx-test' });
await item.click({ button: 'right' });
labels = (await p.locator('.ctx-menu button').allInnerTexts()).map((t) => t.trim());
console.log('item menu:', labels.join(' | '));
for (const l of ['Копировать логин', 'Копировать пароль', 'Копировать URL', 'Изменить', 'Поделиться', 'Новая запись', 'Удалить']) assert(labels.includes(l), 'menu has ' + l);
await p.keyboard.press('Escape'); assert(!(await p.locator('.ctx-menu').count()), 'Esc closes');

await item.click({ button: 'right' }); await p.locator('.ctx-menu button', { hasText: 'Копировать пароль' }).click();
assert(await p.evaluate(() => navigator.clipboard.readText()) === 'Pa55-ctx', 'password copied');
await item.click({ button: 'right' }); await p.mouse.click(5, 5); assert(!(await p.locator('.ctx-menu').count()), 'outside click closes');
console.log('copy password via menu OK; Esc / outside click close the menu');

await item.click({ button: 'right' }); await p.locator('.ctx-menu button', { hasText: 'Изменить' }).click();
await m.getByLabel('Название').fill('ctx-test-2'); await m.getByRole('button', { name: 'Сохранить' }).click(); await m.waitFor({ state: 'detached' });
await p.locator('.items li', { hasText: 'ctx-test-2' }).waitFor();
console.log('edit via menu OK');

// menu at the window corner stays inside
await p.locator('.items li', { hasText: 'ctx-test-2' }).click({ button: 'right' });
await p.keyboard.press('Escape');
await p.locator('.items li', { hasText: 'ctx-test-2' }).dispatchEvent('contextmenu', { clientX: 1395, clientY: 795, bubbles: true });
const mb = await p.locator('.ctx-menu').boundingBox();
assert(mb.x + mb.width <= 1400 && mb.y + mb.height <= 800, 'menu clamped into viewport ' + JSON.stringify(mb));
await p.keyboard.press('Escape');

await p.locator('.items li', { hasText: 'ctx-test-2' }).click({ button: 'right' });
await p.locator('.ctx-menu button', { hasText: 'Удалить' }).click();
await p.locator('.items li', { hasText: 'ctx-test-2' }).waitFor({ state: 'detached' });
console.log('delete via menu OK; menu stays inside the window at the corner');

// Left sidebar: drag its right edge; the width survives a reload; min clamp; double click resets.
await p.keyboard.press('Escape');
const sw = async () => Math.round((await p.locator('aside.sidebar').boundingBox()).width);
const ss = p.locator('.side-splitter');
assert(await sw() === 240, 'sidebar default 240: ' + await sw());
let sb = await ss.boundingBox();
await p.mouse.move(sb.x + 3, 400); await p.mouse.down(); await p.mouse.move(sb.x + 3 + 120, 400, { steps: 8 }); await p.mouse.up();
assert(Math.abs(await sw() - 360) <= 2, 'sidebar widened to ~360: ' + await sw());
await p.reload();
await p.getByRole('button', { name: 'Новая запись', exact: true }).waitFor();
assert(Math.abs(await sw() - 360) <= 2, 'sidebar width kept after reload: ' + await sw());
sb = await ss.boundingBox();
await p.mouse.move(sb.x + 3, 400); await p.mouse.down(); await p.mouse.move(10, 400, { steps: 5 }); await p.mouse.up();
assert(await sw() === 180, 'sidebar min 180: ' + await sw());
await ss.focus(); await p.keyboard.press('ArrowRight');
assert(await sw() === 200, 'arrow key widens by 20: ' + await sw());
await ss.dblclick();
assert(await sw() === 240, 'double click resets to 240: ' + await sw());
// With the detail panel open the list keeps its minimum width even with a wide sidebar.
await p.locator('.items li').first().click();
sb = await ss.boundingBox();
await p.mouse.move(sb.x + 3, 400); await p.mouse.down(); await p.mouse.move(1300, 400, { steps: 5 }); await p.mouse.up();
const lw = Math.round((await p.locator('section.list').boundingBox()).width);
assert(lw >= 259 && await sw() <= 520, `list keeps min width (${lw}), sidebar max 520 (${await sw()})`);
console.log('sidebar resizes by drag / arrows, keeps its width after reload, double click resets');

assert(errs.length === 0, 'page errors ' + errs);
console.log('ALL OK');
await b.close();
