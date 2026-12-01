import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import * as vault from './vault.js';
import { PERM, permLabel } from './vault.js';
import { generatePassword } from './crypto';
import { Field, Modal, Spinner, copyText, errText, fmtDate, useToast, useConfirm } from './ui';
import ShareDialog, { FolderShareDialog } from './Share';
import ImportDialog from './Import';
import ExportDialog from './Export';
import Icon from './Icon';
import { getLocale, t } from './i18n';

// How often an open vault checks the server for changes made by other users.
const SYNC_INTERVAL_MS = 10_000;

// Widths of the left sidebar and the right-hand detail panel, resized by dragging their inner edge.
// What the user chose is kept in the browser; the shown width is clamped to the current window, so a
// narrow window does not overwrite the preference.
const DETAIL_KEY = 'tv.detailWidth';
const DETAIL_DEFAULT = 480;
const DETAIL_MIN = 320;
const SIDE_KEY = 'tv.sidebarWidth';
const PIN_KEY = 'tv.detailPinned';
const SIDE_DEFAULT = 240;
const SIDE_MIN = 180;
const SIDE_MAX = 520;
const LIST_MIN = 260;
const SPLITTER = 6;

const clamp = (w, min, max) => Math.round(Math.min(Math.max(w, min), Math.max(min, max)));

/**
 * One resizable panel. `edge` is where the panel sits: 'left' grows when dragged right, 'right' grows
 * when dragged left. `maxFor(total)` gives the largest width that still leaves room for the rest.
 */
function useResizable({ key, def, min, maxFor, edge, containerRef }) {
  const [pref, setPref] = useState(() => Number(localStorage.getItem(key)) || def);
  const [total, setTotal] = useState(() => window.innerWidth);
  const measure = () => containerRef.current?.getBoundingClientRect().width || window.innerWidth;
  const fit = (w, t = measure()) => clamp(w, min, maxFor(t));
  const width = fit(pref, total);
  const save = (w) => { try { localStorage.setItem(key, String(w)); } catch { /* storage disabled */ } };

  useEffect(() => {
    const onResize = () => setTotal(measure());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const box = containerRef.current.getBoundingClientRect();
    let last = width;
    const move = (ev) => {
      last = fit(edge === 'right' ? box.right - ev.clientX : ev.clientX - box.left);
      setPref(last);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
      save(last);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    document.body.classList.add('resizing');
  };

  const onKeyDown = (e) => {
    const step = e.shiftKey ? 80 : 20;
    const grow = edge === 'right' ? 'ArrowLeft' : 'ArrowRight';
    const shrink = edge === 'right' ? 'ArrowRight' : 'ArrowLeft';
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    const w = fit(width + (e.key === grow ? step : -step));
    setPref(w);
    save(w);
  };

  const reset = () => {
    const w = fit(def);
    setPref(w);
    save(w);
  };

  return { width, onPointerDown, onKeyDown, reset };
}

function usePanelWidths(containerRef, detailOpen) {
  const side = useResizable({
    key: SIDE_KEY, def: SIDE_DEFAULT, min: SIDE_MIN, edge: 'left', containerRef,
    // leave room for the list, and for the detail panel when it is open
    maxFor: (t) => Math.min(SIDE_MAX, t - LIST_MIN - (detailOpen ? DETAIL_MIN + SPLITTER : 0)),
  });
  const detail = useResizable({
    key: DETAIL_KEY, def: DETAIL_DEFAULT, min: DETAIL_MIN, edge: 'right', containerRef,
    maxFor: (t) => t - side.width - LIST_MIN - SPLITTER,
  });
  return { side, detail };
}

export default function VaultView({ me }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [items, setItems] = useState(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState({ kind: 'all' });
  const [selectedId, setSelectedId] = useState(null);
  // The detail panel opens when an item is clicked and closes with the selection; pinned, it stays
  // on screen even with nothing selected (remembered in the browser).
  const [pinned, setPinned] = useState(() => { try { return localStorage.getItem(PIN_KEY) === '1'; } catch { return false; } });
  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    try { localStorage.setItem(PIN_KEY, next ? '1' : '0'); } catch { /* storage disabled */ }
  };
  const [editing, setEditing] = useState(null); // null | 'new' | item
  const [itemMoving, setItemMoving] = useState(null); // { item, target? } to move to another folder
  const [dragItem, setDragItem] = useState(null); // item being dragged onto the folder tree
  const [sharing, setSharing] = useState(null);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const vaultRef = useRef(null);
  const [menu, setMenu] = useState(null); // { x, y, item | null, folder? }
  const [folderSharing, setFolderSharing] = useState(null); // folder path
  const [folderDeleting, setFolderDeleting] = useState(null); // folder path
  const [folderCreating, setFolderCreating] = useState(null); // { parent } for a new folder
  const [folderMoving, setFolderMoving] = useState(null); // { from, target } after a drag and drop
  const [folderRenaming, setFolderRenaming] = useState(null); // folder path
  const [treeVersion, setTreeVersion] = useState(0); // remounts the tree after its open/closed state was remapped
  const [emptyFolders, setEmptyFolders] = useEmptyFolders(me.user.id);

  const reload = useCallback(async () => {
    try {
      await vault.refreshGroupKeys();
      setItems(await vault.loadSecrets());
    } catch (e) {
      toast(errText(e), 'error');
      setItems((x) => x || []);
    }
  }, [toast]);

  useEffect(() => { reload(); }, [reload]);

  // Live sync: other users' changes show up without pressing "refresh".
  const itemsRef = useRef(null);
  itemsRef.current = items;
  const selectedRef = useRef(null);
  selectedRef.current = selectedId;
  useEffect(() => {
    let stopped = false;
    let running = false;
    const sync = async () => {
      if (running || stopped || document.hidden || !itemsRef.current) return;
      running = true;
      try {
        const before = itemsRef.current;
        const res = await vault.syncSecrets(before);
        // If the user saved something meanwhile, skip this round; the next one reconciles.
        if (stopped || itemsRef.current !== before) return;
        if (res.changed.length || res.added || res.removed || res.items.some((x, i) => x !== before[i])) {
          setItems(res.items);
        }
        const sel = selectedRef.current;
        if (sel && res.changed.includes(sel)) {
          const it = res.items.find((x) => x.id === sel);
          toast(t('Запись «{name}» изменена другим пользователем — показана новая версия', { name: it?.data?.name || '' }));
        } else if (sel && !res.items.some((x) => x.id === sel)) {
          setSelectedId(null);
          toast(t('Открытая запись удалена или доступ к ней закрыт'));
        }
      } catch {
        // network hiccup or session expired (the 401 handler takes over); try again next tick
      } finally {
        running = false;
      }
    };
    const timer = setInterval(sync, SYNC_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) sync(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [toast]);

  const folders = useMemo(() => {
    const s = new Set();
    const addPath = (path) => {
      const parts = (path || '').split(' / ').filter(Boolean);
      parts.forEach((_, n) => s.add(parts.slice(0, n + 1).join(' / '))); // include parent folders
    };
    (items || []).forEach((i) => addPath(i.data?.folder));
    emptyFolders.forEach(addPath); // folders created here that have no items yet
    return [...s].sort((a, b) => a.localeCompare(b, getLocale()));
  }, [items, emptyFolders]);

  // A new folder stops being "empty" once an item lands in it (or below it).
  useEffect(() => {
    if (!items || !emptyFolders.length) return;
    const used = (f) => items.some((i) => i.data?.folder === f || i.data?.folder?.startsWith(f + ' / '));
    const left = emptyFolders.filter((f) => !used(f));
    if (left.length !== emptyFolders.length) setEmptyFolders(left);
  }, [items, emptyFolders, setEmptyFolders]);

  const isShared = (i) => i.access_count > 1 || i.keys.some((k) => k.principal_type === 'group');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (items || [])
      .filter((i) => {
        if (filter.kind === 'mine' && i.permission !== PERM.OWNER) return false;
        if (filter.kind === 'shared' && !isShared(i)) return false;
        if (filter.kind === 'folder' && i.data?.folder !== filter.folder && !i.data?.folder?.startsWith(`${filter.folder} / `)) return false;
        if (!q) return true;
        const d = i.data;
        return !d || [d.name, d.username, d.url, d.folder, d.notes].some((v) => v && v.toLowerCase().includes(q));
      })
      .sort((a, b) => (a.data?.name || '').localeCompare(b.data?.name || '', getLocale()));
  }, [items, query, filter]);

  const searchRef = useRef(null);
  const selected = items?.find((i) => i.id === selectedId) || null;
  const showDetail = pinned || !!selected;
  const { side: sideWidth, detail: detailWidth } = usePanelWidths(vaultRef, showDetail);

  // The detail panel closes on Esc and on a click anywhere outside it: the top tabs, the sidebar,
  // free space in the list. Clicking another item switches to it; clicks in dialogs, the right-click
  // menu, the search box and the panel itself keep it open. A pinned panel stays, empty.
  useEffect(() => {
    if (!selectedId) return undefined;
    const busy = () => document.querySelector('.modal-backdrop, .ctx-menu');
    const onKey = (e) => {
      if (e.key !== 'Escape' || busy()) return;
      if (e.target.closest?.('input, textarea, select')) return;
      setSelectedId(null);
    };
    const onDown = (e) => {
      if (e.button !== 0 || busy()) return;
      if (e.target.closest?.('.detail, .items li, .splitter, .list-head, .toasts')) return;
      setSelectedId(null);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [selectedId]);

  const upsert = (item) => setItems((list) => {
    const rest = (list || []).filter((x) => x.id !== item.id);
    return [...rest, item];
  });

  const remove = async (item) => {
    if (!(await confirm(t('Удалить «{name}» для всех, у кого есть доступ?', { name: item.data.name }), { ok: t('Удалить'), danger: true }))) return;
    try {
      await api.deleteSecret(item.id);
      setItems((l) => l.filter((x) => x.id !== item.id));
      setSelectedId(null);
      toast(t('Запись удалена'));
    } catch (e) {
      toast(errText(e), 'error');
    }
  };

  // A folder got a new path (moved or renamed): carry over everything that refers to it by path.
  const afterRelocate = (from, path) => {
    const remap = (x) => (x === from || x.startsWith(from + ' / ') ? path + x.slice(from.length) : x);
    setEmptyFolders(emptyFolders.map(remap));
    if (filter.kind === 'folder') setFilter({ kind: 'folder', folder: remap(filter.folder) });
    try {
      const open = JSON.parse(localStorage.getItem(EXPANDED_KEY)) || [];
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...new Set(open.map(remap))]));
      setTreeVersion((v) => v + 1);
    } catch { /* storage disabled */ }
    reload();
  };

  if (!items) return <div className="center"><Spinner text={t('Расшифровка хранилища…')} /></div>;

  return (
    <div className={`vault ${showDetail ? '' : 'no-detail'}`} ref={vaultRef} style={{ '--detail-w': `${detailWidth.width}px`, '--side-w': `${sideWidth.width}px` }}>
      <div className="side-splitter" role="separator" aria-orientation="vertical" aria-label={t('Ширина левого меню')}
        aria-valuenow={sideWidth.width} tabIndex={0} title={t('Потяните, чтобы изменить ширину. Двойной щелчок — сбросить.')}
        onPointerDown={sideWidth.onPointerDown} onKeyDown={sideWidth.onKeyDown} onDoubleClick={sideWidth.reset} />
      <aside className="sidebar">
        <button className="btn btn-primary wide" onClick={() => setEditing('new')}><Icon name="plus" /> {t('Новая запись')}</button>
        <div className="side-actions">
          <button className="btn" onClick={() => setImporting(true)} title={t('Импорт из KeePass (.kdbx или XML)')}><Icon name="import" /> {t('Импорт')}</button>
          <button className="btn" onClick={() => setExporting(true)} title={t('Экспорт в KeePass (.kdbx), XML или CSV')}><Icon name="export" /> {t('Экспорт')}</button>
        </div>
        <nav className="side-nav">
          <SideItem active={filter.kind === 'all'} onClick={() => setFilter({ kind: 'all' })} icon="list" label={t('Все записи')} count={items.length} />
          <SideItem active={filter.kind === 'mine'} onClick={() => setFilter({ kind: 'mine' })} icon="crown" label={t('Я владелец')} count={items.filter((i) => i.permission === PERM.OWNER).length} />
          <SideItem active={filter.kind === 'shared'} onClick={() => setFilter({ kind: 'shared' })} icon="users" label={t('Общие')} count={items.filter(isShared).length} />
          <div className="side-title side-title-row">
            <span>{t('Папки')}</span>
            <button className="icon-btn" title={t('Новая папка')} aria-label={t('Новая папка')} onClick={() => setFolderCreating({ parent: '' })}>
              <Icon name="folderPlus" size={15} />
            </button>
          </div>
          <FolderTree key={treeVersion} folders={folders} items={items} empty={emptyFolders} onMove={(from, target) => setFolderMoving({ from, target })} onRename={setFolderRenaming}
            dragItem={dragItem} onItemDragEnd={() => setDragItem(null)} onDropItem={(item, target) => setItemMoving({ item, target })} active={filter.kind === 'folder' ? filter.folder : null}
            onSelect={(f) => setFilter({ kind: 'folder', folder: f })}
            onMenu={(e, f) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, folder: f }); }} />
        </nav>
      </aside>

      <section className="list">
        <div className="list-head">
          <div className="search-box">
            <input ref={searchRef} className="search" placeholder={t('Поиск по названию, логину, URL…')} value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); } }} />
            {query && (
              <button type="button" className="icon-btn search-clear" title={t('Очистить поиск')} aria-label={t('Очистить поиск')}
                onClick={() => { setQuery(''); searchRef.current?.focus(); }}>
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2 2 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
              </button>
            )}
          </div>
          {filter.kind === 'folder' && (
            <button className="btn" title={t('Выдать или забрать доступ ко всем записям папки «{folder}»', { folder: filter.folder })} onClick={() => setFolderSharing(filter.folder)}>
              <Icon name="share" /> {t('Поделиться папкой')}
            </button>
          )}
          <button className="icon-btn" title={t('Обновить')} aria-label={t('Обновить')} onClick={reload}><Icon name="refresh" /></button>
        </div>
        {visible.length === 0 && <div className="empty">{filter.kind === 'folder' && !query.trim() ? t('Папка пустая. Создайте в ней запись или подпапку.') : items.length ? t('Ничего не найдено') : t('Пока пусто. Создайте запись или импортируйте базу KeePass.')}</div>}
        <ul className="items" onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, item: null }); }}>
          {visible.map((i) => (
            <li key={i.id} className={i.id === selectedId ? 'selected' : ''} onClick={() => setSelectedId(i.id)}
              draggable={!i.locked && i.permission >= PERM.UPDATE}
              onDragStart={(e) => {
                e.dataTransfer.setData(ITEM_DRAG_TYPE, i.id);
                e.dataTransfer.effectAllowed = 'move';
                setDragItem(i);
              }}
              onDragEnd={() => setDragItem(null)}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setSelectedId(i.id); setMenu({ x: e.clientX, y: e.clientY, item: i }); }}>
              {i.locked ? (
                <div className="item-main"><div className="item-name muted"><Icon name="lock" size={14} /> {t('Нет ключа (ожидает выдачи ключа группы)')}</div></div>
              ) : (
                <div className="item-main">
                  <div className="item-name">{i.data.name}</div>
                  <div className="item-sub">{i.data.username}{i.data.folder && <span className="folder-tag">{i.data.folder}</span>}</div>
                </div>
              )}
              <div className="item-badges">
                {isShared(i) && <span className="badge badge-icon" title={t('Общая запись')}><Icon name="users" size={13} /></span>}
                {i.permission < PERM.OWNER && <span className="badge">{permLabel(i.permission)}</span>}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {showDetail && <div className="splitter" role="separator" aria-orientation="vertical" aria-label={t('Ширина панели записи')}
        aria-valuenow={detailWidth.width} tabIndex={0} title={t('Потяните, чтобы изменить ширину. Двойной щелчок — сбросить.')}
        onPointerDown={detailWidth.onPointerDown} onKeyDown={detailWidth.onKeyDown} onDoubleClick={detailWidth.reset} />}

      {showDetail && (
        <section className="detail">
          <div className="detail-tools">
            <button className={`icon-btn detail-pin ${pinned ? 'on' : ''}`} aria-pressed={pinned}
              title={pinned ? t('Открепить панель') : t('Закрепить панель')} aria-label={pinned ? t('Открепить панель') : t('Закрепить панель')}
              onClick={togglePin}><Icon name="pin" /></button>
            {!pinned && <button className="icon-btn detail-close" title={t('Закрыть (Esc)')} aria-label={t('Закрыть')} onClick={() => setSelectedId(null)}><Icon name="x" /></button>}
          </div>
          {!selected
            ? <div className="empty">{t('Выберите запись в списке')}</div>
            : !selected.locked
              ? <Detail key={selected.id + selected.version} item={selected} onEdit={() => setEditing(selected)} onShare={() => setSharing(selected)} onDelete={() => remove(selected)} />
              : <div className="empty">{t('Запись станет доступна, когда участник группы выдаст вам ключ группы (это происходит автоматически при его входе).')}</div>}
        </section>
      )}

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}
          actions={menu.folder
            ? [
              { label: t('Поделиться папкой…'), icon: 'share', run: () => setFolderSharing(menu.folder) },
              { label: t('Новая запись в папке'), icon: 'plus', run: () => { setFilter({ kind: 'folder', folder: menu.folder }); setEditing('new'); } },
              { label: t('Новая подпапка…'), icon: 'folderPlus', run: () => setFolderCreating({ parent: menu.folder }) },
              { label: t('Переименовать…'), icon: 'pencil', run: () => setFolderRenaming(menu.folder) },
              { sep: true },
              { label: t('Удалить папку…'), icon: 'trash', danger: true, run: () => setFolderDeleting(menu.folder) },
            ]
            : itemActions(menu.item, { onNew: () => setEditing('new'), onEdit: setEditing, onMove: (item) => setItemMoving({ item }), onShare: setSharing, onDelete: remove, toast })} />
      )}
      {folderDeleting && (
        <DeleteFolderDialog folder={folderDeleting} items={items} onClose={() => setFolderDeleting(null)}
          onDone={(mode) => {
            const f = folderDeleting;
            const inside = (x) => x === f || x.startsWith(f + ' / ');
            const up = f.includes(' / ') ? f.slice(0, f.lastIndexOf(' / ')) : '';
            // Empty folders created here: dropped, or (when items move up) moved up with them.
            setEmptyFolders(emptyFolders.flatMap((x) => {
              if (!inside(x)) return [x];
              if (mode !== 'move' || x === f) return [];
              return [[up, x.slice(f.length + 3)].filter(Boolean).join(' / ')];
            }));
            // The open folder (or one inside it) is gone: show where its items went.
            if (filter.kind === 'folder' && (filter.folder === f || filter.folder.startsWith(f + ' / '))) {
              const parent = f.includes(' / ') ? f.slice(0, f.lastIndexOf(' / ')) : '';
              setFilter(mode === 'move' && parent ? { kind: 'folder', folder: parent } : { kind: 'all' });
            }
            setSelectedId(null);
            reload();
          }} />
      )}
      {folderMoving && (
        <MoveFolderDialog from={folderMoving.from} target={folderMoving.target} items={items} folders={folders}
          onClose={() => setFolderMoving(null)}
          onDone={(path) => afterRelocate(folderMoving.from, path)} />
      )}
      {folderRenaming && (
        <RenameFolderDialog folder={folderRenaming} items={items} folders={folders}
          onClose={() => setFolderRenaming(null)} onDone={(path) => afterRelocate(folderRenaming, path)} />
      )}
      {folderCreating && (
        <NewFolderDialog parent={folderCreating.parent} folders={folders} onClose={() => setFolderCreating(null)}
          onCreate={(path) => {
            setEmptyFolders([...emptyFolders, path]);
            setFilter({ kind: 'folder', folder: path }); // selects it and opens its parents in the tree
            setSelectedId(null);
            setFolderCreating(null);
            toast(t('Папка «{path}» создана. Она появится у других, когда в ней будет запись.', { path }));
          }} />
      )}
      {itemMoving && (
        <MoveItemDialog item={itemMoving.item} initial={itemMoving.target} items={items} folders={folders} onClose={() => setItemMoving(null)}
          onSaved={(it) => {
            upsert(it); setItemMoving(null);
            toast(it.inherited ? t('Сохранено. Доступ выдан как у папки «{folder}»: {n}', { folder: it.data.folder, n: it.inherited }) : t('Сохранено'));
          }}
          onConflict={reload} />
      )}
      {folderSharing && (
        <FolderShareDialog me={me} folder={folderSharing} items={items} onClose={() => setFolderSharing(null)} onDone={reload} />
      )}

      {editing && (
        <Editor item={editing === 'new' ? null : editing} items={items || []} folders={folders} defaultFolder={filter.kind === 'folder' ? filter.folder : ''}
          onClose={() => setEditing(null)}
          onSaved={(it) => {
            upsert(it); setSelectedId(it.id); setEditing(null);
            toast(it.inherited ? t('Сохранено. Доступ выдан как у папки «{folder}»: {n}', { folder: it.data.folder, n: it.inherited }) : t('Сохранено'));
          }}
          onConflict={reload} />
      )}
      {sharing && (
        <ShareDialog me={me} item={sharing} onClose={() => setSharing(null)}
          onSaved={(it) => { if (it) upsert(it); else { setItems((l) => l.filter((x) => x.id !== sharing.id)); setSelectedId(null); } setSharing(null); toast(t('Доступ обновлён')); }}
          onConflict={reload} />
      )}
      {exporting && <ExportDialog items={items} folder={filter.kind === 'folder' ? filter.folder : null} onClose={() => setExporting(false)} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} onDone={(n) => { setImporting(false); toast(t('Импортировано записей: {n}', { n })); reload(); }} />}
    </div>
  );
}

// ---------- creating a folder ----------

/**
 * Folders exist only inside the encrypted items, so a new folder with no items yet is kept in this
 * browser (per user) until the first item is put into it.
 */
function useEmptyFolders(userId) {
  const key = `tv.emptyFolders.${userId}`;
  const [list, setList] = useState(() => {
    try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; }
  });
  const save = useCallback((next) => {
    const uniq = [...new Set(next)];
    setList(uniq);
    try { localStorage.setItem(key, JSON.stringify(uniq)); } catch { /* storage full or disabled */ }
  }, [key]);
  return [list, save];
}

function NewFolderDialog({ parent, folders, onClose, onCreate }) {
  const [name, setName] = useState('');
  const clean = name.split('/').map((p) => p.trim()).filter(Boolean).join(' / ');
  const path = [parent, clean].filter(Boolean).join(' / ');
  const exists = !!clean && folders.includes(path);
  const submit = (e) => {
    e.preventDefault();
    if (clean && !exists) onCreate(path);
  };
  return (
    <Modal title={parent ? t('Новая подпапка') : t('Новая папка')} onClose={onClose}>
      <form onSubmit={submit}>
        {parent && <p className="muted">{t('В папке {folder}', { folder: <b>{parent}</b> })}</p>}
        <Field label={t('Название')} hint={t('Можно сразу несколько уровней через «/», например: Prod / DB')}>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
        </Field>
        {exists && <div className="error">{t('Такая папка уже есть')}</div>}
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>{t('Отмена')}</button>
          <button className="btn btn-primary" disabled={!clean || exists}>{t('Создать')}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- deleting a folder ----------

function DeleteFolderDialog({ folder, items, onClose, onDone }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [mode, setMode] = useState('move');
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const scope = useMemo(() => vault.folderItems(items, folder, true), [items, folder]);
  const parent = folder.includes(' / ') ? folder.slice(0, folder.lastIndexOf(' / ')) : '';
  const subCount = new Set(scope.map((i) => i.data.folder).filter((f) => f !== folder)).size;
  const allowed = scope.filter((i) => (mode === 'delete' ? i.permission === PERM.OWNER : i.permission >= PERM.UPDATE)).length;
  const name = folder.split(' / ').pop();

  if (scope.length === 0 && !result && !progress) {
    return (
      <Modal title={t('Удалить папку «{name}»', { name })} onClose={onClose}>
        <p className="muted">{t('Папка {folder} пустая.', { folder: <b>{folder}</b> })}</p>
        <div className="modal-foot">
          <button className="btn" onClick={onClose}>{t('Отмена')}</button>
          <button className="btn btn-danger" onClick={() => { onDone('empty'); onClose(); }}>{t('Удалить папку')}</button>
        </div>
      </Modal>
    );
  }

  const run = async () => {
    if (mode === 'delete' && !(await confirm(t('Удалить {n} записей папки «{folder}» для всех, у кого есть к ним доступ? Это нельзя отменить.', { n: allowed, folder }), { ok: t('Удалить'), danger: true }))) return;
    setProgress({ done: 0, total: scope.length });
    try {
      const r = await vault.deleteFolder(items, folder, mode, (done, total) => setProgress({ done, total }));
      setResult(r);
      onDone(mode);
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setProgress(null);
    }
  };

  if (result) {
    const left = result.skipped + result.failed.length;
    return (
      <Modal title={t('Папка «{name}»', { name })} onClose={onClose}>
        <p>{mode === 'move' ? t('Перенесено записей: {n}', { n: <b>{result.done}</b> }) : t('Удалено записей: {n}', { n: <b>{result.done}</b> })}
          {result.skipped > 0 && t(', пропущено (нет прав): {n}', { n: result.skipped })}.</p>
        {left > 0 && <p className="muted">{t('Пропущенные записи остались в папке, поэтому она не исчезнет.')}</p>}
        {result.failed.length > 0 && (
          <div className="error">
            {t('Не удалось: {n}', { n: result.failed.length })}
            <ul>{result.failed.slice(0, 10).map(({ item, error }) => <li key={item.id}>{item.data.name} — {errText(error)}</li>)}</ul>
          </div>
        )}
        <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>{t('Закрыть')}</button></div>
      </Modal>
    );
  }

  return (
    <Modal title={t('Удалить папку «{name}»', { name })} onClose={progress ? undefined : onClose}>
      <p className="muted">
        {t('Папка {folder}: записей {n}', { folder: <b>{folder}</b>, n: scope.length })}{subCount > 0 && t(', подпапок {n}', { n: subCount })}.
      </p>
      <label className="check">
        <input type="radio" name="fdel" checked={mode === 'move'} onChange={() => setMode('move')} />
        <span>{parent ? t('Удалить только папку, записи перенести в «{parent}»', { parent }) : t('Удалить только папку, записи перенести в корень')}{subCount > 0 && ` ${t('(вместе с подпапками)')}`}</span>
      </label>
      <label className="check">
        <input type="radio" name="fdel" checked={mode === 'delete'} onChange={() => setMode('delete')} />
        <span>{subCount > 0 ? t('Удалить папку вместе со всеми записями и подпапками') : t('Удалить папку вместе со всеми записями')}</span>
      </label>
      <p className="muted small">
        {mode === 'move'
          ? t('Перенести можно записи, где у вас есть право «Редактирование» или «Владелец»: {n} из {total}.', { n: allowed, total: scope.length })
          : t('Удалить можно только свои записи: {n} из {total}. Они удалятся у всех, с кем ими поделились.', { n: allowed, total: scope.length })}
      </p>
      {progress && <progress max={progress.total} value={progress.done} />}
      <div className="modal-foot">
        <button className="btn" disabled={!!progress} onClick={onClose}>{t('Отмена')}</button>
        <button className={`btn ${mode === 'delete' ? 'btn-danger' : 'btn-primary'}`} disabled={!!progress || allowed === 0} onClick={run}>
          {progress ? <Spinner text={`${progress.done} / ${progress.total}`} /> : mode === 'move' ? t('Перенести {n} и удалить папку', { n: allowed }) : t('Удалить {n} записей', { n: allowed })}
        </button>
      </div>
    </Modal>
  );
}

// ---------- renaming a folder ----------

function RenameFolderDialog({ folder, items, folders, onClose, onDone }) {
  const toast = useToast();
  const oldName = folder.split(' / ').pop();
  const parent = folder.includes(' / ') ? folder.slice(0, folder.lastIndexOf(' / ')) : '';
  const [name, setName] = useState(oldName);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const scope = useMemo(() => vault.folderItems(items, folder, true), [items, folder]);
  const allowed = scope.filter((i) => i.permission >= PERM.UPDATE).length;
  const clean = name.trim();
  const path = [parent, clean].filter(Boolean).join(' / ');
  const bad = !clean ? t('Введите название') : clean.includes('/') ? t('Название не может содержать «/»') : '';
  const merge = !bad && path !== folder && folders.includes(path);

  const submit = async (e) => {
    e.preventDefault();
    if (bad || path === folder) return;
    if (!scope.length) { onDone(path); onClose(); return; } // an empty folder lives only in this browser
    setProgress({ done: 0, total: scope.length });
    try {
      const r = await vault.renameFolder(items, folder, clean, (done, total) => setProgress({ done, total }));
      setResult(r);
      onDone(r.path);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      setProgress(null);
    }
  };

  if (result) {
    return (
      <Modal title={t('Папка переименована')} onClose={onClose}>
        <p>«{oldName}» → <b>{result.path.split(' / ').pop()}</b>. {t('Изменено записей: {n}', { n: <b>{result.done}</b> })}
          {result.skipped > 0 && t(', пропущено (нет права «Редактирование»): {n}', { n: result.skipped })}.</p>
        {result.skipped > 0 && <p className="muted">{t('Пропущенные записи остались в папке «{folder}».', { folder })}</p>}
        {result.failed.length > 0 && (
          <div className="error">
            {t('Не удалось: {n}', { n: result.failed.length })}
            <ul>{result.failed.slice(0, 10).map(({ item, error }) => <li key={item.id}>{item.data.name} — {errText(error)}</li>)}</ul>
          </div>
        )}
        <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>{t('Закрыть')}</button></div>
      </Modal>
    );
  }

  return (
    <Modal title={t('Переименовать папку «{name}»', { name: oldName })} onClose={progress ? undefined : onClose}>
      <form onSubmit={submit}>
        {parent && <p className="muted">{t('В папке {folder}', { folder: <b>{parent}</b> })}</p>}
        <Field label={t('Новое название')}>
          <input autoFocus value={name} maxLength={200} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} />
        </Field>
        {name && bad && <div className="error">{bad}</div>}
        {merge && <div className="notice">{t('Папка «{path}» уже есть — содержимое объединится.', { path })}</div>}
        {scope.length > 0 && (
          <p className="muted small">
            {t('Записей в папке и подпапках: {n}, переименовать можно у {allowed}.', { n: scope.length, allowed })}
            {allowed < scope.length && ` ${t('Записи без права «Редактирование» останутся в папке со старым названием.')}`}
            {' '}{t('Коллеги увидят новое название через несколько секунд.')}
          </p>
        )}
        {progress && <progress max={progress.total} value={progress.done} />}
        <div className="modal-foot">
          <button type="button" className="btn" disabled={!!progress} onClick={onClose}>{t('Отмена')}</button>
          <button className="btn btn-primary" disabled={!!progress || !!bad || path === folder || (scope.length > 0 && allowed === 0)}>
            {progress ? <Spinner text={`${progress.done} / ${progress.total}`} /> : t('Переименовать')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- moving a folder (drag and drop) ----------

function MoveFolderDialog({ from, target, items, folders, onClose, onDone }) {
  const toast = useToast();
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const scope = useMemo(() => vault.folderItems(items, from, true), [items, from]);
  const name = from.split(' / ').pop();
  const path = [target, name].filter(Boolean).join(' / ');
  const merge = folders.includes(path);
  const allowed = scope.filter((i) => i.permission >= PERM.UPDATE).length;
  

  const run = async () => {
    if (!scope.length) { onDone(path); onClose(); return; } // an empty folder lives only in this browser
    setProgress({ done: 0, total: scope.length });
    try {
      const r = await vault.moveFolder(items, from, target, (done, total) => setProgress({ done, total }));
      setResult(r);
      onDone(r.path);
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setProgress(null);
    }
  };

  if (result) {
    return (
      <Modal title={t('Папка «{name}» перемещена', { name })} onClose={onClose}>
        <p>{t('Теперь она здесь: {path}. Перенесено записей: {n}', { path: <b>{result.path}</b>, n: <b>{result.done}</b> })}
          {result.skipped > 0 && t(', пропущено (нет права «Редактирование»): {n}', { n: result.skipped })}.</p>
        {result.shared > 0 && <p className="muted">{t('Записей, получивших доступ папки назначения: {n}.', { n: result.shared })}</p>}
        {result.skipped > 0 && <p className="muted">{t('Пропущенные записи остались в «{folder}».', { folder: from })}</p>}
        {result.failed.length > 0 && (
          <div className="error">
            {t('Не удалось: {n}', { n: result.failed.length })}
            <ul>{result.failed.slice(0, 10).map(({ item, error }) => <li key={item.id}>{item.data.name} — {errText(error)}</li>)}</ul>
          </div>
        )}
        <div className="modal-foot"><button className="btn btn-primary" onClick={onClose}>{t('Закрыть')}</button></div>
      </Modal>
    );
  }

  return (
    <Modal title={t('Переместить папку «{name}»', { name })} onClose={progress ? undefined : onClose}>
      <p>{target
        ? t('Переместить {from} в «{target}»?', { from: <b>{from}</b>, target })
        : t('Переместить {from} на верхний уровень?', { from: <b>{from}</b> })}</p>
      <p className="muted">{t('Новый путь: {path}. Записей в папке и подпапках: {n}', { path: <b>{path}</b>, n: scope.length })}{scope.length > 0 && t(', перенести можно {n}', { n: allowed })}.</p>
      {merge && <div className="notice">{t('Папка «{path}» уже есть — содержимое объединится.', { path })}</div>}
      {target && scope.length > 0 && (
        <p className="muted small">{t('Если папка «{folder}» общая, ваши записи получат её доступ. Ни у кого доступ не пропадёт.', { folder: target })}</p>
      )}
      {allowed < scope.length && <p className="muted small">{t('Записи без права «Редактирование» останутся на старом месте.')}</p>}
      {progress && <progress max={progress.total} value={progress.done} />}
      <div className="modal-foot">
        <button className="btn" disabled={!!progress} onClick={onClose}>{t('Отмена')}</button>
        <button className="btn btn-primary" autoFocus disabled={!!progress || (scope.length > 0 && allowed === 0)} onClick={run}>
          {progress ? <Spinner text={`${progress.done} / ${progress.total}`} /> : t('Переместить')}
        </button>
      </div>
    </Modal>
  );
}

// ---------- moving an item (right-click menu) ----------

function MoveItemDialog({ item, initial, items, folders, onClose, onSaved, onConflict }) {
  const toast = useToast();
  const current = item.data.folder || '';
  const [target, setTarget] = useState(initial ?? current);
  const [busy, setBusy] = useState(false);
  const pickRef = useRef(null);
  // The preselected folder is in view.
  useEffect(() => { pickRef.current.querySelector('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' }); }, []);
  // Every folder with its parents, each right before its subfolders ('' = no folder).
  const options = useMemo(() => {
    const all = new Set();
    for (const f of folders) for (let p = f; p; p = parentOf(p)) all.add(p);
    const key = (f) => f.split(' / ').join('\u0000');
    return ['', ...[...all].sort((a, b) => key(a).localeCompare(key(b), getLocale()))];
  }, [folders]);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      onSaved(await vault.updateSecret(item, { ...item.data, folder: target }, items));
    } catch (err) {
      toast(errText(err), 'error');
      if (err.status === 409) { onConflict(); onClose(); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t('Переместить запись «{name}»', { name: item.data.name })} onClose={busy ? undefined : onClose}>
      <form onSubmit={save}>
        <div className="folder-pick" ref={pickRef} role="radiogroup" aria-label={t('Папка')}>
          {options.map((f) => (
            <button key={f} type="button" role="radio" aria-checked={target === f} title={f || undefined}
              className={`side-item ${target === f ? 'active' : ''}`} disabled={busy}
              style={{ paddingLeft: 10 + (f ? f.split(' / ').length - 1 : 0) * 18 }} onClick={() => setTarget(f)}>
              <Icon name="folder" />
              <span className="side-label">{f ? f.split(' / ').pop() : t('Без папки')}</span>
              {f === current && <span className="count">{t('сейчас здесь')}</span>}
            </button>
          ))}
        </div>
        {target && target !== current && item.permission === PERM.OWNER && (
          <p className="muted small">{t('Если папка «{folder}» общая, запись получит её доступ. Ни у кого доступ не пропадёт.', { folder: target })}</p>
        )}
        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('Отмена')}</button>
          <button className="btn btn-primary" disabled={busy || target === current}>{busy ? <Spinner /> : t('Переместить')}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- folder tree ----------

const EXPANDED_KEY = 'tv.expandedFolders';
const parentOf = (f) => (f.includes(' / ') ? f.slice(0, f.lastIndexOf(' / ')) : '');

/** Folders as a collapsible tree. Which folders are open is remembered in the browser. */
const DRAG_TYPE = 'application/x-teamvault-folder';
const ITEM_DRAG_TYPE = 'application/x-teamvault-item';

function FolderTree({ folders, items, empty = [], active, onSelect, onMenu, onMove, onRename, dragItem, onItemDragEnd, onDropItem }) {
  const [drag, setDrag] = useState(null); // folder being dragged
  const [over, setOver] = useState(null); // drop target under the pointer ('' = top level)
  const hoverTimer = useRef(null);
  const [open, setOpen] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY)) || []); } catch { return new Set(); }
  });
  const save = (next) => {
    setOpen(next);
    try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next])); } catch { /* storage full or disabled */ }
  };
  const toggle = (f, value) => {
    const next = new Set(open);
    if (value ?? !next.has(f)) next.add(f); else next.delete(f);
    save(next);
  };

  // The selected folder is always visible: open its parents.
  useEffect(() => {
    if (!active) return;
    const missing = [];
    for (let p = parentOf(active); p; p = parentOf(p)) if (!open.has(p)) missing.push(p);
    if (missing.length) save(new Set([...open, ...missing]));
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasChildren = useMemo(() => new Set(folders.map(parentOf).filter(Boolean)), [folders]);
  const counts = useMemo(() => {
    const m = new Map();
    for (const i of items) {
      for (let f = i.data?.folder || ''; f; f = parentOf(f)) m.set(f, (m.get(f) || 0) + 1);
    }
    return m;
  }, [items]);
  const visible = folders.filter((f) => {
    for (let p = parentOf(f); p; p = parentOf(p)) if (!open.has(p)) return false;
    return true;
  });

  // ----- drag and drop: drop a folder or an item onto a folder, or onto the top-level zone -----
  const canDrop = (target) => (dragItem
    ? (dragItem.data.folder || '') !== target
    : drag !== null && target !== drag && !target.startsWith(drag + ' / ') && parentOf(drag) !== target);
  const endDrag = () => { clearTimeout(hoverTimer.current); setDrag(null); setOver(null); };
  // An item drag starts and ends in the list, outside the tree: forget the highlight when it is over.
  useEffect(() => { if (!dragItem) { clearTimeout(hoverTimer.current); setOver(null); } }, [dragItem]);
  const dropHandlers = (target, branch, isOpen) => ({
    onDragOver: (e) => {
      if (!canDrop(target)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (over !== target) {
        setOver(target);
        clearTimeout(hoverTimer.current);
        // Hovering over a collapsed folder opens it, so one can drop deeper.
        if (branch && !isOpen) hoverTimer.current = setTimeout(() => toggle(target, true), 700);
      }
    },
    onDragLeave: (e) => {
      if (over === target && !e.currentTarget.contains(e.relatedTarget)) { setOver(null); clearTimeout(hoverTimer.current); }
    },
    onDrop: (e) => {
      if (!canDrop(target)) return;
      e.preventDefault();
      const from = drag;
      const item = dragItem;
      endDrag();
      if (item) { onItemDragEnd(); onDropItem(item, target); } else onMove(from, target);
    },
  });

  return (
    <div className="folder-tree" role="tree" aria-label={t('Папки')}>
      {visible.map((f) => {
        const depth = f.split(' / ').length - 1;
        const branch = hasChildren.has(f);
        const isOpen = open.has(f);
        const onKeyDown = (e) => {
          if (e.key === 'F2' && onRename) { e.preventDefault(); onRename(f); return; }
          if (!branch) return;
          if (e.key === 'ArrowRight' && !isOpen) { e.preventDefault(); toggle(f, true); }
          if (e.key === 'ArrowLeft' && isOpen) { e.preventDefault(); toggle(f, false); }
        };
        return (
          <div key={f} className={`folder-row ${over === f ? 'drop-over' : ''} ${drag === f ? 'dragging' : ''}`} role="treeitem"
            aria-expanded={branch ? isOpen : undefined} aria-selected={active === f} style={{ paddingLeft: depth * 14 }}
            {...dropHandlers(f, branch, isOpen)}>
            {branch ? (
              <button className="folder-toggle" aria-label={isOpen ? t('Свернуть') : t('Развернуть')} title={isOpen ? t('Свернуть') : t('Развернуть')}
                onClick={() => toggle(f)}>
                <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={14} />
              </button>
            ) : <span className="folder-toggle-spacer" />}
            <button className={`side-item ${active === f ? 'active' : ''}`} title={f}
              draggable={!!onMove}
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_TYPE, f);
                e.dataTransfer.setData('text/plain', f);
                e.dataTransfer.effectAllowed = 'move';
                setDrag(f);
              }}
              onDragEnd={endDrag}
              onClick={() => onSelect(f)} onDoubleClick={() => branch && toggle(f)} onKeyDown={onKeyDown}
              onContextMenu={(e) => onMenu(e, f)}>
              <Icon name={branch && isOpen ? 'folderOpen' : 'folder'} className="side-icon" />
              <span className="side-label">{f.split(' / ').pop()}</span>
              <span className="count">{counts.get(f) || (empty.some((x) => x === f || x.startsWith(f + ' / ')) ? '' : 0)}</span>
            </button>
          </div>
        );
      })}
      {/* Below the rows, so its appearance does not shift what is being aimed at. */}
      {(dragItem ? !!dragItem.data.folder : drag !== null && parentOf(drag) !== '') && (
        <div className={`folder-drop-root ${over === '' ? 'over' : ''}`} {...dropHandlers('', false, true)}>
          <Icon name="folderOpen" size={14} /> {dragItem ? t('Без папки') : t('На верхний уровень')}
        </div>
      )}
    </div>
  );
}

function SideItem({ active, onClick, onContextMenu, label, count, icon, title }) {
  return (
    <button className={`side-item ${active ? 'active' : ''}`} onClick={onClick} onContextMenu={onContextMenu} title={title || label}>
      {icon && <Icon name={icon} className="side-icon" />}
      <span className="side-label">{label}</span>
      {count !== undefined && <span className="count">{count}</span>}
    </button>
  );
}

function SecretValue({ item, field, value, mono }) {
  const toast = useToast();
  const [shown, setShown] = useState(false);
  const sensitive = field === 'password';
  return (
    <div className="value-row">
      <span className={`value ${mono ? 'mono' : 'one-line'}`} title={sensitive ? undefined : value}>{sensitive && !shown ? '••••••••••••' : value}</span>
      {sensitive && <button className="icon-btn" title={shown ? t('Скрыть') : t('Показать')} aria-label={shown ? t('Скрыть') : t('Показать')} onClick={() => setShown(!shown)}><Icon name={shown ? 'eyeOff' : 'eye'} /></button>}
      <button className="icon-btn" title={t('Копировать')} aria-label={t('Копировать')} onClick={async () => {
        try {
          await copyText(value, sensitive ? 30000 : 0);
          toast(sensitive ? t('Скопировано, буфер очистится через 30 с') : t('Скопировано'));
        } catch { toast(t('Не удалось скопировать'), 'error'); }
      }}><Icon name="copy" /></button>
    </div>
  );
}

function safeUrl(u) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function Detail({ item, onEdit, onShare, onDelete }) {
  const d = item.data;
  const [tab, setTab] = useState('info');
  const [access, setAccess] = useState(null);
  const isOwner = item.permission === PERM.OWNER;

  useEffect(() => {
    if (tab === 'access') api.secretAccess(item.id).then(setAccess).catch(() => setAccess([]));
  }, [tab, item.id]);

  const link = d.url && safeUrl(d.url);
  return (
    <div className="detail-inner">
      <div className="detail-head">
        <h2>{d.name}</h2>
        <div className="detail-actions">
          {item.permission >= PERM.UPDATE && <button className="btn" onClick={onEdit}>{t('Изменить')}</button>}
          {isOwner && <button className="btn" onClick={onShare}>{t('Поделиться')}</button>}
          {isOwner && <button className="btn btn-danger-ghost" onClick={onDelete}>{t('Удалить')}</button>}
        </div>
      </div>
      <div className="seg small">
        <button className={tab === 'info' ? 'active' : ''} onClick={() => setTab('info')}>{t('Данные')}</button>
        <button className={tab === 'access' ? 'active' : ''} onClick={() => setTab('access')}>{t('Доступ')}</button>
      </div>
      {tab === 'info' && (
        <dl className="fields">
          {d.username && <><dt>{t('Логин')}</dt><dd><SecretValue item={item} field="username" value={d.username} /></dd></>}
          {d.password && <><dt>{t('Пароль')}</dt><dd><SecretValue item={item} field="password" value={d.password} mono /></dd></>}
          {d.url && <><dt>URL</dt><dd className="one-line" title={d.url}>{link ? <a href={link} target="_blank" rel="noopener noreferrer">{d.url}</a> : d.url}</dd></>}
          {d.folder && <><dt>{t('Папка')}</dt><dd className="one-line" title={d.folder}>{d.folder}</dd></>}
          <dt>{t('Ваши права')}</dt><dd>{permLabel(item.permission)}</dd>
          <dt>{t('Изменено')}</dt><dd className="one-line">{fmtDate(item.updated_at)} · {t('версия {n}', { n: item.version })}</dd>
          {d.notes && <><dt className="notes-label">{t('Заметки')}</dt><dd className="notes">{d.notes}</dd></>}
        </dl>
      )}
      {tab === 'access' && (access ? (
        <ul className="access-list">
          {access.map((a) => (
            <li key={a.principal_type + a.principal_id}>
              <span><Icon name={a.principal_type === 'group' ? 'users' : 'user'} className="muted" /> {a.name}</span>
              <span className="badge">{permLabel(a.permission)}</span>
            </li>
          ))}
        </ul>
      ) : <Spinner />)}
    </div>
  );
}

function Editor({ item, items, folders, defaultFolder, onClose, onSaved, onConflict }) {
  const toast = useToast();
  const [d, setD] = useState(item ? { ...item.data } : { name: '', username: '', password: '', url: '', notes: '', folder: defaultFolder });
  const [showPw, setShowPw] = useState(!item);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setD({ ...d, [k]: e.target.value });

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      onSaved(item ? await vault.updateSecret(item, d, items) : await vault.createSecret(d, items));
    } catch (err) {
      toast(errText(err), 'error');
      if (err.status === 409) { onConflict(); onClose(); }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={item ? t('Изменить запись') : t('Новая запись')} onClose={onClose}>
      <form onSubmit={save}>
        <Field label={t('Название')}><input required value={d.name} onChange={set('name')} /></Field>
        <Field label={t('Логин')}><input value={d.username} onChange={set('username')} autoComplete="off" /></Field>
        <Field label={t('Пароль')}>
          <div className="input-row">
            {/* A text field masked with CSS, not type="password": otherwise the browser offers to save or
                update "its" password every time the item is saved, even when only the notes changed. */}
            <input type="text" className={`mono ${showPw ? '' : 'masked'}`} value={d.password} onChange={set('password')}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" />
            <button type="button" className="icon-btn" onClick={() => setShowPw(!showPw)} title={t('Показать')} aria-label={t('Показать')}><Icon name={showPw ? 'eyeOff' : 'eye'} /></button>
            <button type="button" className="btn" onClick={() => { setD({ ...d, password: generatePassword(20) }); setShowPw(true); }}><Icon name="wand" /> {t('Сгенерировать')}</button>
          </div>
        </Field>
        <Field label="URL"><input value={d.url} onChange={set('url')} /></Field>
        <Field label={t('Папка')} hint={t('Вложенность через « / », например: Сервера / Prod')}>
          <input list="folders" value={d.folder} onChange={set('folder')} />
          <datalist id="folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </Field>
        <Field label={t('Заметки')}><textarea rows={4} value={d.notes} onChange={set('notes')} /></Field>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>{t('Отмена')}</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? <Spinner /> : t('Сохранить')}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- right-click menu ----------

async function copyField(item, field, toast) {
  const value = item.data[field];
  const sensitive = field === 'password';
  try {
    await copyText(value, sensitive ? 30000 : 0);
    toast(sensitive ? t('Пароль скопирован, буфер очистится через 30 с') : t('Скопировано'));
  } catch {
    toast(t('Не удалось скопировать'), 'error');
  }
}

function itemActions(item, { onNew, onEdit, onMove, onShare, onDelete, toast }) {
  const add = { label: t('Новая запись'), icon: 'plus', run: onNew };
  if (!item || item.locked) return [add];
  const d = item.data;
  const canEdit = item.permission >= PERM.UPDATE;
  const isOwner = item.permission === PERM.OWNER;
  return [
    { label: t('Копировать логин'), icon: 'user', run: () => copyField(item, 'username', toast), hidden: !d.username },
    { label: t('Копировать пароль'), icon: 'key', run: () => copyField(item, 'password', toast), hidden: !d.password },
    { label: t('Копировать URL'), icon: 'link', run: () => copyField(item, 'url', toast), hidden: !d.url },
    { sep: true },
    { label: t('Изменить'), icon: 'pencil', run: () => onEdit(item), disabled: !canEdit },
    { label: t('Переместить в папку…'), icon: 'folder', run: () => onMove(item), disabled: !canEdit },
    { label: t('Поделиться'), icon: 'share', run: () => onShare(item), disabled: !isOwner },
    add,
    { sep: true },
    { label: t('Удалить'), icon: 'trash', run: () => onDelete(item), disabled: !isOwner, danger: true },
  ].filter((a) => !a.hidden);
}

function ContextMenu({ x, y, actions, onClose }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Keep the menu inside the window.
  useLayoutEffect(() => {
    const r = ref.current.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
    ref.current.querySelector('button:not([disabled])')?.focus();
  }, [x, y]);

  useEffect(() => {
    const close = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('contextmenu', close, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    document.addEventListener('scroll', onClose, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('contextmenu', close, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
      document.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);

  const onKeyDown = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const btns = [...ref.current.querySelectorAll('button:not([disabled])')];
    const i = btns.indexOf(document.activeElement);
    btns[(i + (e.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length]?.focus();
  };

  // Drop separators at the edges and doubled ones (after hidden items).
  const list = actions.filter((a, i, arr) => !a.sep || (i > 0 && i < arr.length - 1 && !arr[i - 1].sep));

  return (
    <div className="ctx-menu" role="menu" ref={ref} style={pos} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {list.map((a, i) => (a.sep ? <div key={i} className="ctx-sep" role="separator" /> : (
        <button key={a.label} role="menuitem" className={a.danger ? 'danger' : ''} disabled={a.disabled}
          onClick={() => { onClose(); a.run(); }}>
          <span className="ctx-icon"><Icon name={a.icon} /></span>{a.label}
        </button>
      )))}
    </div>
  );
}
