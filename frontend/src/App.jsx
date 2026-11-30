import { useCallback, useEffect, useRef, useState } from 'react';
import { api, setUnauthorizedHandler } from './api';
import * as vault from './vault.js';
import { ConfirmProvider, Field, Modal, PasswordInput, Spinner, ToastProvider, errText, useToast } from './ui';
import VaultView from './VaultView';
import AdminView from './Admin';
import Icon, { Logo } from './Icon';
import { ACCENTS, TONES, useColor, useTheme } from './theme';
import { LANGS, setLang, t, useLang } from './i18n';

const THEME_LABEL = { auto: 'Как в системе', light: 'Светлая тема', dark: 'Тёмная тема' };
const THEME_ICON = { auto: 'monitor', light: 'sun', dark: 'moon' };

function ThemeSwitch() {
  const [theme, setTheme] = useTheme();
  return (
    <div className="theme-switch" role="radiogroup" aria-label={t('Тема оформления')}>
      {['light', 'dark', 'auto'].map((th) => (
        <button key={th} type="button" role="radio" aria-checked={theme === th} title={t(THEME_LABEL[th])} aria-label={t(THEME_LABEL[th])}
          onClick={() => setTheme(th)}>
          <Icon name={THEME_ICON[th]} size={15} />
        </button>
      ))}
    </div>
  );
}

function Swatches({ kind, title, choices }) {
  const [value, setValue] = useColor(kind);
  return (
    <>
      <span className="section-label">{t(title)}</span>
      <div className="swatches" role="radiogroup" aria-label={t(title)}>
        {choices.map(({ id, label, swatch: [light, dark] }) => (
          <button key={id} type="button" role="radio" className="swatch" aria-checked={value === id}
            title={t(label)} aria-label={t(label)} onClick={() => setValue(id)}
            style={{ background: `linear-gradient(135deg, ${light} 50%, ${dark} 50%)` }} />
        ))}
      </div>
    </>
  );
}

function PaletteMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => {
      if (e.type === 'keydown' ? e.key === 'Escape' : !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="palette" ref={ref}>
      <button type="button" className="icon-btn" aria-expanded={open} title={t('Цвета')} aria-label={t('Цвета')}
        onClick={() => setOpen((v) => !v)}>
        <Icon name="palette" size={16} />
      </button>
      {open && (
        <div className="palette-menu">
          <Swatches kind="accent" title="Цвет кнопок" choices={ACCENTS} />
          <Swatches kind="tone" title="Оттенок интерфейса" choices={TONES} />
        </div>
      )}
    </div>
  );
}

function LangSwitch() {
  const lang = useLang();
  return (
    <div className="theme-switch lang-switch" role="radiogroup" aria-label="Язык / Language / 语言">
      {LANGS.map((l) => (
        <button key={l.code} type="button" role="radio" aria-checked={lang === l.code} lang={l.code}
          title={l.name} aria-label={l.name} onClick={() => setLang(l.code)}>
          {l.short}
        </button>
      ))}
    </div>
  );
}

const IDLE_LOCK_MS = 15 * 60 * 1000;

export default function App() {
  useLang(); // the whole page re-renders in the new language
  return (
    <ToastProvider>
      <ConfirmProvider>
        <Shell />
      </ConfirmProvider>
    </ToastProvider>
  );
}

function Shell() {
  // phase: loading | login | locked | mustchange | keyproblem | recovery_pending | ready
  const [phase, setPhase] = useState('loading');
  const [me, setMe] = useState(null);
  const [view, setView] = useState('vault');
  const [home, setHome] = useState(0); // bumped by the logo: the vault opens fresh on "All items"
  const pwRef = useRef(''); // current password, kept only while resolving a key problem or a forced change
  const [changingPw, setChangingPw] = useState(false);

  const toLogin = useCallback(() => {
    vault.lock();
    setMe(null);
    setPhase('login');
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(toLogin);
    // After a reload the key kept for this tab reopens the vault without asking for the password.
    api.me()
      .then(async (m) => {
        if (await vault.resume(m)) { setMe(vault.getMe()); setPhase('ready'); return; }
        setMe(m);
        setPhase('locked');
      })
      .catch(() => { vault.lock(); setPhase('login'); });
  }, [toLogin]);

  // Auto-lock after inactivity: keys are dropped from memory, the session stays.
  useEffect(() => {
    if (phase !== 'ready') return undefined;
    let timer;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { vault.lock(); setPhase('locked'); }, IDLE_LOCK_MS);
    };
    const events = ['mousemove', 'keydown', 'click', 'scroll'];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => { clearTimeout(timer); events.forEach((e) => window.removeEventListener(e, reset)); };
  }, [phase]);

  const afterAuth = async (password, m) => {
    // A local account with a temporary password: change it before the key is created or opened,
    // so the key is never protected by the temporary password.
    if (m.user.must_change_password) {
      pwRef.current = password;
      setMe(m);
      setPhase('mustchange');
      return;
    }
    try {
      const res = await vault.unlock(password, m);
      setMe(vault.getMe());
      pwRef.current = '';
      setPhase(res);
    } catch (e) {
      if (e instanceof vault.KeyPasswordMismatch) {
        pwRef.current = password;
        setMe(vault.getMe());
        setPhase('keyproblem');
        return;
      }
      throw e;
    }
  };

  const logout = async () => {
    try { await api.logout(); } catch { /* ignore */ }
    toLogin();
  };

  if (phase === 'loading') return <div className="center"><Spinner text={t('Загрузка…')} /></div>;
  if (phase === 'login') {
    return <LoginScreen onSubmit={async (u, p) => afterAuth(p, await api.login(u, p))} />;
  }
  // Unlock re-authenticates on the server: the password that will (re)wrap the key must be the real one.
  if (phase === 'locked') {
    return <UnlockScreen me={me} onLogout={logout} onSubmit={async (p) => afterAuth(p, await api.login(me.user.username, p))} />;
  }
  if (phase === 'recovery_pending') {
    return (
      <UnlockScreen me={me} onLogout={logout} onSubmit={async (p) => afterAuth(p, await api.login(me.user.username, p))}
        notice={t('Запрос на восстановление доступа отправлен администратору. Когда его одобрят, введите текущий пароль ещё раз.')} />
    );
  }
  if (phase === 'mustchange') {
    return (
      <ForcedChangeScreen me={me} password={pwRef} onLogout={logout}
        onDone={async (newPw, m) => { pwRef.current = ''; await afterAuth(newPw, m); }} />
    );
  }
  if (phase === 'keyproblem') {
    return <KeyProblemScreen me={me} password={pwRef} onLogout={logout} onDone={(p) => { pwRef.current = ''; setMe(vault.getMe()); setPhase(p); }} />;
  }
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand brand-link" href="/" title={t('На главную')}
          onClick={(e) => { e.preventDefault(); setView('vault'); setHome((n) => n + 1); }}>
          <Logo size={26} /> TeamVault
        </a>
        <nav className="tabs">
          <button className={view === 'vault' ? 'active' : ''} onClick={() => setView('vault')}>{t('Хранилище')}</button>
          {me.user.is_admin && <button className={view === 'admin' ? 'active' : ''} onClick={() => setView('admin')}>{t('Администрирование')}</button>}
        </nav>
        <div className="userbox">
          <LangSwitch />
          <ThemeSwitch />
          <PaletteMenu />
          <span title={me.user.username}>{me.user.display_name || me.user.username}</span>
          <button className="btn btn-ghost" onClick={() => setChangingPw(true)}>{t('Сменить пароль')}</button>
          <button className="btn btn-ghost" onClick={() => { vault.lock(); setPhase('locked'); }}>{t('Заблокировать')}</button>
          <button className="btn btn-ghost" onClick={logout}>{t('Выйти')}</button>
        </div>
      </header>
      {view === 'vault' ? <VaultView key={home} me={me} /> : <AdminView me={me} onMeChange={() => setMe(vault.getMe())} />}
      {changingPw && <ChangePasswordModal onClose={() => setChangingPw(false)} onDone={() => { setChangingPw(false); setMe(vault.getMe()); }} />}
    </div>
  );
}

function AuthCard({ title, children, footer }) {
  return (
    <div className="center">
      <div className="auth-theme"><LangSwitch /><ThemeSwitch /><PaletteMenu /></div>
      <div className="auth-card">
        <div className="brand big"><Logo size={34} /> TeamVault</div>
        <h1>{title}</h1>
        {children}
        {footer}
      </div>
    </div>
  );
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

function LoginScreen({ onSubmit }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useBusy();
  return (
    <AuthCard title={t('Вход')}>
      <form onSubmit={(e) => { e.preventDefault(); run(() => onSubmit(username, password)); }}>
        <Field label={t('Логин')}><input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
        <Field label={t('Пароль')}><PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {error && <div className="error">{error}</div>}
        <button className="btn btn-primary wide" disabled={busy || !username || !password}>{busy ? <Spinner text={t('Вход и расшифровка ключа…')} /> : t('Войти')}</button>
      </form>
    </AuthCard>
  );
}

function UnlockScreen({ me, onSubmit, onLogout, notice }) {
  const [password, setPassword] = useState('');
  const { busy, error, run } = useBusy();
  return (
    <AuthCard title={t('Хранилище заблокировано')}>
      <p className="muted">{t('{name}, введите пароль, чтобы расшифровать ключи.', { name: me?.user?.display_name || me?.user?.username })}</p>
      {notice && <div className="notice">{notice}</div>}
      <form onSubmit={(e) => { e.preventDefault(); run(() => onSubmit(password)); }}>
        <Field label={t('Пароль')}><PasswordInput autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {error && <div className="error">{error}</div>}
        <button className="btn btn-primary wide" disabled={busy || !password}>{busy ? <Spinner text={t('Расшифровка…')} /> : t('Разблокировать')}</button>
      </form>
      <button className="btn btn-link" onClick={onLogout}>{t('Выйти из учётной записи')}</button>
    </AuthCard>
  );
}

function KeyProblemScreen({ me, password, onDone, onLogout }) {
  const [mode, setMode] = useState('old');
  const [oldPw, setOldPw] = useState('');
  const [confirmReset, setConfirmReset] = useState('');
  const { busy, error, run } = useBusy();
  const hasOrgKey = !!me?.org?.recovery_key_id;
  return (
    <AuthCard title={t('Пароль не подходит к ключу')}>
      <p className="muted">
        {t('Ваш ключ шифрования защищён паролем входа, а администратор сбросил пароль с момента последнего входа. Нужно перешифровать ключ новым паролем.')}
      </p>
      <div className="seg">
        <button className={mode === 'old' ? 'active' : ''} onClick={() => setMode('old')}>{t('Помню старый пароль')}</button>
        <button className={mode === 'recover' ? 'active' : ''} onClick={() => setMode('recover')}>{t('Не помню')}</button>
        <button className={mode === 'reset' ? 'active' : ''} onClick={() => setMode('reset')}>{t('Сбросить')}</button>
      </div>
      {mode === 'old' && (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => { await vault.changePassword(oldPw, password.current); onDone('ready'); }); }}>
          <Field label={t('Предыдущий пароль')}><PasswordInput autoFocus value={oldPw} onChange={(e) => setOldPw(e.target.value)} /></Field>
          <button className="btn btn-primary wide" disabled={busy || !oldPw}>{busy ? <Spinner text={t('Перешифровка…')} /> : t('Перешифровать ключ новым паролем')}</button>
        </form>
      )}
      {mode === 'recover' && (
        <div>
          {hasOrgKey ? (
            <>
              <p>{t('Администратор восстановит ваш ключ из резервной копии организации. Доступ ко всем записям сохранится. Подтвердите администратору свою личность (например, по телефону).')}</p>
              <button className="btn btn-primary wide" disabled={busy} onClick={() => run(async () => { await vault.requestRecovery(password.current); onDone('recovery_pending'); })}>
                {busy ? <Spinner /> : t('Отправить запрос на восстановление')}
              </button>
            </>
          ) : (
            <p className="error">{t('В организации не настроен ключ восстановления — восстановить ключ невозможно. Остаётся сброс.')}</p>
          )}
        </div>
      )}
      {mode === 'reset' && (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => { await vault.setupKeys(password.current, true); onDone('ready'); }); }}>
          <p className="error">{t('Будет создан новый ключ. Все записи, доступные вам лично, станут недоступны — коллегам придётся поделиться ими заново. Записи, где вы единственный владелец, будут удалены.')}</p>
          <Field label={t('Введите «{word}» для подтверждения', { word: t('СБРОС') })}><input value={confirmReset} onChange={(e) => setConfirmReset(e.target.value)} /></Field>
          <button className="btn btn-danger wide" disabled={busy || confirmReset !== t('СБРОС')}>{busy ? <Spinner /> : t('Сбросить ключ')}</button>
        </form>
      )}
      {error && <div className="error">{error}</div>}
      <button className="btn btn-link" onClick={onLogout}>{t('Выйти')}</button>
    </AuthCard>
  );
}

function NewPasswordFields({ p1, p2, setP1, setP2 }) {
  return (
    <>
      <Field label={t('Новый пароль')} hint={t('Не короче 6 символов, без логина внутри')}>
        <PasswordInput autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} />
      </Field>
      <Field label={t('Повторите новый пароль')}>
        <PasswordInput autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} />
      </Field>
      {p2 && p1 !== p2 && <div className="error">{t('Пароли не совпадают')}</div>}
    </>
  );
}

function ForcedChangeScreen({ me, password, onDone, onLogout }) {
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const { busy, error, run } = useBusy();
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const m = await vault.changeAccountPassword(me, password.current, p1);
      await onDone(p1, m);
    });
  };
  return (
    <AuthCard title={t('Смените пароль')}>
      <p className="muted">
        {t('{name}, вы вошли с временным паролем. Придумайте свой — им же будет защищён ваш ключ шифрования. Администратор его не узнает и не сможет восстановить.', { name: me?.user?.display_name || me?.user?.username })}
      </p>
      <form onSubmit={submit}>
        <NewPasswordFields p1={p1} p2={p2} setP1={setP1} setP2={setP2} />
        {error && <div className="error">{error}</div>}
        <button className="btn btn-primary wide" disabled={busy || p1.length < 6 || p1 !== p2}>
          {busy ? <Spinner text={t('Сохранение…')} /> : t('Сменить пароль и войти')}
        </button>
      </form>
      <button className="btn btn-link" onClick={onLogout}>{t('Выйти')}</button>
    </AuthCard>
  );
}

function ChangePasswordModal({ onClose, onDone }) {
  const toast = useToast();
  const [old, setOld] = useState('');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const { busy, error, run } = useBusy();
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      await vault.changeAccountPassword(vault.getMe(), old, p1);
      toast(t('Пароль изменён. Остальные сеансы завершены.'));
      onDone();
    });
  };
  return (
    <Modal title={t('Смена пароля')} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t('Текущий пароль')}>
          <PasswordInput autoComplete="current-password" value={old} onChange={(e) => setOld(e.target.value)} />
        </Field>
        <NewPasswordFields p1={p1} p2={p2} setP1={setP1} setP2={setP2} />
        {error && <div className="error">{error}</div>}
        <button className="btn btn-primary wide" disabled={busy || !old || p1.length < 6 || p1 !== p2}>
          {busy ? <Spinner text={t('Перешифровка ключа…')} /> : t('Сменить пароль')}
        </button>
      </form>
    </Modal>
  );
}
