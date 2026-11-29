import { useState } from 'react';
import * as vault from './vault.js';
import { parseKdbx, parseKeePassXML } from './keepass';
import { Field, Modal, PasswordInput, Spinner, errText } from './ui';
import { t } from './i18n';

export default function ImportDialog({ onClose, onDone }) {
  const [file, setFile] = useState(null);
  const [password, setPassword] = useState('');
  const [keyFile, setKeyFile] = useState(null);
  const [entries, setEntries] = useState(null);
  const [prefix, setPrefix] = useState('KeePass');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');

  const isKdbx = file && /\.kdbx$/i.test(file.name);

  const parse = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (isKdbx) {
        const kf = keyFile ? await keyFile.arrayBuffer() : null;
        setEntries(await parseKdbx(await file.arrayBuffer(), password, kf));
      } else {
        setEntries(parseKeePassXML(await file.text()));
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const n = await vault.importEntries(entries, prefix.trim(), (done, total) => setProgress({ done, total }));
      onDone(n);
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  const folders = entries ? new Set(entries.map((x) => x.folder).filter(Boolean)).size : 0;

  return (
    <Modal title={t('Импорт из KeePass')} onClose={busy ? undefined : onClose}>
      {!entries ? (
        <form onSubmit={parse}>
          <p className="muted small">
            {t('Файл расшифровывается прямо в браузере, на сервер уходят только зашифрованные записи. Поддерживается {kdbx} (KeePass 2 / KeePassXC) и {xml} (Файл → Экспорт → KeePass XML).', { kdbx: <b>.kdbx</b>, xml: <b>KeePass XML</b> })}
          </p>
          <Field label={t('Файл базы')}><input type="file" accept=".kdbx,.xml" onChange={(e) => { setFile(e.target.files[0] || null); setError(''); }} /></Field>
          {isKdbx && (
            <>
              <Field label={t('Мастер-пароль KeePass')}><PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" /></Field>
              <Field label={t('Ключевой файл (если есть)')}><input type="file" onChange={(e) => setKeyFile(e.target.files[0] || null)} /></Field>
            </>
          )}
          {error && <div className="error">{error}</div>}
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>{t('Отмена')}</button>
            <button className="btn btn-primary" disabled={!file || busy}>{busy ? <Spinner text={t('Открытие базы…')} /> : t('Далее')}</button>
          </div>
        </form>
      ) : (
        <div>
          <p>{t('Найдено записей: {n}, папок: {folders}. Корзина KeePass пропущена.', { n: <b>{entries.length}</b>, folders: <b>{folders}</b> })}</p>
          <Field label={t('Поместить в папку')} hint={t('Структура групп KeePass сохранится внутри этой папки. Оставьте пустым, чтобы импортировать в корень.')}>
            <input value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          </Field>
          <div className="preview">
            {entries.slice(0, 8).map((x, i) => <div key={i}><b>{x.name}</b> <span className="muted">{x.username} {x.folder && `· ${x.folder}`}</span></div>)}
            {entries.length > 8 && <div className="muted">{t('… и ещё {n}', { n: entries.length - 8 })}</div>}
          </div>
          {progress && <progress max={progress.total} value={progress.done} />}
          {error && <div className="error">{error}</div>}
          <div className="modal-foot">
            <button className="btn" disabled={busy} onClick={() => setEntries(null)}>{t('Назад')}</button>
            <button className="btn btn-primary" disabled={busy || entries.length === 0} onClick={run}>
              {busy ? <Spinner text={progress ? `${progress.done} / ${progress.total}` : t('Шифрование…')} /> : t('Импортировать {n}', { n: entries.length })}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
