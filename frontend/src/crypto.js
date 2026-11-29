// All cryptography happens in the browser (WebCrypto). The server only stores ciphertext.
//
//   KEK          = PBKDF2-SHA256(login password, salt, 600k) -> AES-256-GCM
//   user keys    = RSA-OAEP-3072/SHA-256; private key (PKCS#8) encrypted with KEK
//   secret       = JSON encrypted with a random per-secret AES-256-GCM data key (DEK)
//   sharing      = DEK sealed (hybrid RSA-OAEP + AES-GCM) to each user/group public key
//   group keys   = RSA key pair per group; its private key sealed to every member
//   escrow       = user's private key sealed to the organization recovery public key

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const KDF_ITERATIONS = 600_000;

const RSA_GEN = { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
const RSA_IMPORT = { name: 'RSA-OAEP', hash: 'SHA-256' };

// ---------- encoding ----------

export function b64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export const utf8 = (s) => te.encode(s);
export const fromUtf8 = (b) => td.decode(b);

// ---------- symmetric ----------

export async function deriveKEK(password, saltB64, iterations) {
  const base = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: unb64(saltB64), iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export function newSalt() {
  return b64(randomBytes(16));
}

/** AES-GCM encrypt bytes -> "v1.<iv>.<ciphertext>" */
export async function aesEncrypt(key, bytes) {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function aesDecrypt(key, str) {
  const [v, iv, ct] = String(str).split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('unsupported ciphertext');
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct)));
}

const rawKeyCache = new Map();
async function importAesRaw(raw) {
  const k = b64(raw);
  let key = rawKeyCache.get(k);
  if (!key) {
    key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    if (rawKeyCache.size > 5000) rawKeyCache.clear();
    rawKeyCache.set(k, key);
  }
  return key;
}

export function clearKeyCaches() {
  rawKeyCache.clear();
  pubCache.clear();
}

// ---------- asymmetric ----------

export async function generateKeyPair() {
  const kp = await subtle.generateKey(RSA_GEN, true, ['encrypt', 'decrypt']);
  const spki = new Uint8Array(await subtle.exportKey('spki', kp.publicKey));
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', kp.privateKey));
  const privateKey = await importPrivate(pkcs8);
  return { publicKeyB64: b64(spki), pkcs8, privateKey };
}

const pubCache = new Map();
export async function importPublic(spkiB64) {
  let k = pubCache.get(spkiB64);
  if (!k) {
    k = await subtle.importKey('spki', unb64(spkiB64), RSA_IMPORT, false, ['encrypt']);
    pubCache.set(spkiB64, k);
  }
  return k;
}

/** Imports a private key as non-extractable (it cannot be read back out of WebCrypto). */
export function importPrivate(pkcs8) {
  return subtle.importKey('pkcs8', pkcs8, RSA_IMPORT, false, ['decrypt']);
}

/** Fingerprint of a public key; must match keyID() in the Go server. */
export async function keyId(spkiB64) {
  const h = new Uint8Array(await subtle.digest('SHA-256', unb64(spkiB64)));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/** Hybrid "sealed box": encrypt arbitrary bytes to an RSA public key. */
export async function seal(publicKey, bytes) {
  const pk = typeof publicKey === 'string' ? await importPublic(publicKey) : publicKey;
  const raw = randomBytes(32);
  const aes = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const wrapped = await subtle.encrypt({ name: 'RSA-OAEP' }, pk, raw);
  const body = await aesEncrypt(aes, bytes);
  return JSON.stringify({ v: 1, k: b64(wrapped), c: body });
}

export async function unseal(privateKey, sealed) {
  const o = JSON.parse(sealed);
  if (o.v !== 1) throw new Error('unsupported sealed box');
  const raw = new Uint8Array(await subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, unb64(o.k)));
  const aes = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return aesDecrypt(aes, o.c);
}

// ---------- secrets ----------

export function newDEK() {
  return randomBytes(32);
}

export async function encryptData(dek, obj) {
  return aesEncrypt(await importAesRaw(dek), te.encode(JSON.stringify(obj)));
}

export async function decryptData(dek, str) {
  return JSON.parse(td.decode(await aesDecrypt(await importAesRaw(dek), str)));
}

// ---------- passphrase-protected blobs (organization recovery key file) ----------

export async function protectWithPassphrase(passphrase, bytes) {
  const salt = newSalt();
  const kek = await deriveKEK(passphrase, salt, KDF_ITERATIONS);
  return { v: 1, kdf: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt, data: await aesEncrypt(kek, bytes) };
}

export async function openWithPassphrase(passphrase, obj) {
  const kek = await deriveKEK(passphrase, obj.salt, obj.iterations);
  return aesDecrypt(kek, obj.data);
}

// ---------- helpers ----------

export function generatePassword(length = 20, { symbols = true } = {}) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789'];
  if (symbols) sets.push('!@#$%^&*()-_=+[]{};:,.?');
  const all = sets.join('');
  const pick = (chars) => {
    // rejection sampling: no modulo bias
    const limit = 256 - (256 % chars.length);
    for (;;) {
      const [x] = randomBytes(1);
      if (x < limit) return chars[x % chars.length];
    }
  };
  const out = sets.map(pick);
  while (out.length < length) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i--) {
    const j = new Uint32Array(randomBytes(4).buffer)[0] % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}
