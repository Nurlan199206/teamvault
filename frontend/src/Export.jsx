import { useMemo, useState } from 'react';
import * as vault from './vault.js';
import { PERM } from './vault.js';
import { buildCSV, buildKdbx, buildKeePassXML } from './keepass';
import { Field, Modal, PasswordInput, Spinner, downloadBlob, errText, useConfirm } from './ui';
import { records, t } from './i18n';

const FORMATS = {
  kdbx: { label: 'KeePass (.kdbx) с паролем', ext: 'kdbx', note: 'Зашифрованная база. Открывается в KeePass и KeePassXC, её можно импортировать обратно в TeamVault.' },
  xml: { label: 'KeePass XML без пароля', ext: 'xml', note: 'Импортируется в TeamVault, KeePass и KeePassXC.' },
  csv: { label: 'CSV без пароля', ext: 'csv', note: 'Открывается в Excel; колонки как у KeePassXC.' },
};
const MIN_PASSWORD = 8;

/** Exports the items the user can open. Everything is built in the browser from decrypted data. */
export default function ExportDialog({ items, folder, onClose }) {
  const confirm = useConfirm();
  const [format, setFormat] = useState('kdbx');
  const [scope, setScope] = useState(folder ? 'folder' : 'all');
  const [onlyMine, setOnlyMine] = useState(false);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);

  const list = useMemo(() => {
    const base = scope === 'folder' ? vault.folderItems(items, folder, true) : items.filter((i) => !i.locked && i.data);
    return base.filter((i) => !onlyMine || i.permission === PERM.OWNER);
  }, [items, scope, folder, onlyMine]);
  const locked = items.filter((i) => i.locked).length;
  const plain = format !== 'kdbx';
  const pwOk = !plain ? p1.length >= MIN_PASSWORD && p1 === p2 : true;

  const run = async (e) => {
    e.preventDefault();
    if (plain && !(await confirm(t('Файл будет НЕ зашифрован: {n} с паролями сможет прочитать любой, у кого он окажется. Продолжить?', { n: records(list.length) }), { danger: true }))) return;
    setBusy(true);
    setError('');
    try {
      // Folder paths in the file start below the exported folder ("Infra / DB" exported from "Infra" -> "DB").
      const cut = scope === 'folder' && folder.includes(' / ') ? folder.slice(0, folder.lastIndexOf(' / ') + 3) : '';
      const entries = list.map(({ data: d }) => ({
        name: d.name, username: d.username, password: d.password, url: d.url, notes: d.notes,
        folder: cut && d.folder.startsWith(cut) ? d.folder.slice(cut.length) : d.folder,
      }));
      const stamp = new Date().toISOString().slice(0, 10);
      const base = `teamvault-${scope === 'folder' ? folder.split(' / ').pop().replace(/[\\/:*?"<>|]+/g, '_') + '-' : ''}${stamp}.${FORMATS[format].ext}`;
      let blob;
      if (format === 'kdbx') blob = new Blob([await buildKdbx(entries, p1)], { type: 'application/octet-stream' });
      else if (format === 'xml') blob = new Blob([buildKeePassXML(entries)], { type: 'application/xml' });
      else blob = new Blob([buildCSV(entries)], { type: 'text/csv' });
      downloadBlob(base, blob);
      setDone({ count: entries.length, file: base });
      setP1(''); setP2('');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Modal title={t('Экспорт готов')} onClose={onClose}>
        <p>{t('Записей в файле: {n}. Браузер сохранил его как {file}.', { n: <b>{done.count}</b>, file: <b>{done.file}</b> })}</p>
        {plain && <div className="notice">{t('Файл не зашифрован. Удалите его, когда он станет не нужен, и не пересылайте по почте или в мессенджерах.')}</div>}
        <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>{t('Закрыть')}</button></div>
      </Modal>
    );
  }

  return (
    <Modal title={t('Экспорт')} onClose={busy ? undefined : onClose}>
      <form onSubmit={run}>
        <div className="section-label">{t('Что выгрузить')}</div>
        <label className="check">
          <input type="radio" name="escope" checked={scope === 'all'} onChange={() => setScope('all')} />
          <span>{t('Все доступные мне записи')}</span>
        </label>
        {folder && (
          <label className="check">
            <input type="radio" name="escope" checked={scope === 'folder'} onChange={() => setScope('folder')} />
            <span>{t('Только папку «{folder}» с подпапками', { folder })}</span>
          </label>
        )}
        <label className="check">
          <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} />
          <span>{t('Только записи, где я владелец')}</span>
        </label>

        <div className="section-label">{t('Формат')}</div>
        {Object.entries(FORMATS).map(([k, f]) => (
          <label key={k} className="check">
            <input type="radio" name="eformat" checked={format === k} onChange={() => setFormat(k)} />
            <span>{t(f.label)}</span>
          </label>
        ))}
        <p className="muted small">{t(FORMATS[format].note)}</p>

        {format === 'kdbx' && (
          <>
            <Field label={t('Пароль для файла')} hint={t('Не короче {n} символов. Без него файл не открыть — восстановить его нельзя.', { n: MIN_PASSWORD })}>
              <PasswordInput autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} />
            </Field>
            <Field label={t('Повторите пароль')}>
              <PasswordInput autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} />
            </Field>
            {p2 && p1 !== p2 && <div className="error">{t('Пароли не совпадают')}</div>}
          </>
        )}
        {plain && <div className="notice">{t('Файл будет не зашифрован: все пароли в нём видны открытым текстом.')}</div>}

        <p className="muted small">
          {t('В файл попадут {n}: логин, пароль, URL, заметки и папки. Права доступа и общий доступ не выгружаются.', { n: records(list.length) })}
          {locked > 0 && ` ${t('Ещё {n} пока без ключа (ждут ключ группы) и в файл не попадут.', { n: records(locked) })}`}
        </p>
        {error && <div className="error">{error}</div>}
        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('Отмена')}</button>
          <button className={`btn ${plain ? 'btn-danger' : 'btn-primary'}`} disabled={busy || !list.length || !pwOk}>
            {busy ? <Spinner text={t('Шифрование…')} /> : t('Скачать {n}', { n: records(list.length) })}
          </button>
        </div>
      </form>
    </Modal>
  );
}
