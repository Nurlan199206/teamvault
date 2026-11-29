import { useEffect, useMemo, useState } from 'react';
import { api } from './api';
import * as vault from './vault.js';
import { PERM, permLabel } from './vault.js';
import { Modal, Spinner, errText, useToast, useConfirm } from './ui';
import Icon from './Icon';
import { getLang, t } from './i18n';

export default function ShareDialog({ me, item, onClose, onSaved, onConflict }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [entries, setEntries] = useState(null);
  const [users, setUsers] = useState([]);
  const [groups, setGroups] = useState([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([api.secretAccess(item.id), api.users(), api.groups()])
      .then(([acc, us, gs]) => {
        setEntries(acc.map((a) => ({ principal_type: a.principal_type, principal_id: a.principal_id, permission: a.permission, name: a.name })));
        setUsers(us);
        setGroups(gs);
      })
      .catch((e) => { toast(errText(e), 'error'); onClose(); });
  }, [item.id, toast, onClose]);

  const candidates = useCandidates(q, users, groups, entries);

  const add = (c) => {
    setEntries([...entries, { principal_type: c.t, principal_id: c.id, permission: PERM.READ, name: c.name }]);
    setQ('');
  };
  const setPerm = (i, p) => setEntries(entries.map((e, j) => (j === i ? { ...e, permission: p } : e)));
  const del = (i) => setEntries(entries.filter((_, j) => j !== i));

  const owners = entries?.filter((e) => e.permission === PERM.OWNER).length || 0;
  const selfRemoved = entries && !entries.some((e) => e.principal_type === 'user' && e.principal_id === me.user.id);

  const save = async () => {
    if (selfRemoved && !(await confirm(t('Вы убрали себя из списка — после сохранения запись пропадёт из вашего хранилища. Продолжить?'), { danger: true }))) return;
    setBusy(true);
    try {
      onSaved(await vault.shareSecret(item, entries.map(({ principal_type, principal_id, permission }) => ({ principal_type, principal_id, permission }))));
    } catch (e) {
      toast(errText(e), 'error');
      if (e.status === 409) { onConflict(); onClose(); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('Доступ: {name}', { name: item.data.name })} onClose={onClose} wide>
      {!entries ? <Spinner /> : (
        <>
          <PrincipalSearch q={q} setQ={setQ} candidates={candidates} onPick={add} />
          <ul className="access-list editable">
            {entries.map((e, i) => (
              <li key={e.principal_type + e.principal_id}>
                <span><Icon name={e.principal_type === 'group' ? 'users' : 'user'} className="muted" /> {e.name}{e.principal_type === 'user' && e.principal_id === me.user.id ? ` (${t('вы')})` : ''}</span>
                <select value={e.permission} onChange={(ev) => setPerm(i, Number(ev.target.value))}>
                  {[PERM.READ, PERM.UPDATE, PERM.OWNER].map((p) => <option key={p} value={p}>{permLabel(p)}</option>)}
                </select>
                <button className="icon-btn" title={t('Убрать')} aria-label={t('Убрать')} onClick={() => del(i)}><Icon name="x" /></button>
              </li>
            ))}
          </ul>
          <p className="muted small">
            {t('При сохранении ключ записи перевыпускается: у тех, кого убрали, не останется доступа к новым версиям. Составом групп управляет администратор. Новый участник группы получит доступ автоматически после своего входа и входа любого участника, у которого уже есть ключ группы.')}
          </p>
          {owners === 0 && <div className="error">{t('Нужен хотя бы один владелец')}</div>}
          <div className="modal-foot">
            <button className="btn" onClick={onClose}>{t('Отмена')}</button>
            <button className="btn btn-primary" disabled={busy || owners === 0} onClick={save}>{busy ? <Spinner text={t('Шифрование…')} /> : t('Сохранить')}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------- shared pieces ----------

function useCandidates(q, users, groups, entries, { excludeUserId } = {}) {
  return useMemo(() => {
    if (!entries) return [];
    const has = (t, id) => entries.some((e) => e.principal_type === t && e.principal_id === id);
    const s = q.trim().toLowerCase();
    const match = (...v) => !s || v.some((x) => x && x.toLowerCase().includes(s));
    const gs = groups
      .filter((g) => !has('group', g.id) && match(g.name))
      .map((g) => ({
        t: 'group', id: g.id, name: g.name,
        sub: g.members_with_keys ? t('{n} из {total} участников вошли в TeamVault', { n: g.members_with_keys, total: g.member_count }) : t('никто из группы ещё не входил'),
        disabled: !g.public_key && !g.members_with_keys,
      }));
    const us = users
      .filter((u) => u.id !== excludeUserId && !has('user', u.id) && match(u.username, u.display_name, u.email))
      .map((u) => ({ t: 'user', id: u.id, name: u.display_name || u.username, sub: u.username }));
    return [...gs, ...us].slice(0, 30);
  }, [q, users, groups, entries, excludeUserId, getLang()]); // eslint-disable-line react-hooks/exhaustive-deps
}

function PrincipalSearch({ q, setQ, candidates, onPick }) {
  return (
    <div className="share-add">
      <input placeholder={t('Добавить пользователя или группу…')} value={q} onChange={(e) => setQ(e.target.value)} />
      {q && (
        <ul className="suggest">
          {candidates.length === 0 && <li className="muted">{t('Не найдено. Пользователь появится здесь после первого входа в TeamVault.')}</li>}
          {candidates.map((c) => (
            <li key={c.t + c.id}>
              <button disabled={c.disabled} onClick={() => onPick(c)}>
                <span><Icon name={c.t === 'group' ? 'users' : 'user'} className="muted" /> {c.name}</span>
                <span className="muted small">{c.sub}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- whole folder ----------

/** Grants or revokes access for every item of a folder (and its subfolders) that the user owns. */
export function FolderShareDialog({ me, folder, items, onClose, onDone }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [users, setUsers] = useState(null);
  const [groups, setGroups] = useState([]);
  const [mode, setMode] = useState('grant');
  const [withSub, setWithSub] = useState(true);
  const [entries, setEntries] = useState([]);
  const [q, setQ] = useState('');
  const [progress, setProgress] = useState(null); // { done, total }
  const [result, setResult] = useState(null);

  useEffect(() => {
    Promise.all([api.users(), api.groups()])
      .then(([us, gs]) => { setUsers(us); setGroups(gs); })
      .catch((e) => { toast(errText(e), 'error'); onClose(); });
  }, [toast, onClose]);

  const scope = useMemo(() => vault.folderItems(items, folder, withSub), [items, folder, withSub]);
  const owned = scope.filter((i) => i.permission === PERM.OWNER).length;
  const candidates = useCandidates(q, users || [], groups, entries, { excludeUserId: me.user.id });
  const hasSub = items.some((i) => i.data?.folder?.startsWith(folder + ' / '));

  const add = (c) => {
    setEntries([...entries, { principal_type: c.t, principal_id: c.id, permission: PERM.READ, name: c.name }]);
    setQ('');
  };
  const setPerm = (i, p) => setEntries(entries.map((e, j) => (j === i ? { ...e, permission: p } : e)));
  const del = (i) => setEntries(entries.filter((_, j) => j !== i));

  const run = async () => {
    const who = entries.map((e) => e.name).join(', ');
    const vars = { who, n: owned, folder };
    const ask = mode === 'grant'
      ? t('Выдать доступ {who} для {n} записей папки «{folder}»?', vars)
      : t('Забрать доступ у {who} для {n} записей папки «{folder}»?', vars);
    if (!(await confirm(ask, { ok: mode === 'grant' ? t('Выдать доступ') : t('Забрать доступ'), danger: mode !== 'grant' }))) return;
    setProgress({ done: 0, total: scope.length });
    try {
      const r = await vault.shareFolder(scope, entries.map(({ principal_type, principal_id, permission }) => ({ principal_type, principal_id, permission })),
        mode, (done, total) => setProgress({ done, total }));
      setResult(r);
      onDone();
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setProgress(null);
    }
  };

  const title = t('Доступ к папке: {name}', { name: folder.split(' / ').pop() });
  if (result) {
    return (
      <Modal title={title} onClose={onClose}>
        <p>{t('Готово. Изменено записей: {n}', { n: <b>{result.updated}</b> })}
          {result.unchanged > 0 && t(', без изменений: {n}', { n: result.unchanged })}
          {result.notOwner > 0 && t(', пропущено (вы не владелец): {n}', { n: result.notOwner })}.</p>
        {result.failed.length > 0 && (
          <div className="error">
            {t('Не удалось изменить: {n}', { n: result.failed.length })}
            <ul>{result.failed.slice(0, 10).map(({ item, error }) => <li key={item.id}>{item.data.name} — {errText(error)}</li>)}</ul>
          </div>
        )}
        <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>{t('Закрыть')}</button></div>
      </Modal>
    );
  }

  return (
    <Modal title={title} onClose={progress ? undefined : onClose} wide>
      {!users ? <Spinner /> : (
        <>
          <p className="muted">
            {t('Папка {folder}: записей {n}, из них вы владелец {owned}. Изменить доступ можно только к своим записям.', { folder: <b>{folder}</b>, n: scope.length, owned })}
          </p>
          <div className="seg small">
            <button className={mode === 'grant' ? 'active' : ''} onClick={() => setMode('grant')}>{t('Выдать доступ')}</button>
            <button className={mode === 'revoke' ? 'active' : ''} onClick={() => setMode('revoke')}>{t('Забрать доступ')}</button>
          </div>
          {hasSub && (
            <label className="check"><input type="checkbox" checked={withSub} onChange={(e) => setWithSub(e.target.checked)} /> {t('Включая подпапки')}</label>
          )}
          <PrincipalSearch q={q} setQ={setQ} candidates={candidates} onPick={add} />
          <ul className="access-list editable">
            {entries.map((e, i) => (
              <li key={e.principal_type + e.principal_id}>
                <span><Icon name={e.principal_type === 'group' ? 'users' : 'user'} className="muted" /> {e.name}</span>
                {mode === 'grant' && (
                  <select value={e.permission} onChange={(ev) => setPerm(i, Number(ev.target.value))}>
                    {[PERM.READ, PERM.UPDATE, PERM.OWNER].map((p) => <option key={p} value={p}>{permLabel(p)}</option>)}
                  </select>
                )}
                <button className="icon-btn" title={t('Убрать')} aria-label={t('Убрать')} onClick={() => del(i)}><Icon name="x" /></button>
              </li>
            ))}
          </ul>
          <p className="muted small">
            {mode === 'grant'
              ? t('Выбранные получат указанные права на каждую запись папки; если доступ уже был, права заменятся. Остальной доступ не меняется.')
              : t('У выбранных доступ к записям папки будет убран. Свой доступ так убрать нельзя.')}
            {' '}{t('Ключ каждой изменённой записи перевыпускается. Новые записи, которые создадут в этой папке или перенесут в неё, получат такой же доступ автоматически.')}
          </p>
          {progress && <progress max={progress.total} value={progress.done} />}
          <div className="modal-foot">
            <button className="btn" disabled={!!progress} onClick={onClose}>{t('Отмена')}</button>
            <button className={`btn ${mode === 'grant' ? 'btn-primary' : 'btn-danger'}`} disabled={!!progress || entries.length === 0 || owned === 0} onClick={run}>
              {progress ? <Spinner text={`${progress.done} / ${progress.total}`} /> : mode === 'grant' ? t('Выдать доступ к {n} записям', { n: owned }) : t('Забрать доступ к {n} записям', { n: owned })}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
