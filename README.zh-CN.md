# TeamVault

[English](README.md) | [Русский](README.ru.md) | **简体中文**

![TeamVault：带文件夹的密码库](images/teamvault2.png)

一款可自行部署的团队密码管理器，使用本地账户，并在浏览器端完成加密（零知识）。
它是 Passbolt 的替代方案，无需 GPG 密钥和恢复套件：用户用普通的用户名和密码登录，
服务器和数据库只能看到密文。在您自己的网络中执行一条 `docker compose up` 即可部署。

## 核心亮点

- 🔐 **浏览器端端到端加密。** 条目在离开浏览器之前就用 WebCrypto 加密：数据使用 AES-256-GCM，密钥使用 RSA-OAEP-3072。即使数据库或备份泄露，也不会暴露任何密码。
- 👥 **向个人和群组共享**，支持“只读”“编辑”“所有者”三种权限。每次访问权限变化时都会重新生成条目密钥。
- 📁 **类似 KeePass 的文件夹：** 多级目录树，支持拖放文件夹和条目、通过右键菜单移动条目、重命名，可一次共享整个文件夹，新条目自动继承权限。
- 🔄 **实时同步：** 同事的修改会自动出现，无需点击“刷新”。
- 🗝️ **通过组织密钥恢复访问**，该密钥由管理员离线保管：重置密码并不意味着丢失条目。
- 📥 **KeePass 导入与导出：** `.kdbx`（密码和密钥文件）、KeePass XML、CSV。所有解析和生成都在浏览器中完成。
- 🌍 **三种界面语言：** 俄语、英语和中文。可在顶栏或登录页切换，首次访问时自动匹配浏览器语言。
- 🌗 **浅色与深色主题**，可选择按钮颜色（蓝、红、绿、紫、橙）和界面色调（默认、石墨、暖色），选择保存在浏览器中；默认深色主题为红黑配色、自动锁定、剪贴板自动清空、CSRF 防护、CSP、登录频率限制。
- 🪶 **轻量技术栈：** 内嵌前端的单个 Go 可执行文件、PostgreSQL，以及负责 HTTPS 的 Caddy。

## 截图

**共享整个文件夹（深色主题）**

![共享整个文件夹（深色主题）](images/teamvault1.png)

**从 KeePass 导入**

![从 KeePass 导入](images/teamvault3.png)

**新建条目与密码生成器**

![新建条目与密码生成器](images/teamvault4.png)

**技术栈：** Go（标准库 `net/http`、`database/sql` + pgx、Argon2id）· React 19 + Vite · PostgreSQL 16 · WebCrypto · Docker Compose + Caddy（HTTPS）。

## 功能

- 账户由管理员创建，用户首次登录时必须修改临时密码。首次启动时会创建 `admin` / `admin`。
- 客户端加密：服务器和数据库只保存密文。
- 条目：用户名、密码、URL、备注、文件夹。内置密码生成器，剪贴板会在 30 秒后清空。
- 将条目移到文件夹或子文件夹：右键点击条目并选择“移到文件夹…”，或将它从列表拖到目录树中的文件夹上（悬停时折叠的文件夹会展开；拖到“无文件夹”区域可将条目移出文件夹）。拖放后需确认才会移动。需要“编辑”权限；所有者将条目移入共享文件夹时，条目会获得该文件夹的访问权限。
- 向用户和群组共享，提供三种权限级别：“只读”“编辑”“所有者”。访问权限变化时重新生成条目密钥。
- 群组由管理员管理。新成员自动获得群组条目的访问权限，被移除的成员则失去访问权限。
- 从 KeePass 导入：`.kdbx`（支持密码和密钥文件）和 KeePass XML。保留文件夹结构，跳过回收站和历史记录。
- 导出可访问的条目（全部，或某个文件夹及其子文件夹）：可导出为带密码的 KeePass `.kdbx`（KDBX 4，Argon2id 64 MiB），也可导出为不带密码的 KeePass XML 或 CSV。文件在浏览器中生成，不包含访问权限。
- 实时同步：打开的密码库每 10 秒以及回到标签页时会自动拉取其他用户的修改，只解密发生变化的条目。
- 文件夹共享：一次性授予或收回文件夹中所有条目的访问权限（可选是否包含子文件夹）。在文件夹中新建的条目，或由所有者移入的条目，会获得与该文件夹其他条目相同的访问权限：对文件夹全部条目有访问权的人会立即看到它。
- 访问恢复：当管理员重置了密码而用户忘记了旧密码时，可通过管理员离线保管的组织密钥恢复。
- 闲置 15 分钟后自动锁定。刷新页面（F5）无需重新输入密码：密钥以不可导出的 `CryptoKey`（JavaScript 无法读取其字节）保存在 IndexedDB 中，并与标签页绑定。打开的标签页每分钟续期一次，已关闭标签页的密钥 15 分钟后失效并被删除。新标签页、重启浏览器、“锁定”“退出”、自动锁定以及服务器会话结束后，都需要重新输入密码。
- 防止并发修改（版本号，HTTP 409）、CSRF、登录频率限制、CSP 及其他安全 HTTP 头。
- 界面支持俄语、英语和中文。首次访问时语言跟随浏览器设置（否则为英语），顶栏和登录页都有 RU / EN / 中 切换按钮，选择会保存在浏览器中。

## Docker 镜像

预构建镜像（`linux/amd64`）已发布到 Docker Hub：[nurlan1992/teamvault](https://hub.docker.com/r/nurlan1992/teamvault)。

```bash
docker pull nurlan1992/teamvault:sha-2c94eb9
```

`sha-…` 标签固定指向某一次构建，`latest` 跟随 `main` 分支。无需本地构建，直接用 Docker Compose 运行（请先按“快速开始”创建 `.env`）：

```bash
docker tag nurlan1992/teamvault:sha-2c94eb9 teamvault:latest
docker compose up -d --no-build
```

## 快速开始

```bash
cp .env.example .env        # 填写 SITE_ADDRESS 和 POSTGRES_PASSWORD
docker compose up -d --build
```

打开 `https://<SITE_ADDRESS>`。

1. **以 `admin` / `admin` 登录并立即修改密码**：不修改密码就无法继续使用。该账户只会在空数据库首次启动时创建一次。可以通过 `LOCAL_ADMIN_PASSWORD` 预先设置密码，或用 `LOCAL_ADMIN_BOOTSTRAP=false` 禁止创建。
2. **立即创建组织密钥：** “管理” → “组织密钥”。浏览器会下载 `teamvault-recovery-key-….json` 文件。请将文件和口令分开保存，例如文件放在保险柜，口令交给第二位管理员。没有这个密钥，被重置密码且不记得旧密码的员工将失去对其条目的访问权限。
3. 在“管理” → “用户”中创建用户，在“管理” → “群组”中创建群组。用户的密钥对会在其首次登录时自动生成。

> 必须使用 HTTPS：浏览器只在安全上下文中提供 WebCrypto。默认情况下，Caddy 使用其内部证书颁发机构签发证书（`tls internal`）。根证书位于 `caddy_data` 卷中（`/data/caddy/pki/authorities/local/root.crt`），需要通过 GPO 分发到客户端。也可以将企业证书放入 `./certs` 并修改 `Caddyfile`。

### 账户与群组

- 账户保存在数据库中，密码以 Argon2id 哈希存储。密码至少 6 个字符，且不能包含用户名。
- 管理员在“管理” → “用户”中创建带临时密码的账户、重置密码、授予或移除管理员权限、停用账户。停用和重置会立即结束该用户的所有会话。
- 用户通过顶部的“修改密码”按钮修改自己的密码。加密密钥会在同一请求中用新密码重新加密。
- **管理员重置密码并不会恢复对条目的访问：** 用户的密钥由其旧密码保护。用新密码登录后，用户需要旧密码或通过组织密钥恢复。
- 群组由管理员在“管理” → “群组”中创建，并在此添加和移除成员。群组密钥在首次向该群组共享条目时生成。新成员在其本人登录、且任一已持有密钥的成员登录后获得该密钥。
- 删除群组会收回所有成员对其条目的访问权限。仅该群组可访问的条目会被删除。

## 加密原理

```
密码      ──PBKDF2-SHA256 (600 000)──▶ KEK (AES-256-GCM)
                                         │ 加密
                                         ▼
                 用户私钥 (RSA-OAEP-3072)  ──副本──▶ 用组织密钥加密（托管备份）
                                         │ 解开
     ┌───────────────────────────────────┴──────────────────────┐
     ▼                                                          ▼
条目密钥 (AES-256)，封装到                          群组私钥，封装到
用户公钥                                            每位成员的公钥
                                                                │ 解开
                                                                ▼
                                                   封装到群组的条目密钥
```

- **条目**：JSON（名称、用户名、密码、URL、备注、文件夹），用随机的条目密钥（DEK）加密。
- **共享**：DEK 通过 RSA-OAEP + AES-GCM 混合方案封装到每个用户或群组的公钥。
- **群组**：每个群组有自己的密钥对。首次向群组授予访问权限时，所有者的浏览器生成密钥对，并将私钥封装给所有已有密钥的成员。之后才登录的成员，会在任一持有密钥的成员登录时自动获得群组密钥。
- **修改密码。** 用户自行修改密码时，密钥在同一请求中于浏览器内重新加密。管理员重置后：如果用户记得旧密码，密钥在浏览器中重新加密；如果不记得，用户提交恢复请求。管理员将组织密钥文件加载到浏览器，解密备份，并通过一次性密钥对把密钥交给用户。

### 威胁模型：能防什么，不能防什么

- ✅ **数据库或备份泄露。** 没有用户密码就无法解密数据。登录密码哈希（Argon2id）与加密密钥无关。60 万次迭代的 PBKDF2 可减缓暴力破解。
- ✅ **数据库或操作系统管理员的滥用**（在不修改应用代码的前提下）：他们只能看到密文。
- ⚠️ **应用服务器被攻破。** 登录时密码会发送到服务器进行验证。被篡改代码的服务器可能截获密码，或向浏览器下发被替换的 JS。这与任何采用密码登录的网页密码管理器的信任边界相同。请只从您自己的仓库更新镜像。
- ⚠️ **将成员移出群组。** 服务器会立即切断其访问：不再向其提供群组条目。但群组密钥不会重新生成，因此如果前成员事先保存了解密后的密钥，风险依然存在。对于敏感条目，员工离职后请重新设置共享：此时条目密钥会重新生成。
- ℹ️ **没有审计日志。** 应用不记录谁登录过、查看、复制或修改过什么。容器日志中只有服务消息和错误。

## 运维

- **备份：** `docker compose exec db pg_dump -U teamvault teamvault > backup.sql`，另外还有单独保存的组织密钥文件。
- **升级：** `git pull && docker compose up -d --build`。数据库迁移在启动时自动执行，并使用 advisory lock。
- **日志：** `docker compose logs -f app`（JSON）。
- **环境变量：** `SESSION_TTL`（默认 `12h`）、`COOKIE_SECURE`、`TRUST_PROXY`、`LOCAL_ADMIN_BOOTSTRAP`（默认 `true`）、`LOCAL_ADMIN_USERNAME`（`admin`）、`LOCAL_ADMIN_PASSWORD`（`admin`）。机密支持 `*_FILE` 形式：`DATABASE_URL_FILE`、`LOCAL_ADMIN_PASSWORD_FILE`。

## 开发

```bash
# 前端 → web/dist
cd frontend && npm install && npm run build && cd ..

# 开发服务器：内存存储，测试用户 alice/bob/carol/dave，密码为 "pass"
#（群组 devops 和 finance）以及 admin/admin
go run ./cmd/devserver            # http://localhost:8080

# 界面热重载：在另一个终端中
cd frontend && npm run dev        # http://localhost:5173，/api 代理到 :8080

# e2e（16 个场景：共享、群组、导入、修改密码、恢复、权限）
cd e2e && npm install && npx playwright install chromium && node e2e.mjs
# 账户 e2e（admin/admin、强制改密、创建、重置、群组、停用）
node local-accounts.mjs
# 界面 e2e（条目面板宽度、右键菜单）
node ui-layout.mjs
# 文件夹共享 e2e
node folder-share.mjs
# 用户间同步 e2e
node live-sync.mjs
# 界面语言 e2e（按浏览器选择、切换、记忆）
node i18n.mjs
```

e2e 场景检查的是俄语文本，因此其浏览器上下文以 `locale: 'ru-RU'` 打开。

### 界面翻译

代码中的字符串用俄语书写并包在 `t()` 中：`t('Сохранить')`、`t('Папка «{name}» создана', { name })`。
俄语原文就是键，译文位于 `frontend/src/locales/en.js` 和 `zh.js`。没有译文的字符串会以俄语显示，
因此遗漏的键一眼就能看出，但不会导致任何错误。`{…}` 的值可以是 React 元素（例如 `<b>…</b>`），
译文也可以是函数 `(vars) => string`，用于处理复数形式。
要新增语言，只需在 `locales/` 中添加文件，并在 `frontend/src/i18n.js` 的 `LANGS` 中添加一行。

目录结构：

```
cmd/teamvault        生产服务器（PostgreSQL）
cmd/devserver        开发服务器（内存 + 测试用户）
internal/api         HTTP API、会话、CSRF、权限检查
internal/auth        localpw：密码哈希与校验（Argon2id）
internal/store       存储接口、PostgreSQL、迁移；memstore 用于测试
frontend/src         React：crypto.js（WebCrypto）、vault.js（密钥与操作）、keepass.js（导入）
frontend/src/locales 界面翻译（en.js、zh.js）；键为代码中的俄语原文，见 i18n.js
e2e/e2e.mjs          Playwright 端到端测试
```

## 当前版本的限制

- 暂无用于自动填充的浏览器扩展：计划在第二阶段实现。
- 不支持附件和 TOTP 字段。KeePass 的自定义字段会转存到备注中。
- `package-lock.json` 在首次构建时生成。首次 `docker compose build` 成功后，请将其提交到 git。
