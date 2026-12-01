# TeamVault

**English** | [Русский](README.ru.md) | [简体中文](README.zh-CN.md)

![TeamVault: the vault with folders](images/teamvault2.png)

A self-hosted team password manager with local accounts and in-browser (zero-knowledge) encryption.
It is an alternative to Passbolt without GPG keys or recovery kits: people sign in with an ordinary username and
password, while the server and the database only ever see ciphertext. One `docker compose up` deploys it inside your network.

## Key features

- 🔐 **End-to-end encryption in the browser.** Items are encrypted with WebCrypto before they leave the browser: AES-256-GCM for data, RSA-OAEP-3072 for keys. A leaked database or backup reveals no passwords.
- 👥 **Sharing with people and groups** with “Read”, “Edit” and “Owner” permissions. The item key is re-issued whenever access changes.
- 📁 **KeePass-style folders:** a nested tree with drag and drop for folders and items, moving items from the right-click menu, renaming, and sharing a whole folder, inherited by new items.
- 🔄 **Live sync:** colleagues’ changes show up on their own, no “Refresh” needed.
- 🗝️ **Access recovery via an organization key** kept offline by the administrator: a password reset does not mean losing your items.
- 📥 **KeePass import and export:** `.kdbx` (password and key file), KeePass XML, CSV. Everything is parsed and built in the browser.
- 🌍 **Three interface languages:** Russian, English and Chinese. Switch them in the top bar or on the sign-in screen; the browser language is picked automatically.
- 🌗 **Light and dark themes** with a choice of button color (blue, red, green, violet, orange) and interface tint (standard, slate, warm), remembered in the browser; the standard dark theme is red and black, auto-lock, clipboard clearing, CSRF protection, CSP, sign-in rate limiting.
- 🪶 **Lightweight stack:** a single Go binary with the frontend embedded, PostgreSQL, and Caddy for HTTPS.

## Screenshots

**Sharing a whole folder (dark theme)**

![Sharing a whole folder (dark theme)](images/teamvault1.png)

**Import from KeePass**

![Import from KeePass](images/teamvault3.png)

**New item with a password generator**

![New item with a password generator](images/teamvault4.png)

**Stack:** Go (stdlib `net/http`, `database/sql` + pgx, Argon2id) · React 19 + Vite · PostgreSQL 16 · WebCrypto · Docker Compose + Caddy (HTTPS).

## Features

- Accounts are created by an administrator; at first sign-in the user must change the temporary password. On the first start `admin` / `admin` is created.
- Client-side encryption: the server and the database store only ciphertext.
- Items: username, password, URL, notes, folders. A password generator is built in, and the clipboard is cleared after 30 seconds.
- Moving an item to a folder or subfolder: right-click it and choose “Move to folder…”, or drag it from the list onto a folder in the tree (a collapsed folder opens when you hover over it; the “No folder” zone takes the item out of its folder). A dropped item is moved only after you confirm. Requires the “Edit” permission; when the owner moves an item into a shared folder, it gets that folder’s access.
- Sharing with users and groups with three permission levels: “Read”, “Edit”, “Owner”. The item key is re-issued when access changes.
- Groups are managed by the administrator. A new group member gets access to the group’s items automatically; a removed member loses it.
- KeePass import: `.kdbx` (with a password and a key file) and KeePass XML. The folder structure is kept; the recycle bin and history are skipped.
- Export of accessible items (all, or one folder with its subfolders) to a password-protected KeePass `.kdbx` (KDBX 4, Argon2id 64 MiB), or to KeePass XML or CSV without a password. The file is built in the browser, and permissions are not included.
- Live sync: an open vault pulls other users’ changes every 10 seconds and when you return to the tab. Only changed items are decrypted.
- Folder sharing: grant or revoke access to all items of a folder at once (with or without subfolders). A new item created in the folder, or moved into it by its owner, gets the same access as the folder’s other items: everyone who has access to all items of the folder sees it right away.
- Access recovery when the administrator reset a password and the user forgot the old one: via the organization key, kept offline by the administrator.
- Auto-lock after 15 minutes of inactivity. A page reload (F5) does not ask for the password: the key is kept in IndexedDB as a non-extractable `CryptoKey` (JavaScript cannot read its bytes) and bound to the tab. An open tab refreshes it every minute, and a closed tab’s key stops being accepted after 15 minutes and is deleted. A new tab, a browser restart, “Lock”, “Sign out”, auto-lock and the end of the server session ask for the password again.
- Protection against concurrent edits (versions, HTTP 409), CSRF, sign-in rate limiting, CSP and other security headers.
- The interface is available in Russian, English and Chinese. On the first visit the language follows the browser settings (English otherwise); the RU / EN / 中 switch is in the top bar and on the sign-in screen. The choice is remembered in the browser.

## Docker image

A prebuilt image (`linux/amd64`) is published on Docker Hub: [nurlan1992/teamvault](https://hub.docker.com/r/nurlan1992/teamvault).

```bash
docker pull nurlan1992/teamvault:sha-2c94eb9
```

The `sha-…` tag pins one particular build; `latest` follows the `main` branch. To run it with Docker Compose without building locally (after creating `.env` as in “Quick start”):

```bash
docker tag nurlan1992/teamvault:sha-2c94eb9 teamvault:latest
docker compose up -d --no-build
```

## Quick start

```bash
cp .env.example .env        # set SITE_ADDRESS and POSTGRES_PASSWORD
docker compose up -d --build
```

Open `https://<SITE_ADDRESS>`.

1. **Sign in as `admin` / `admin` and change the password right away**: the app will not let you continue until you do. This account is created once, on the first start with an empty database. You can set the password in advance with `LOCAL_ADMIN_PASSWORD`, or turn the account off with `LOCAL_ADMIN_BOOTSTRAP=false`.
2. **Create the organization key right away:** “Administration” → “Organization key”. The browser downloads a `teamvault-recovery-key-….json` file. Keep it and its passphrase apart, for example the file in a safe and the passphrase with a second administrator. Without this key, an employee whose password was reset and who does not remember the old one loses access to their items.
3. Create users in “Administration” → “Users” and groups in “Administration” → “Groups”. A user’s key pair is created automatically at their first sign-in.

> HTTPS is required: browsers allow WebCrypto only in a secure context. By default Caddy issues a certificate from its internal CA (`tls internal`). The root certificate is in the `caddy_data` volume (`/data/caddy/pki/authorities/local/root.crt`); distribute it to clients via GPO. Alternatively, put a corporate certificate into `./certs` and adjust the `Caddyfile`.

### Accounts and groups

- Stored in the database; passwords are Argon2id hashes. A password must be at least 6 characters and must not contain the username.
- In “Administration” → “Users” the administrator creates an account with a temporary password, resets passwords, grants and removes administrator rights, and disables accounts. Disabling and resetting end all of the user’s sessions immediately.
- Users change their own password with the “Change password” button at the top. The encryption key is re-encrypted with the new password in the same request.
- **A password reset by the administrator does not restore access to items:** the user’s key is protected by the old password. After signing in with the new password the user needs the old password or recovery via the organization key.
- Groups are created by the administrator in “Administration” → “Groups”, where members are also added and removed. The group key appears when an item is first shared with the group. A new member receives it after they sign in and any member who already has the key signs in.
- Deleting a group revokes access to its items from all members. Items available only to that group are deleted.

## How encryption works

```
password  ──PBKDF2-SHA256 (600,000)──▶ KEK (AES-256-GCM)
                                         │ encrypts
                                         ▼
                 user's private key (RSA-OAEP-3072)  ──copy──▶ encrypted with the organization key (escrow)
                                         │ opens
     ┌───────────────────────────────────┴──────────────────────┐
     ▼                                                          ▼
item key (AES-256), sealed                          group private key, sealed
to the user's public key                            to each member's public key
                                                                │ opens
                                                                ▼
                                                   item key, sealed to the group
```

- **Item:** JSON (name, username, password, URL, notes, folder) encrypted with a random item key (DEK).
- **Sharing:** the DEK is sealed with a hybrid RSA-OAEP + AES-GCM scheme to the public key of every user or group.
- **Group:** each group has its own key pair. When a group is first given access, the owner’s browser creates the pair and seals the private key to every member who already has keys. A member who signs in later receives the group key automatically when any member with the key signs in.
- **Password change.** When users change their own password, the key is re-encrypted in the browser in the same request. After an administrator reset: if the user remembers the old password, the key is re-encrypted in the browser. If not, the user sends a recovery request. The administrator loads the organization key file into the browser, decrypts the backup and hands the key to the user through a one-time key pair.

### Threat model: what it protects against and what it does not

- ✅ **A leaked database or backup.** Without users’ passwords the data cannot be decrypted. The sign-in password hash (Argon2id) is unrelated to the encryption key. PBKDF2 with 600k iterations slows down brute force.
- ✅ **Abuse by a database or OS administrator** who does not change the application code: they see only ciphertext.
- ⚠️ **A compromised application server.** At sign-in the password is sent to the server to be verified. A server with modified code could capture the password or serve tampered JS to the browser. This is the same trust boundary as for any web password manager with password sign-in. Update the image only from your own repository.
- ⚠️ **Removing a member from a group.** The server cuts their access immediately: group items are no longer served. The group key is not re-issued, so if a former member saved decrypted keys in advance, that remains a risk. For sensitive items, re-share them after an employee leaves: the item key is re-issued.
- ℹ️ **There is no audit log.** The application does not record who signed in or what they viewed, copied or changed. Container logs contain only service messages and errors.

## Operations

- **Backup:** `docker compose exec db pg_dump -U teamvault teamvault > backup.sql`, plus the organization key file, stored separately.
- **Upgrade:** `git pull && docker compose up -d --build`. Schema migrations run automatically at startup, under an advisory lock.
- **Logs:** `docker compose logs -f app` (JSON).
- **Variables:** `SESSION_TTL` (default `12h`), `COOKIE_SECURE`, `TRUST_PROXY`, `LOCAL_ADMIN_BOOTSTRAP` (default `true`), `LOCAL_ADMIN_USERNAME` (`admin`), `LOCAL_ADMIN_PASSWORD` (`admin`). `*_FILE` variants are supported for secrets: `DATABASE_URL_FILE`, `LOCAL_ADMIN_PASSWORD_FILE`.

## Development

```bash
# frontend → web/dist
cd frontend && npm install && npm run build && cd ..

# dev server: in-memory storage, test users alice/bob/carol/dave with password "pass"
# (groups devops and finance) and admin/admin
go run ./cmd/devserver            # http://localhost:8080

# UI hot reload: in another terminal
cd frontend && npm run dev        # http://localhost:5173, /api is proxied to :8080

# e2e (16 scenarios: sharing, groups, import, password change, recovery, permissions)
cd e2e && npm install && npx playwright install chromium && node e2e.mjs
# accounts e2e (admin/admin, forced change, creation, reset, groups, disabling)
node local-accounts.mjs
# UI e2e (item panel width, right-click menu)
node ui-layout.mjs
# folder sharing e2e
node folder-share.mjs
# sync between users e2e
node live-sync.mjs
# interface languages e2e (browser default, switching, remembering)
node i18n.mjs
```

The e2e scenarios check Russian text, so their browser contexts are opened with `locale: 'ru-RU'`.

### Interface translations

Strings are written in Russian in the code and wrapped in `t()`: `t('Сохранить')`, `t('Папка «{name}» создана', { name })`.
The Russian text is the key; translations live in `frontend/src/locales/en.js` and `zh.js`. A string without a
translation is shown in Russian, so a missing key is visible right away but breaks nothing. A `{…}` value may be a
React element (for example `<b>…</b>`), and a translation may be a function `(vars) => string` for plural forms.
To add a language, add a file to `locales/` and a line to `LANGS` in `frontend/src/i18n.js`.

Layout:

```
cmd/teamvault        production server (PostgreSQL)
cmd/devserver        dev server (in-memory + test users)
internal/api         HTTP API, sessions, CSRF, permission checks
internal/auth        localpw: password hashing and verification (Argon2id)
internal/store       storage interface, PostgreSQL, migrations; memstore for tests
frontend/src         React: crypto.js (WebCrypto), vault.js (keys and operations), keepass.js (import)
frontend/src/locales interface translations (en.js, zh.js); keys are the Russian text from the code, see i18n.js
e2e/e2e.mjs          Playwright end-to-end tests
```

## Current limitations

- No browser extension for autofill yet: planned for the second stage.
- No attachments or TOTP fields. Custom KeePass fields are moved into notes.
- `package-lock.json` is created on the first build. Commit it to git after the first successful `docker compose build`.
