import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import * as vault from './vault.js';
import { Field, Modal, PasswordInput, Spinner, downloadJSON, errText, fmtDate, useToast, useConfirm } from './ui';
import Icon from './Icon';
import { t } from './i18n';

export default function AdminView({ me, onMeChange }) {
  const [tab, setTab] = useState('users');
  return (
    <div className="admin">
      <div className="seg">
        <button className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>{t('Пользователи')}</button>
        <button className={tab === 'groups' ? 'active' : ''} onClick={() => setTab('groups')}>{t('Группы')}</button>
        <button className={tab === 'recovery' ? 'active' : ''} onClick={() => setTab('recovery')}>{t('Восстановление доступа')}</button>
        <button className={tab === 'orgkey' ? 'active' : ''} onClick={() => setTab('orgkey')}>{t('Ключ организации')}</button>
      </div>
      {tab === 'users' && <UsersPanel me={me} />}
      {tab === 'groups' && <GroupsPanel />}
      {tab === 'recovery' && <RecoveryPanel me={me} />}
      {tab === 'orgkey' && <OrgKeyPanel me={me} onMeChange={onMeChange} />}
    </div>
  );
}

function RecoveryPanel({ me }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [list, setList] = useState(null);
  const [orgKey, setOrgKey] = useState(null);
  const [keyFile, setKeyFile] = useState(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(() => api.recoveryRequests().then(setList).catch((e) => toast(errText(e), 'error')), [toast]);
  useEffect(() => { load(); }, [load]);

  const unlockKey = async (e) => {
    e.preventDefault();
    setBusy('key');
    try {
      const file = JSON.parse(await keyFile.text());
      const k = await vault.loadRecoveryKey(file, pass);
      setOrgKey(k);
      setPass('');
      toast(t('Ключ организации загружен (только в памяти этой вкладки)'));
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy('');
    }
  };

  const approve = async (r) => {
    if (!(await confirm(t('Подтвердите: вы проверили личность {name} (например, по телефону)?', { name: r.display_name || r.username }), { ok: t('Подтвердить') }))) return;
    setBusy(r.id);
    try {
      await vault.approveRecovery(r, orgKey);
      toast(t('Одобрено. Пользователь должен войти ещё раз.'));
      load();
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy('');
    }
  };

  const reject = async (r) => {
    setBusy(r.id);
    try {
      await api.rejectRecovery(r.id);
      load();
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="panel">
      <p className="muted">
        {t('Если администратор сбросил пользователю пароль, а старый пароль тот не помнит, его ключ восстанавливается из резервной копии, зашифрованной ключом организации. Секретная часть ключа организации хранится только у вас в файле.')}
      </p>
      {!me.org.recovery_key_id && <div className="error">{t('Ключ организации не создан — восстановление невозможно. Создайте его на вкладке «Ключ организации».')}</div>}
      {orgKey ? (
        <div className="notice">{t('Ключ организации загружен: {id}', { id: <span className="mono">{orgKey.keyId}</span> })}
          <button className="btn btn-link" onClick={() => setOrgKey(null)}>{t('выгрузить')}</button></div>
      ) : (
        <form className="inline-form" onSubmit={unlockKey}>
          <Field label={t('Файл ключа организации')}><input type="file" accept=".json" onChange={(e) => setKeyFile(e.target.files[0] || null)} /></Field>
          <Field label={t('Парольная фраза')}><PasswordInput value={pass} onChange={(e) => setPass(e.target.value)} /></Field>
          <button className="btn" disabled={!keyFile || !pass || busy === 'key'}>{busy === 'key' ? <Spinner /> : t('Загрузить ключ')}</button>
        </form>
      )}
      <h3>{t('Запросы')}</h3>
      {!list ? <Spinner /> : list.length === 0 ? <div className="empty">{t('Нет ожидающих запросов')}</div> : (
        <table className="audit">
          <thead><tr><th>{t('Пользователь')}</th><th>{t('Создан')}</th><th>{t('Резервная копия')}</th><th /></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td>{r.display_name} <span className="muted">({r.username})</span></td>
                <td>{fmtDate(r.created_at)}</td>
                <td>{r.escrow ? <span className="mono">{r.escrow_key_id.slice(0, 8)}…</span> : <span className="error">{t('нет')}</span>}</td>
                <td className="nowrap">
                  <button className="btn btn-primary" disabled={!orgKey || !r.escrow || busy === r.id} onClick={() => approve(r)}>{t('Одобрить')}</button>
                  <button className="btn btn-danger-ghost" disabled={busy === r.id} onClick={() => reject(r)}>{t('Отклонить')}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function OrgKeyPanel({ me, onMeChange }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const exists = !!me.org.recovery_key_id;

  const create = async (e) => {
    e.preventDefault();
    if (exists && !(await confirm(t('Заменить ключ организации? Старый файл ключа понадобится для пользователей, которые ещё не входили после замены.'), { ok: t('Заменить'), danger: true }))) return;
    setBusy(true);
    try {
      const file = await vault.createRecoveryKey(p1, exists);
      downloadJSON(`teamvault-recovery-key-${file.key_id.slice(0, 8)}.json`, file);
      setP1('');
      setP2('');
      onMeChange();
      toast(t('Ключ создан, файл скачан. Сохраните его в сейфе.'));
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      {exists ? (
        <p>{t('Текущий ключ организации: {id}', { id: <span className="mono">{me.org.recovery_key_id}</span> })}</p>
      ) : (
        <div className="notice">{t('Ключ организации ещё не создан. Без него пользователь, которому сбросили пароль и который не помнит старый, потеряет доступ к записям.')}</div>
      )}
      <p className="muted">
        {t('Каждый пользователь при входе автоматически сохраняет копию своего ключа, зашифрованную открытым ключом организации. Закрытый ключ организации шифруется вашей парольной фразой и скачивается файлом — на сервере его нет. Храните файл и фразу раздельно (например, файл — в сейфе на флешке, фраза — у второго администратора).')}
      </p>
      <form onSubmit={create} className="narrow">
        <Field label={t('Парольная фраза (не короче 12 символов)')}><PasswordInput value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" /></Field>
        <Field label={t('Повторите')}><PasswordInput value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" /></Field>
        <button className={`btn ${exists ? 'btn-danger' : 'btn-primary'}`} disabled={busy || p1.length < 12 || p1 !== p2}>
          {busy ? <Spinner text={t('Генерация…')} /> : exists ? t('Заменить ключ организации') : t('Создать ключ организации')}
        </button>
      </form>
    </div>
  );
}

function UsersPanel({ me }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [list, setList] = useState(null);
  const [creating, setCreating] = useState(false);
  const [resetting, setResetting] = useState(null);
  const [busy, setBusy] = useState('');

  const load = useCallback(() => api.adminUsers().then(setList).catch((e) => toast(errText(e), 'error')), [toast]);
  useEffect(() => { load(); }, [load]);

  const update = async (u, patch, msg) => {
    setBusy(u.id);
    try {
      await api.updateUser(u.id, { display_name: u.display_name, is_admin: u.is_admin, disabled: u.disabled, ...patch });
      toast(msg);
      load();
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="panel">
      <p className="muted">
        {t('Учётные записи создаёт администратор. Можно потребовать, чтобы пользователь сменил пароль при первом входе.')}
      </p>
      <div className="toolbar">
        <button className="btn btn-primary" onClick={() => setCreating(true)}>{t('Создать пользователя')}</button>
      </div>
      {!list ? <Spinner /> : (
        <table className="audit">
          <thead><tr><th>{t('Логин')}</th><th>{t('Имя')}</th><th>{t('Роль')}</th><th>{t('Статус')}</th><th>{t('Последний вход')}</th><th /></tr></thead>
          <tbody>
            {list.map((u) => {
              const self = u.id === me.user.id;
              return (
                <tr key={u.id}>
                  <td className="mono">{u.username}</td>
                  <td>{u.display_name}</td>
                  <td>{u.is_admin && <span className="badge">{t('админ')}</span>}</td>
                  <td>
                    {u.disabled ? <span className="error">{t('отключён')}</span>
                      : u.must_change_password ? <span className="muted">{t('ждёт смены пароля')}</span>
                        : !u.has_keys ? <span className="muted">{t('ещё не входил')}</span> : t('активен')}
                  </td>
                  <td className="nowrap">{fmtDate(u.last_login_at) || '—'}</td>
                  <td className="nowrap">
                    {!self && (
                      <>
                        <button className="btn" disabled={busy === u.id} onClick={() => setResetting(u)}>{t('Сбросить пароль')}</button>
                        <button className="btn" disabled={busy === u.id}
                          onClick={() => update(u, { is_admin: !u.is_admin }, u.is_admin ? t('Права администратора сняты') : t('Права администратора выданы'))}>
                          {u.is_admin ? t('Снять админа') : t('Сделать админом')}
                        </button>
                        <button className={`btn ${u.disabled ? '' : 'btn-danger-ghost'}`} disabled={busy === u.id}
                          onClick={async () => {
                            if (!u.disabled && !(await confirm(t('Отключить {name}? Все его сеансы будут завершены.', { name: u.username }), { ok: t('Отключить'), danger: true }))) return;
                            update(u, { disabled: !u.disabled }, u.disabled ? t('Учётная запись включена') : t('Учётная запись отключена'));
                          }}>
                          {u.disabled ? t('Включить') : t('Отключить')}
                        </button>
                      </>
                    )}
                    {self && <span className="muted small">{t('это вы')}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {creating && <CreateUserModal onClose={() => setCreating(false)} onDone={() => { setCreating(false); load(); }} />}
      {resetting && <ResetPasswordModal user={resetting} onClose={() => setResetting(null)} onDone={() => { setResetting(null); load(); }} />}
    </div>
  );
}

function CreateUserModal({ onClose, onDone }) {
  const toast = useToast();
  const [f, setF] = useState({ username: '', display_name: '', password: '', is_admin: false, must_change_password: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.createUser({ ...f, username: f.username.trim() });
      toast(f.must_change_password
        ? t('Пользователь {name} создан. Передайте ему временный пароль.', { name: f.username.trim() })
        : t('Пользователь {name} создан. Передайте ему пароль.', { name: f.username.trim() }));
      onDone();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('Новый пользователь')} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label={t('Логин')} hint="a-z, 0-9, «.», «_», «-»"><input value={f.username} onChange={set('username')} autoComplete="off" /></Field>
        <Field label={t('Имя')}><input value={f.display_name} onChange={set('display_name')} /></Field>
        <Field label={f.must_change_password ? t('Временный пароль') : t('Пароль')}
          hint={f.must_change_password ? t('Не короче 6 символов. Пользователь сменит его при первом входе.') : t('Не короче 6 символов.')}>
          <input type="text" value={f.password} onChange={set('password')} autoComplete="off" />
        </Field>
        <label className="check"><input type="checkbox" checked={f.must_change_password} onChange={set('must_change_password')} /> {t('Сменить пароль при первом входе')}</label>
        <label className="check"><input type="checkbox" checked={f.is_admin} onChange={set('is_admin')} /> {t('Администратор')}</label>
        {error && <div className="error">{error}</div>}
        <button className="btn btn-primary wide" disabled={busy || !f.username.trim() || f.password.length < 6}>
          {busy ? <Spinner /> : t('Создать')}
        </button>
      </form>
    </Modal>
  );
}

function ResetPasswordModal({ user, onClose, onDone }) {
  const toast = useToast();
  const [pw, setPw] = useState('');
  const [mustChange, setMustChange] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.resetUserPassword(user.id, pw, mustChange);
      toast(mustChange
        ? t('Пароль {name} сброшен. Передайте ему временный пароль.', { name: user.username })
        : t('Пароль {name} сброшен. Передайте ему новый пароль.', { name: user.username }));
      onDone();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('Сброс пароля: {name}', { name: user.username })} onClose={onClose}>
      <form onSubmit={submit}>
        {user.has_keys && (
          <div className="notice">
            {t('Ключ шифрования пользователя защищён его старым паролем. После входа с новым паролем ему понадобится старый пароль или восстановление через ключ организации — иначе доступ к его записям будет потерян.')}
          </div>
        )}
        <Field label={mustChange ? t('Временный пароль') : t('Новый пароль')} hint={t('Не короче 6 символов. Все сеансы пользователя будут завершены.')}>
          <input type="text" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="off" />
        </Field>
        <label className="check"><input type="checkbox" checked={mustChange} onChange={(e) => setMustChange(e.target.checked)} /> {t('Сменить пароль при первом входе')}</label>
        {error && <div className="error">{error}</div>}
        <button className="btn btn-danger wide" disabled={busy || pw.length < 6}>{busy ? <Spinner /> : t('Сбросить пароль')}</button>
      </form>
    </Modal>
  );
}

function GroupsPanel() {
  const confirm = useConfirm();
  const toast = useToast();
  const [groups, setGroups] = useState(null);
  const [users, setUsers] = useState([]);
  const [name, setName] = useState('');
  const [open, setOpen] = useState(null); // group id with members shown
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => Promise.all([api.adminGroups(), api.adminUsers()])
    .then(([gs, us]) => { setGroups(gs); setUsers(us); })
    .catch((e) => toast(errText(e), 'error')), [toast]);
  useEffect(() => { load(); }, [load]);

  const create = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const g = await api.createGroup(name.trim());
      setName('');
      toast(t('Группа «{name}» создана', { name: g.name }));
      await load();
      setOpen(g.id);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (g) => {
    if (!(await confirm(t('Удалить группу «{name}»? Участники потеряют доступ к записям, которыми делились с группой. Записи, доступные только этой группе, будут удалены.', { name: g.name }), { ok: t('Удалить'), danger: true }))) return;
    try {
      await api.deleteGroup(g.id);
      toast(t('Группа удалена'));
      if (open === g.id) setOpen(null);
      load();
    } catch (err) {
      toast(errText(err), 'error');
    }
  };

  return (
    <div className="panel">
      <p className="muted">
        {t('Записью можно поделиться с группой целиком. Новый участник получает доступ к записям группы автоматически (после своего входа и входа любого участника, у которого уже есть ключ группы). Исключённый — теряет.')}
      </p>
      <form className="inline-form" onSubmit={create}>
        <Field label={t('Новая группа')}><input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Например, devops')} /></Field>
        <button className="btn btn-primary" disabled={busy || !name.trim()}>{t('Создать группу')}</button>
      </form>
      {!groups ? <Spinner /> : groups.length === 0 ? <div className="empty">{t('Групп пока нет')}</div> : (
        <table className="audit">
          <thead><tr><th>{t('Группа')}</th><th>{t('Участников')}</th><th>{t('Ключ группы')}</th><th /></tr></thead>
          <tbody>
            {groups.map((g) => (
              <GroupRow key={g.id} g={g} users={users} open={open === g.id}
                onToggle={() => setOpen(open === g.id ? null : g.id)} onDelete={() => remove(g)} onChanged={load} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function GroupRow({ g, users, open, onToggle, onDelete, onChanged }) {
  const toast = useToast();
  const [members, setMembers] = useState(null);
  const [pick, setPick] = useState('');

  const loadMembers = useCallback(() => api.adminGroupMembers(g.id).then(setMembers).catch((e) => toast(errText(e), 'error')), [g.id, toast]);
  useEffect(() => { if (open) loadMembers(); }, [open, loadMembers]);

  const change = async (fn, msg) => {
    try {
      await fn();
      toast(msg);
      await loadMembers();
      onChanged();
    } catch (err) {
      toast(errText(err), 'error');
    }
  };

  const memberIds = new Set((members || []).map((m) => m.id));
  const candidates = users.filter((u) => !memberIds.has(u.id) && !u.disabled);

  return (
    <>
      <tr>
        <td><button className="btn btn-link" onClick={onToggle}>{open ? '▾' : '▸'} {g.name}</button></td>
        <td>{g.member_count}</td>
        <td>{g.public_key ? t('создан') : <span className="muted">{t('появится при первом «Поделиться»')}</span>}</td>
        <td className="nowrap"><button className="btn btn-danger-ghost" onClick={onDelete}>{t('Удалить')}</button></td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4}>
            {!members ? <Spinner /> : (
              <div className="group-members">
                {members.length === 0 && <div className="muted">{t('В группе никого нет')}</div>}
                <ul className="access-list">
                  {members.map((m) => (
                    <li key={m.id}>
                      <span><Icon name="user" className="muted" /> {m.display_name || m.username} <span className="muted">({m.username})</span>
                        {!m.public_key && <span className="muted small"> — {t('ещё не входил')}</span>}</span>
                      <button className="btn btn-danger-ghost"
                        onClick={() => change(() => api.removeGroupMember(g.id, m.id), t('{user} исключён из «{group}»', { user: m.username, group: g.name }))}>{t('Исключить')}</button>
                    </li>
                  ))}
                </ul>
                <div className="inline-form">
                  <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label={t('Пользователь')}>
                    <option value="">{t('Выберите пользователя…')}</option>
                    {candidates.map((u) => <option key={u.id} value={u.id}>{u.display_name ? `${u.display_name} (${u.username})` : u.username}</option>)}
                  </select>
                  <button className="btn" disabled={!pick}
                    onClick={() => change(async () => { await api.addGroupMember(g.id, pick); setPick(''); }, t('Пользователь добавлен в группу'))}>{t('Добавить')}</button>
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
