// Client-side key management and vault operations.
import { api } from './api';
import { t } from './i18n';
import * as c from './crypto';

export const PERM = { READ: 1, UPDATE: 2, OWNER: 3 };
const PERM_LABEL = { 1: 'Чтение', 2: 'Редактирование', 3: 'Владелец' };
export const permLabel = (p) => t(PERM_LABEL[p]);

/** The private key could not be decrypted with the given password (password reset by an admin?). */
export class KeyPasswordMismatch extends Error {}

const state = {
  me: null,
  privateKey: null, // non-extractable CryptoKey
  groupKeys: new Map(), // groupId -> CryptoKey
};

export const getMe = () => state.me;
export const isUnlocked = () => !!state.privateKey;

/** Drops the keys from memory and from this tab's reload storage. The returned promise can be ignored. */
export function lock() {
  state.privateKey = null;
  state.groupKeys = new Map();
  c.clearKeyCaches();
  return forgetSessionKey();
}

// ---------- keeping the vault open across page reloads ----------
//
// The private key is a non-extractable CryptoKey: JavaScript can use it but can never read its bytes.
// Such a key can be put into IndexedDB as is, so a reload restores it without the password.
// The IndexedDB entry is bound to this tab by a random id in sessionStorage: it survives a reload
// (F5), but a new tab or a restarted browser asks for the password again. Locking, logging out,
// idle auto-lock and an expired server session delete it. While the vault is open the entry is
// refreshed every minute; an entry not refreshed for KEEP_MS (the tab was closed) is not accepted
// and is deleted the next time the app starts, so a closed tab's key does not stay on disk for long.

const DB_NAME = 'teamvault';
const DB_STORE = 'session-keys';
const TAB_KEY = 'teamvault.tab';
const KEEP_MS = 15 * 60 * 1000; // same as the idle auto-lock
const HEARTBEAT_MS = 60 * 1000;
let heartbeat = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(DB_STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function idb(mode, fn) {
  const db = await openDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, mode);
      const req = fn(tx.objectStore(DB_STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function tabId(create) {
  let id = sessionStorage.getItem(TAB_KEY);
  if (!id && create) {
    id = c.b64(c.randomBytes(18)).replace(/[+/=]/g, '');
    sessionStorage.setItem(TAB_KEY, id);
  }
  return id;
}

async function putSessionKey(id) {
  const { user, keys } = state.me;
  await idb('readwrite', (st) => st.put({ userId: user.id, publicKey: keys.public_key, privateKey: state.privateKey, at: Date.now() }, id));
}

function startHeartbeat() {
  clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    const id = tabId(false);
    if (id && state.privateKey) putSessionKey(id).catch(() => {});
  }, HEARTBEAT_MS);
}

async function rememberSessionKey() {
  try {
    await putSessionKey(tabId(true));
    startHeartbeat();
  } catch (e) {
    console.warn('cannot keep the key across reloads', e);
  }
}

function forgetSessionKey() {
  clearInterval(heartbeat);
  heartbeat = null;
  const id = tabId(false);
  if (!id) return Promise.resolve();
  sessionStorage.removeItem(TAB_KEY);
  return idb('readwrite', (st) => st.delete(id)).catch(() => {});
}

/** Drops entries of closed tabs: they are no longer refreshed. */
async function pruneSessionKeys() {
  const cutoff = Date.now() - KEEP_MS;
  await idb('readwrite', (st) => {
    const r = st.openCursor();
    r.onsuccess = () => {
      const cur = r.result;
      if (!cur) return;
      if (!(cur.value?.at > cutoff)) cur.delete();
      cur.continue();
    };
    return r;
  });
}

/**
 * After a page reload: reopens the vault with the key kept for this tab, without the password.
 * Returns true if the vault is open.
 */
export async function resume(me) {
  await pruneSessionKeys().catch(() => {});
  const id = tabId(false);
  if (!id) return false;
  if (!me?.keys || me.user.must_change_password || me.recovery?.status === 'approved') {
    await forgetSessionKey();
    return false;
  }
  try {
    const saved = await idb('readonly', (st) => st.get(id));
    if (!saved || saved.userId !== me.user.id || saved.publicKey !== me.keys.public_key
      || !(saved.at > Date.now() - KEEP_MS)) {
      await forgetSessionKey();
      return false;
    }
    // Make sure the key still belongs to this account.
    const probe = c.randomBytes(16);
    const back = await c.unseal(saved.privateKey, await c.seal(me.keys.public_key, probe));
    if (c.b64(back) !== c.b64(probe)) throw new Error('key mismatch');
    state.me = me;
    state.privateKey = saved.privateKey;
    await putSessionKey(id);
    startHeartbeat();
    await refreshGroupKeys();
    return true;
  } catch (e) {
    console.warn('cannot resume the vault', e);
    state.privateKey = null;
    await forgetSessionKey();
    return false;
  }
}

async function verifyOrgKey(org) {
  if (!org.recovery_key_id) return false;
  if ((await c.keyId(org.recovery_public_key)) !== org.recovery_key_id) {
    throw new Error(t('Ключ восстановления организации не совпадает с отпечатком — обратитесь к администратору'));
  }
  return true;
}

async function verifyKeyPair(pkcs8, publicKeyB64) {
  const priv = await c.importPrivate(pkcs8);
  const probe = c.randomBytes(16);
  const back = await c.unseal(priv, await c.seal(publicKeyB64, probe));
  if (c.b64(back) !== c.b64(probe)) throw new Error(t('Восстановленный ключ не соответствует вашей учётной записи'));
}

async function wrapForPassword(pkcs8, password) {
  const salt = c.newSalt();
  const kek = await c.deriveKEK(password, salt, c.KDF_ITERATIONS);
  return { encrypted_private_key: await c.aesEncrypt(kek, pkcs8), kdf_salt: salt, kdf_iterations: c.KDF_ITERATIONS };
}

/** Activates a decrypted private key and runs background maintenance. */
async function activate(pkcs8) {
  state.privateKey = await c.importPrivate(pkcs8);
  const { org, keys } = state.me;
  if (org.recovery_key_id && keys.escrow_key_id !== org.recovery_key_id && (await verifyOrgKey(org))) {
    await api.updateEscrow(await c.seal(org.recovery_public_key, pkcs8), org.recovery_key_id);
    state.me = { ...state.me, keys: { ...keys, escrow_key_id: org.recovery_key_id } };
  }
  await rememberSessionKey();
  await refreshGroupKeys();
}

/** Decrypts my group keys and hands them to group members who don't have them yet. */
export async function refreshGroupKeys() {
  const sealed = await api.myGroupKeys();
  const map = new Map();
  const raw = new Map();
  for (const k of sealed) {
    try {
      const pkcs8 = await c.unseal(state.privateKey, k.sealed_private_key);
      raw.set(k.group_id, pkcs8);
      map.set(k.group_id, await c.importPrivate(pkcs8));
    } catch (e) {
      console.warn('cannot open group key', k.group_id, e);
    }
  }
  state.groupKeys = map;
  const pending = await api.pendingGrants();
  const byGroup = new Map();
  for (const p of pending) {
    if (!raw.has(p.group_id)) continue;
    if (!byGroup.has(p.group_id)) byGroup.set(p.group_id, []);
    byGroup.get(p.group_id).push(p);
  }
  for (const [gid, list] of byGroup) {
    const pkcs8 = raw.get(gid);
    const grants = await Promise.all(list.map(async (p) => ({
      user_id: p.user_id, sealed_private_key: await c.seal(p.public_key, pkcs8),
    })));
    try {
      await api.addGrants(gid, grants);
    } catch (e) {
      console.warn('group grant failed', gid, e);
    }
  }
}

/**
 * Unlocks the vault with the login password after login (or after a page reload).
 * Returns 'ready' or 'recovery_pending'. Throws KeyPasswordMismatch.
 */
export async function unlock(password, me) {
  state.me = me;
  if (me.keys && me.recovery?.status === 'approved') {
    await completeRecovery(password);
    return 'ready';
  }
  if (!me.keys) {
    await setupKeys(password, false);
    return 'ready';
  }
  let pkcs8;
  try {
    const kek = await c.deriveKEK(password, me.keys.kdf_salt, me.keys.kdf_iterations);
    pkcs8 = await c.aesDecrypt(kek, me.keys.encrypted_private_key);
  } catch {
    if (me.recovery?.status === 'pending') return 'recovery_pending';
    throw new KeyPasswordMismatch(t('Ключ не расшифровывается этим паролем'));
  }
  await activate(pkcs8);
  return 'ready';
}

/** First login (or reset): generate a key pair protected by the login password. */
export async function setupKeys(password, reset) {
  const kp = await c.generateKeyPair();
  const body = { public_key: kp.publicKeyB64, ...(await wrapForPassword(kp.pkcs8, password)), reset };
  const org = state.me.org;
  if (await verifyOrgKey(org)) {
    body.escrow = await c.seal(org.recovery_public_key, kp.pkcs8);
    body.escrow_key_id = org.recovery_key_id;
  }
  state.me = await api.setupKeys(body);
  state.privateKey = kp.privateKey;
  await rememberSessionKey();
  await refreshGroupKeys();
}

/** Password was reset and the user remembers the old one. */
export async function changePassword(oldPassword, newPassword) {
  const k = state.me.keys;
  let pkcs8;
  try {
    pkcs8 = await c.aesDecrypt(await c.deriveKEK(oldPassword, k.kdf_salt, k.kdf_iterations), k.encrypted_private_key);
  } catch {
    throw new Error(t('Старый пароль не подошёл'));
  }
  state.me = await api.rewrapKey(await wrapForPassword(pkcs8, newPassword));
  await activate(pkcs8);
}

/**
 * Changes a local account's login password. The private key is re-encrypted with the new password
 * in the same request. Right after an admin reset the key cannot be opened with the temporary
 * password: then (and only then) the password is changed alone and the key is fixed on next unlock.
 */
export async function changeAccountPassword(me, oldPassword, newPassword) {
  const body = { old_password: oldPassword, new_password: newPassword };
  if (me.keys) {
    try {
      const kek = await c.deriveKEK(oldPassword, me.keys.kdf_salt, me.keys.kdf_iterations);
      const pkcs8 = await c.aesDecrypt(kek, me.keys.encrypted_private_key);
      Object.assign(body, await wrapForPassword(pkcs8, newPassword));
    } catch {
      if (!me.user.must_change_password) throw new Error(t('Текущий пароль не подошёл'));
    }
  }
  const next = await api.changePassword(body);
  if (state.me) state.me = { ...state.me, ...next };
  return next;
}

/** Password was reset and the old one is forgotten: ask an admin to restore from escrow. */
export async function requestRecovery(password) {
  const eph = await c.generateKeyPair();
  const w = await wrapForPassword(eph.pkcs8, password);
  state.me = await api.requestRecovery({
    ephemeral_public_key: eph.publicKeyB64,
    ephemeral_private_enc: w.encrypted_private_key,
    kdf_salt: w.kdf_salt,
    kdf_iterations: w.kdf_iterations,
  });
}

async function completeRecovery(password) {
  const r = state.me.recovery;
  let ephPkcs8;
  try {
    ephPkcs8 = await c.aesDecrypt(await c.deriveKEK(password, r.kdf_salt, r.kdf_iterations), r.ephemeral_private_enc);
  } catch {
    throw new Error(t('Пароль не совпадает с тем, что был при запросе восстановления. Создайте запрос заново.'));
  }
  const pkcs8 = await c.unseal(await c.importPrivate(ephPkcs8), r.sealed_private_key);
  await verifyKeyPair(pkcs8, state.me.keys.public_key);
  state.me = await api.rewrapKey({ ...(await wrapForPassword(pkcs8, password)), recovery_id: r.id });
  await activate(pkcs8);
}

// ---------- secrets ----------

async function openDEK(item) {
  const uid = state.me.user.id;
  const mine = item.keys.find((k) => k.principal_type === 'user' && k.principal_id === uid);
  if (mine) {
    try {
      return await c.unseal(state.privateKey, mine.sealed_key);
    } catch { /* fall through to groups */ }
  }
  for (const k of item.keys) {
    const gk = k.principal_type === 'group' && state.groupKeys.get(k.principal_id);
    if (gk) {
      try {
        return await c.unseal(gk, k.sealed_key);
      } catch { /* try next */ }
    }
  }
  return null;
}

export async function decryptItem(raw) {
  const dek = await openDEK(raw);
  if (!dek) return { ...raw, locked: true, data: null };
  try {
    return { ...raw, dek, locked: false, data: await c.decryptData(dek, raw.data) };
  } catch {
    return { ...raw, locked: true, data: null };
  }
}

export async function loadSecrets() {
  const list = await api.secrets();
  return Promise.all(list.map(decryptItem));
}

/**
 * Brings an already decrypted list up to date with the server. Only new, changed (higher version)
 * and still-locked items are decrypted again; the rest are reused. Items that disappeared (deleted,
 * access revoked, removed from a group) are dropped.
 * Returns { items, changed: [ids changed by someone else], added, removed }.
 */
export async function syncSecrets(current) {
  await refreshGroupKeys(); // also hands group keys to members who are waiting for them
  const raw = await api.secrets();
  const byId = new Map(current.map((i) => [i.id, i]));
  const changed = [];
  let added = 0;
  const items = await Promise.all(raw.map(async (r) => {
    const cur = byId.get(r.id);
    if (!cur) { added++; return decryptItem(r); }
    if (cur.version > r.version) return cur; // our own newer save raced with this fetch
    if (cur.version === r.version && !cur.locked && cur.permission === r.permission) return cur;
    if (cur.version !== r.version) changed.push(r.id);
    return decryptItem(r);
  }));
  const ids = new Set(raw.map((r) => r.id));
  const removed = current.filter((i) => !ids.has(i.id)).length;
  return { items, changed, added, removed };
}

const clean = (d) => ({
  name: String(d.name || '').trim() || t('(без названия)'),
  username: d.username || '',
  password: d.password || '',
  url: d.url || '',
  notes: d.notes || '',
  folder: String(d.folder || '').trim(),
});

async function selfAccess(dek) {
  const me = state.me;
  return { principal_type: 'user', principal_id: me.user.id, permission: PERM.OWNER, sealed_key: await c.seal(me.keys.public_key, dek) };
}

const pkey = (e) => `${e.principal_type}:${e.principal_id}`;

/**
 * Who has access to a folder: the principals that can open every item of the folder (the folder exists
 * only inside the encrypted data, so it is derived from its items). A principal's permission is the
 * lowest it has across those items. If the folder has no items yet, its nearest parent folder is used.
 * `items` is the current decrypted list; `exceptId` leaves out the item being moved.
 * Returns [{principal_type, principal_id, permission}] without the current user.
 */
export async function folderAccess(items, folder, exceptId) {
  const meKey = `user:${state.me.user.id}`;
  for (let f = folder; f; f = f.includes(' / ') ? f.slice(0, f.lastIndexOf(' / ')) : '') {
    const list = folderItems(items, f, f !== folder).filter((i) => i.id !== exceptId);
    if (!list.length) continue;
    let common = null; // key -> entry
    const queue = [...list];
    const worker = async () => {
      for (let it = queue.shift(); it; it = queue.shift()) {
        if (common && common.size === 0) return; // nobody left in common: no need to look further
        const acc = await api.secretAccess(it.id);
        const here = new Map(acc.filter((a) => pkey(a) !== meKey).map((a) => [pkey(a), a]));
        if (!common) {
          common = new Map([...here].map(([k, a]) => [k, { principal_type: a.principal_type, principal_id: a.principal_id, permission: a.permission }]));
        } else {
          for (const [k, e] of common) {
            const a = here.get(k);
            if (!a) common.delete(k);
            else e.permission = Math.min(e.permission, a.permission);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));
    return [...(common?.values() || [])];
  }
  return [];
}

/** Seals a data key to each principal of an access list. */
async function sealAccess(entries, dek, ctx) {
  const { users, groups } = ctx;
  const access = [];
  for (const e of entries) {
    let pub;
    if (e.principal_type === 'user') {
      pub = users.find((u) => u.id === e.principal_id)?.public_key;
    } else {
      const g = groups.find((x) => x.id === e.principal_id);
      if (!g) throw new Error(t('Группа не найдена'));
      if (!g.public_key) g.public_key = await initGroupKey(g); // cached for the rest of the batch
      pub = g.public_key;
    }
    if (!pub) throw new Error(t('Нет открытого ключа получателя'));
    access.push({ ...e, sealed_key: await c.seal(pub, dek) });
  }
  return access;
}

/**
 * Creates an item. An item created in a folder that is shared with someone gets the same access as
 * the folder, so it shows up for them right away (live sync picks it up).
 * `items` is the current decrypted list (to find out the folder's access).
 * Returns the item with `inherited`: how many users/groups got access from the folder.
 */
export async function createSecret(data, items = []) {
  const dek = c.newDEK();
  const d = clean(data);
  let inherited = [];
  if (d.folder) {
    try {
      inherited = await folderAccess(items, d.folder);
    } catch (e) {
      console.warn('cannot read folder access', e);
    }
  }
  const self = await selfAccess(dek);
  let access = [self];
  if (inherited.length) {
    try {
      access = [self, ...(await sealAccess(inherited, dek, await loadPrincipals()))];
    } catch (e) {
      console.warn('cannot share with the folder', e);
      inherited = [];
    }
  }
  const raw = await api.createSecret(await c.encryptData(dek, d), access);
  return { ...raw, dek, locked: false, data: d, inherited: inherited.length };
}

/**
 * Saves an item. If the owner moves it into another folder that is shared, those who have access to
 * that folder get access to the item too (nobody loses access by a move).
 */
export async function updateSecret(item, data, items = []) {
  const d = clean(data);
  const raw = await api.updateSecret(item.id, await c.encryptData(item.dek, d), item.version);
  const saved = { ...raw, dek: item.dek, locked: false, data: d, inherited: 0 };
  if (!d.folder || d.folder === item.data?.folder || saved.permission !== PERM.OWNER) return saved;
  try {
    return await addAccess(saved, await folderAccess(items, d.folder, item.id));
  } catch (e) {
    console.warn('cannot share with the folder', e);
    return saved;
  }
}

/**
 * Adds principals to an item's access list (raising a permission if it is lower); nobody loses access.
 * Owner only. Returns the saved item with `inherited` = how many entries were added or raised.
 */
async function addAccess(item, want, ctx) {
  if (!want.length || item.permission !== PERM.OWNER) return item;
  const current = (await api.secretAccess(item.id))
    .map(({ principal_type, principal_id, permission }) => ({ principal_type, principal_id, permission }));
  const byKey = new Map(current.map((e) => [pkey(e), e]));
  let added = 0;
  for (const e of want) {
    const cur = byKey.get(pkey(e));
    if (!cur) { byKey.set(pkey(e), { ...e }); added++; } else if (cur.permission < e.permission) { cur.permission = e.permission; added++; }
  }
  if (!added) return item;
  const shared = await shareSecret(item, [...byKey.values()], ctx);
  return shared ? { ...shared, inherited: added } : item;
}

/** Creates a key pair for a group that has none yet, sealed to all members who have keys. */
async function initGroupKey(group) {
  const members = await api.groupMembers(group.id);
  if (!members.length) throw new Error(t('В группе «{name}» ещё никто не входил в TeamVault — ей нельзя выдать доступ', { name: group.name }));
  const kp = await c.generateKeyPair();
  const grants = await Promise.all(members.map(async (m) => ({ user_id: m.id, sealed_private_key: await c.seal(m.public_key, kp.pkcs8) })));
  try {
    await api.initGroup(group.id, kp.publicKeyB64, grants);
  } catch (e) {
    if (e.status === 409) return (await api.groups()).find((g) => g.id === group.id)?.public_key;
    throw e;
  }
  if (members.some((m) => m.id === state.me.user.id)) state.groupKeys.set(group.id, kp.privateKey);
  return kp.publicKeyB64;
}

/**
 * Replaces the access list. The data key is always rotated, so removed principals
 * cannot decrypt future versions even if they kept the old key.
 * entries: [{principal_type, principal_id, permission}]
 * ctx: optional { users, groups } cache shared by a batch of calls (folder sharing).
 */
export async function shareSecret(item, entries, ctx) {
  const dek = c.newDEK();
  const access = await sealAccess(entries, dek, ctx || await loadPrincipals());
  const raw = await api.shareSecret(item.id, await c.encryptData(dek, item.data), item.version, access);
  if (!raw || !raw.id) return null; // caller removed own access
  return { ...raw, dek, locked: false, data: item.data };
}

async function loadPrincipals() {
  const [users, groups] = await Promise.all([api.users(), api.groups()]);
  return { users, groups };
}

/** Items in a folder: the folder itself and, optionally, its subfolders. */
export function folderItems(items, folder, withSubfolders) {
  return items.filter((i) => !i.locked && i.data && (i.data.folder === folder
    || (withSubfolders && i.data.folder.startsWith(folder + ' / '))));
}

/**
 * Grants or revokes access to every item of a folder in one go (the folder exists only inside the
 * encrypted data, so the browser does it item by item). Only items the user owns are changed.
 *   mode 'grant':  principals get exactly the given permission (added or changed)
 *   mode 'revoke': principals are removed
 * changes: [{principal_type, principal_id, permission}]
 * Returns { updated, unchanged, notOwner, failed: [{item, error}] }.
 */
export async function shareFolder(items, changes, mode, onProgress) {
  const ctx = await loadPrincipals();
  const res = { updated: 0, unchanged: 0, notOwner: 0, failed: [] };
  const key = (e) => `${e.principal_type}:${e.principal_id}`;
  const byKey = new Map(changes.map((e) => [key(e), e]));
  const meKey = `user:${state.me.user.id}`;
  let done = 0;

  const one = async (item) => {
    if (item.permission !== PERM.OWNER) { res.notOwner++; return; }
    const current = (await api.secretAccess(item.id))
      .map(({ principal_type, principal_id, permission }) => ({ principal_type, principal_id, permission }));
    let next;
    if (mode === 'grant') {
      const kept = current.filter((e) => !byKey.has(key(e)) || key(e) === meKey); // never downgrade yourself
      const added = changes.filter((e) => key(e) !== meKey);
      next = [...kept, ...added];
    } else {
      next = current.filter((e) => !byKey.has(key(e)) || key(e) === meKey); // never revoke yourself
    }
    const sig = (l) => l.map((e) => `${key(e)}=${e.permission}`).sort().join(',');
    if (sig(next) === sig(current)) { res.unchanged++; return; }
    if (!next.some((e) => e.permission === PERM.OWNER)) throw new Error(t('у записи не останется владельца'));
    try {
      await shareSecret(item, next, ctx);
    } catch (e) {
      if (e.status !== 409) throw e;
      // Someone changed the item meanwhile: take the fresh version and retry once.
      const fresh = await decryptItem(await api.secret(item.id));
      if (fresh.locked) throw e;
      await shareSecret(fresh, next, ctx);
    }
    res.updated++;
  };

  // A few at a time: each item needs a fresh data key, re-encryption and one request.
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        await one(item);
      } catch (e) {
        res.failed.push({ item, error: e });
      }
      onProgress?.(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return res;
}

/**
 * Removes a folder (with its subfolders). Folders exist only inside the encrypted data, so the browser
 * changes the items one by one.
 *   mode 'move':   items go one level up, subfolders keep their structure ("A / B / C" with folder
 *                  "A / B" becomes "A / C"); needs the "Редактирование" right
 *   mode 'delete': items are deleted for everyone; needs ownership
 * Items without the needed right are skipped and stay where they are.
 * Returns { done, skipped, failed: [{item, error}] }.
 */
export async function deleteFolder(items, folder, mode, onProgress) {
  const scope = folderItems(items, folder, true);
  const parent = folder.includes(' / ') ? folder.slice(0, folder.lastIndexOf(' / ')) : '';
  const res = { done: 0, skipped: 0, failed: [] };
  let n = 0;
  const one = async (item) => {
    if (mode === 'delete') {
      if (item.permission !== PERM.OWNER) { res.skipped++; return; }
      await api.deleteSecret(item.id);
    } else {
      if (item.permission < PERM.UPDATE) { res.skipped++; return; }
      const rest = item.data.folder.slice(folder.length).replace(/^ \/ /, '');
      const target = [parent, rest].filter(Boolean).join(' / ');
      try {
        await updateSecret(item, { ...item.data, folder: target });
      } catch (e) {
        if (e.status !== 409) throw e;
        const fresh = await decryptItem(await api.secret(item.id)); // changed meanwhile: retry once
        if (fresh.locked) throw e;
        await updateSecret(fresh, { ...fresh.data, folder: target });
      }
    }
    res.done++;
  };
  const queue = [...scope];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        await one(item);
      } catch (e) {
        if (mode === 'delete' && e.status === 404) res.done++; // already gone
        else res.failed.push({ item, error: e });
      }
      onProgress?.(++n, scope.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, scope.length) }, worker));
  return res;
}

/**
 * Moves a folder with everything inside into another folder (`target`; '' = top level):
 * "A / B" moved into "X" becomes "X / B", "A / B / C" becomes "X / B / C".
 * Needs the "Редактирование" right per item; others are skipped and stay where they are.
 * If the target folder is shared, the moved items the user owns get its access too (nobody loses access).
 * Returns { done, skipped, shared, failed: [{item, error}], path }.
 */
export async function moveFolder(items, folder, target, onProgress) {
  if (target === folder || target.startsWith(folder + ' / ')) throw new Error(t('Папку нельзя переместить в саму себя'));
  const path = [target, folder.split(' / ').pop()].filter(Boolean).join(' / ');
  return relocateFolder(items, folder, path, true, onProgress);
}

/** Renames a folder in place: "A / B" -> "A / <name>"; subfolders and items follow. Same rights as a move. */
export async function renameFolder(items, folder, name, onProgress) {
  const clean = String(name || '').trim();
  if (!clean || clean.includes('/')) throw new Error(t('Название папки не может быть пустым или содержать «/»'));
  const parent = folder.includes(' / ') ? folder.slice(0, folder.lastIndexOf(' / ')) : '';
  return relocateFolder(items, folder, [parent, clean].filter(Boolean).join(' / '), false, onProgress);
}

/** Changes the path of a folder and everything below it to `path`. */
async function relocateFolder(items, folder, path, inheritAccess, onProgress) {
  if (path === folder) throw new Error(t('Папка уже здесь'));
  const scope = folderItems(items, folder, true);
  const res = { done: 0, skipped: 0, shared: 0, failed: [], path };
  // Access of the new parent, from the items already there (not the ones being moved).
  const parent = path.includes(' / ') ? path.slice(0, path.lastIndexOf(' / ')) : '';
  let want = [];
  let ctx;
  if (inheritAccess && parent) {
    const ids = new Set(scope.map((i) => i.id));
    try {
      want = await folderAccess(items.filter((i) => !ids.has(i.id)), parent);
      if (want.length) ctx = await loadPrincipals();
    } catch (e) {
      console.warn('cannot read the target folder access', e);
    }
  }
  let n = 0;
  const one = async (item) => {
    if (item.permission < PERM.UPDATE) { res.skipped++; return; }
    const to = path + item.data.folder.slice(folder.length);
    let saved;
    try {
      saved = await updateSecret(item, { ...item.data, folder: to });
    } catch (e) {
      if (e.status !== 409) throw e;
      const fresh = await decryptItem(await api.secret(item.id)); // changed meanwhile: retry once
      if (fresh.locked) throw e;
      saved = await updateSecret(fresh, { ...fresh.data, folder: path + fresh.data.folder.slice(folder.length) });
    }
    res.done++;
    if (want.length && saved.permission === PERM.OWNER) {
      try {
        if ((await addAccess(saved, want, ctx)).inherited) res.shared++;
      } catch (e) {
        console.warn('cannot share with the target folder', e);
      }
    }
  };
  const queue = [...scope];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        await one(item);
      } catch (e) {
        res.failed.push({ item, error: e });
      }
      onProgress?.(++n, scope.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, scope.length) }, worker));
  return res;
}

export async function importEntries(entries, folderPrefix, onProgress) {
  const CHUNK = 250;
  let done = 0;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const items = await Promise.all(entries.slice(i, i + CHUNK).map(async (e) => {
      const dek = c.newDEK();
      const folder = [folderPrefix, e.folder].filter(Boolean).join(' / ');
      return { data: await c.encryptData(dek, clean({ ...e, folder })), access: [await selfAccess(dek)] };
    }));
    await api.importSecrets('keepass', items);
    done += items.length;
    onProgress?.(done, entries.length);
  }
  return done;
}

// ---------- organization recovery key (admin) ----------

export async function createRecoveryKey(passphrase, replace) {
  const kp = await c.generateKeyPair();
  const id = await c.keyId(kp.publicKeyB64);
  const file = {
    type: 'teamvault-recovery-key',
    key_id: id,
    public_key: kp.publicKeyB64,
    private_key: await c.protectWithPassphrase(passphrase, kp.pkcs8),
    created_at: new Date().toISOString(),
  };
  const org = await api.setRecoveryKey(kp.publicKeyB64, replace);
  state.me = { ...state.me, org };
  return file;
}

export async function loadRecoveryKey(file, passphrase) {
  if (file?.type !== 'teamvault-recovery-key') throw new Error(t('Это не файл ключа восстановления TeamVault'));
  let pkcs8;
  try {
    pkcs8 = await c.openWithPassphrase(passphrase, file.private_key);
  } catch {
    throw new Error(t('Неверная парольная фраза'));
  }
  await verifyKeyPair(pkcs8, file.public_key);
  return { keyId: file.key_id, privateKey: await c.importPrivate(pkcs8) };
}

export async function approveRecovery(request, orgKey) {
  if (!request.escrow) throw new Error(t('У пользователя нет резервной копии ключа (он не входил после создания ключа организации)'));
  if (request.escrow_key_id !== orgKey.keyId) throw new Error(t('Резервная копия сделана другим ключом организации ({id}…)', { id: request.escrow_key_id.slice(0, 8) }));
  const pkcs8 = await c.unseal(orgKey.privateKey, request.escrow);
  await api.approveRecovery(request.id, await c.seal(request.ephemeral_public_key, pkcs8));
}
