// KeePass import and export. Everything happens in the browser; the server only ever
// sees encrypted data.
//
// Supported:
//   * KeePass 2.x XML export (KeePass: File → Export → KeePass XML; KeePassXC: Database → Export → XML)
//   * .kdbx (KDBX 3.1 / 4.x, AES/ChaCha20, AES-KDF/Argon2) with password and/or key file

import { t } from './i18n';

const FIELD_MAP = { Title: 'name', UserName: 'username', Password: 'password', URL: 'url', Notes: 'notes' };

function makeEntry(fields, path) {
  const e = { name: '', username: '', password: '', url: '', notes: '', folder: path.join(' / ') };
  const extra = [];
  for (const [k, v] of fields) {
    if (FIELD_MAP[k]) e[FIELD_MAP[k]] = v;
    else if (v) extra.push(`${k}: ${v}`);
  }
  if (extra.length) e.notes = [e.notes, ...extra].filter(Boolean).join('\n');
  if (!e.name) e.name = e.url || e.username || t('(без названия)');
  return e;
}

function childByTag(el, tag) {
  for (const c of el.children) if (c.tagName === tag) return c;
  return null;
}

export function parseKeePassXML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error(t('Файл не является корректным XML'));
  const file = doc.documentElement;
  if (!file || file.tagName !== 'KeePassFile') throw new Error(t('Это не экспорт KeePass XML'));
  const root = childByTag(file, 'Root');
  if (!root) throw new Error(t('В файле нет раздела Root'));
  const meta = childByTag(file, 'Meta');
  const recycle = meta && childByTag(meta, 'RecycleBinUUID')?.textContent?.trim();
  const entries = [];

  const walk = (group, path) => {
    const uuid = childByTag(group, 'UUID')?.textContent?.trim();
    if (recycle && uuid && uuid === recycle && recycle !== 'AAAAAAAAAAAAAAAAAAAAAA==') return;
    for (const el of group.children) {
      if (el.tagName === 'Entry') {
        const fields = [];
        for (const s of el.children) {
          if (s.tagName !== 'String') continue; // skips <History> and binaries
          fields.push([childByTag(s, 'Key')?.textContent ?? '', childByTag(s, 'Value')?.textContent ?? '']);
        }
        entries.push(makeEntry(fields, path));
      } else if (el.tagName === 'Group') {
        walk(el, [...path, childByTag(el, 'Name')?.textContent ?? '']);
      }
    }
  };
  // The top-level group is the database root; its name is not used as a folder.
  for (const g of root.children) if (g.tagName === 'Group') walk(g, []);
  return entries;
}

/** Loads kdbxweb with an Argon2 implementation (KDBX 4 needs it). */
async function loadKdbxweb() {
  const [kdbxweb, hashwasm] = await Promise.all([import('kdbxweb'), import('hash-wasm')]);
  kdbxweb.CryptoEngine.setArgon2Impl(async (pw, salt, memory, iterations, length, parallelism, type) => {
    const opts = {
      password: new Uint8Array(pw), salt: new Uint8Array(salt), parallelism, iterations,
      memorySize: memory, hashLength: length, outputType: 'binary',
    };
    const out = type === 2 ? await hashwasm.argon2id(opts) : await hashwasm.argon2d(opts);
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  });
  return kdbxweb;
}

export async function parseKdbx(buffer, password, keyFile) {
  const kdbxweb = await loadKdbxweb();
  const creds = new kdbxweb.Credentials(
    password ? kdbxweb.ProtectedValue.fromString(password) : null,
    keyFile || null,
  );
  let db;
  try {
    db = await kdbxweb.Kdbx.load(buffer, creds);
  } catch (e) {
    if (String(e?.code || e?.message).includes('InvalidKey')) throw new Error(t('Неверный пароль или ключевой файл'));
    throw new Error(t('Не удалось открыть базу: {error}', { error: e?.message || e }));
  }
  const recycle = db.meta.recycleBinEnabled !== false ? db.meta.recycleBinUuid : null;
  const text = (v) => (v == null ? '' : typeof v === 'string' ? v : v.getText ? v.getText() : String(v));
  const entries = [];
  const walk = (group, path) => {
    if (recycle && group.uuid && !recycle.empty && group.uuid.equals(recycle)) return;
    for (const e of group.entries) {
      entries.push(makeEntry([...e.fields.entries()].map(([k, v]) => [k, text(v)]), path));
    }
    for (const g of group.groups) walk(g, [...path, g.name || '']);
  };
  walk(db.getDefaultGroup(), []);
  return entries;
}

// ---------- export ----------
// entries: [{ name, username, password, url, notes, folder }] (folder: "A / B / C")

const splitFolder = (f) => (f || '').split(' / ').map((x) => x.trim()).filter(Boolean);

/** KeePass .kdbx (KDBX 4, AES-256, Argon2id 64 MiB) protected with a password. Returns an ArrayBuffer. */
export async function buildKdbx(entries, password, dbName = 'TeamVault') {
  const kdbxweb = await loadKdbxweb();
  const db = kdbxweb.Kdbx.create(new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(password)), dbName);
  db.setKdf(kdbxweb.Consts.KdfId.Argon2id);
  const T = kdbxweb.VarDictionary.ValueType;
  const kdf = db.header.kdfParameters;
  kdf.set('M', T.UInt64, kdbxweb.Int64.from(64 * 1024 * 1024)); // memory: 64 MiB
  kdf.set('I', T.UInt64, kdbxweb.Int64.from(3)); // iterations
  kdf.set('P', T.UInt32, 2); // parallelism
  const root = db.getDefaultGroup();
  const groups = new Map([['', root]]);
  const groupFor = (folder) => {
    let path = '';
    let g = root;
    for (const part of splitFolder(folder)) {
      path = path ? `${path} / ${part}` : part;
      if (!groups.has(path)) groups.set(path, db.createGroup(g, part));
      g = groups.get(path);
    }
    return g;
  };
  for (const e of entries) {
    const en = db.createEntry(groupFor(e.folder));
    en.fields.set('Title', e.name || '');
    en.fields.set('UserName', e.username || '');
    en.fields.set('Password', kdbxweb.ProtectedValue.fromString(e.password || ''));
    en.fields.set('URL', e.url || '');
    en.fields.set('Notes', e.notes || '');
  }
  return db.save();
}

const xmlEsc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch])
  // characters XML 1.0 does not allow
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** KeePass 2 XML (unencrypted). TeamVault, KeePass and KeePassXC can import it. */
export function buildKeePassXML(entries, dbName = 'TeamVault') {
  const tree = { groups: new Map(), entries: [] };
  for (const e of entries) {
    let node = tree;
    for (const part of splitFolder(e.folder)) {
      if (!node.groups.has(part)) node.groups.set(part, { groups: new Map(), entries: [] });
      node = node.groups.get(part);
    }
    node.entries.push(e);
  }
  const str = (k, v, prot) => `<String><Key>${k}</Key><Value${prot ? ' ProtectInMemory="True"' : ''}>${xmlEsc(v)}</Value></String>`;
  const out = [];
  const group = (name, node, depth) => {
    const pad = '  '.repeat(depth);
    out.push(`${pad}<Group><Name>${xmlEsc(name)}</Name>`);
    for (const e of node.entries) {
      out.push(`${pad}  <Entry>${str('Title', e.name)}${str('UserName', e.username)}${str('Password', e.password, true)}${str('URL', e.url)}${str('Notes', e.notes)}</Entry>`);
    }
    for (const [n, child] of node.groups) group(n, child, depth + 1);
    out.push(`${pad}</Group>`);
  };
  group(dbName, tree, 2);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<KeePassFile>
  <Meta><Generator>TeamVault</Generator><DatabaseName>${xmlEsc(dbName)}</DatabaseName></Meta>
  <Root>
${out.join('\n')}
  </Root>
</KeePassFile>
`;
}

/** CSV (unencrypted), KeePassXC column names; with a BOM so Excel reads UTF-8. */
export function buildCSV(entries) {
  // Values are written as is (no "'" before =, +, - or @): a password like "-Abc1" must stay exact.
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Group', 'Title', 'Username', 'Password', 'URL', 'Notes'].map(cell).join(',')];
  for (const e of entries) rows.push([e.folder, e.name, e.username, e.password, e.url, e.notes].map(cell).join(','));
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}
