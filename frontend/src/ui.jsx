import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import Icon from './Icon';
import { getLocale, t } from './i18n';

const ToastCtx = createContext(() => {});
const ConfirmCtx = createContext(async () => false);

/**
 * `const confirm = useConfirm(); if (!(await confirm(text, { ok, danger }))) return;` — the app's own
 * yes/no dialog in place of the browser's window.confirm.
 */
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }) {
  const [ask, setAsk] = useState(null); // { text, ok, danger, resolve }
  const confirm = useCallback((text, { ok, danger } = {}) => new Promise((resolve) => {
    setAsk({ text, ok, danger, resolve });
  }), []);
  const answer = (yes) => { ask.resolve(yes); setAsk(null); };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      {ask && <ConfirmDialog {...ask} onAnswer={answer} />}
    </ConfirmCtx.Provider>
  );
}

function ConfirmDialog({ text, ok, danger, onAnswer }) {
  const okRef = useRef(null);
  useEffect(() => {
    okRef.current?.focus();
    // Capture on document: runs before a dialog underneath (whose Esc listener is on window) sees the key.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onAnswer(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="modal-backdrop confirm-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onAnswer(false)}>
      <div className="modal modal-confirm" role="alertdialog" aria-modal="true" aria-label={t('Подтверждение')}>
        <div className="modal-body">
          <p className="confirm-text">{text}</p>
          <div className="modal-foot">
            <button className="btn" onClick={() => onAnswer(false)}>{t('Отмена')}</button>
            <button ref={okRef} className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => onAnswer(true)}>{ok || t('Продолжить')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const push = useCallback((text, kind = 'info') => {
    const id = Math.random().toString(36).slice(2);
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status">
        {toasts.map((t) => <div key={t.id} className={`toast toast-${t.kind}`}>{t.text}</div>)}
      </div>
    </ToastCtx.Provider>
  );
}

export function Modal({ title, onClose, children, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    ref.current?.querySelector('input, textarea, select, button')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} ref={ref} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          {onClose && <button className="icon-btn" onClick={onClose} aria-label={t('Закрыть')}><Icon name="x" /></button>}
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/** Password field with an eye button that shows / hides what was typed. Takes the usual input props. */
export function PasswordInput(props) {
  const [shown, setShown] = useState(false);
  const label = shown ? t('Скрыть') : t('Показать');
  return (
    <span className="pw-input">
      <input {...props} type={shown ? 'text' : 'password'} />
      <button type="button" className="pw-eye" title={label} aria-label={label} aria-pressed={shown}
        onMouseDown={(e) => e.preventDefault()} /* keep the cursor in the field */
        onClick={() => setShown(!shown)}>
        <Icon name={shown ? 'eyeOff' : 'eye'} />
      </button>
    </span>
  );
}

export function Field({ label, children, hint }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Spinner({ text }) {
  return <div className="spinner-wrap"><span className="spinner" />{text && <span>{text}</span>}</div>;
}

export function errText(e) {
  const map = {
    'invalid username or password': t('Неверный логин или пароль'),
    'too many attempts, try again later': t('Слишком много попыток. Попробуйте позже'),
    'access denied': t('Доступ запрещён'),
    'insufficient permission': t('Недостаточно прав'),
    'conflict: data changed, reload and retry': t('Запись изменил кто-то другой. Обновите и повторите'),
    'not found': t('Не найдено'),
    'account disabled': t('Учётная запись отключена'),
    'password change required': t('Сначала смените пароль'),
    'current password is wrong': t('Текущий пароль неверный'),
    'password must be at least 6 characters': t('Пароль должен быть не короче 6 символов'),
    'password is too long': t('Пароль слишком длинный'),
    'new password must differ from the current one': t('Новый пароль должен отличаться от текущего'),
    'password must not contain the username': t('Пароль не должен содержать логин'),
    'username is already taken': t('Такой логин уже есть'),
    "invalid username: use a-z, 0-9, '.', '_', '-'": t('Логин: только a-z, 0-9, «.», «_», «-»'),
    'group already exists': t('Такая группа уже есть'),
    'group name must be 1-100 characters': t('Название группы: от 1 до 100 символов'),
    'you cannot disable yourself or remove your own admin rights': t('Нельзя отключить себя или снять с себя права администратора'),
    'change your own password from the user menu': t('Свой пароль меняйте кнопкой «Сменить пароль» вверху'),
  };
  return map[e?.message] || e?.message || String(e);
}

export function fmtDate(s) {
  if (!s) return '';
  return new Date(s).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' });
}

let clearTimer = null;
export async function copyText(text, clearAfterMs = 30000) {
  await navigator.clipboard.writeText(text);
  clearTimeout(clearTimer);
  if (clearAfterMs) clearTimer = setTimeout(() => navigator.clipboard.writeText('').catch(() => {}), clearAfterMs);
}

export function downloadBlob(filename, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function downloadJSON(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
