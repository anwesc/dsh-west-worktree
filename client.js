/**
 * Client half of the west-worktree plugin.
 *
 * Adds an entry to each west workspace's "more" menu ("New west worktree").
 * Whether a workspace is a west workspace is detected by the Host (a directory
 * at or above the workspace holding `.west/config`); the menu entry is hidden
 * for other workspaces. The dialog asks only for a task slug and a base, then
 * the Host creates the worktree directory and the dialog opens it as a new
 * DSH workspace with a new Session.
 */
window.__ModuleLoader__.load({
  id: 'dsh-west-worktree',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState, useSyncExternalStore } = React;

    const NS = 'west-worktree';
    const API = '/west-worktree/api';
    const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
    const RESERVED_SLUG_NAMES = new Set([
      'CON', 'PRN', 'AUX', 'NUL',
      ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
      ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
    ]);
    function isValidSlug(name) {
      if (!SLUG_RE.test(name)) return false;
      if (name.includes('..') || name.endsWith('.') || name.toLowerCase().endsWith('.lock')) return false;
      return !RESERVED_SLUG_NAMES.has(name.split('.')[0].toUpperCase());
    }

    const zh = {
      open: '新建 west 工作树',
      title: '新建 west 工作树',
      desc: '为当前工作区创建一个任务工作树：每个仓库一条 git worktree，并打开一个新会话。不需要任何配置。',
      slugLabel: '任务名（分支名 wt/<任务名>）',
      slugPlaceholder: '例如 fix-hfp-audio',
      slugHint: '可用字母、数字、点、下划线和连字符，最长 64 个字符；不能含“..”、不能以“.”或“.lock”结尾，也不能用 Windows 保留设备名（如 CON、NUL）。',
      location: '将创建到：',
      baseLabel: '基线',
      baseCurrent: '当前工作区各仓库 HEAD（默认）',
      baseManifest: 'west.yml 固定版本',
      create: '创建并打开会话',
      creating: '正在创建…',
      working: '正在为各仓库检出工作树，第一次会慢一些，请稍候…',
      cancel: '取消',
      invalidSlug: '任务名不合规：需以字母或数字开头，只能包含字母、数字、点、下划线和连字符，最长 64 个字符；不能含“..”、不能以“.”或“.lock”结尾，也不能是 Windows 保留设备名。',
      notWest: '这个工作区不是 west 工作区（向上找不到 .west/config），无法创建工作树。',
      infoFailed: '无法从 Host 获取工作区信息，请刷新页面后重试。',
      createFailed: '创建失败',
      doneTitle: '工作树已创建',
      doneDesc: '工作树已创建并已打开新会话，但有以下提示：',
      close: '关闭',
      skippedNotGit: '跳过非 git 项目：',
      reattached: '复用了已存在的同名分支（提交已保留）：',
      openFailed: '工作树已创建，但打开工作区失败。可以手动把该目录作为工作区添加：',
      removeMenu: '删除 west 工作树…',
      deleteTitle: '删除 west 工作树',
      deleteDesc: '将删除这个工作树的目录并从侧栏移除该工作区；已合并的 wt/<任务名> 分支会删除，未合并的分支会保留并提示。会话记录会保留在“未分组”。删除前请确认该工作树下没有仍在运行的会话。',
      deleteInfoSlug: '任务：',
      deleteInfoPath: '目录：',
      deleteInfoRepos: '仓库数：',
      delete: '删除',
      deleting: '正在删除…',
      forceDelete: '强制删除（丢弃未提交改动）',
      deleteWorking: '正在清理各仓库工作树并删除分支…',
      deleteFailed: '删除失败',
      removeWorkspaceFailed: '工作树已删除，但从侧栏移除工作区失败：',
      deleteClose: '关闭',
      deleteNotFound: '找不到这个工作树对应的登记记录（可能已经删除）。',
      branchesKeptNotice: '工作树已删除，但这些仓库的 wt/<任务名> 分支未合并、已保留：',
      activeSessionsWarning: '该工作树下有正在运行的会话，删除会被 Host 拒绝；请先停止它们。',
    };

    const en = {
      open: 'New west worktree',
      title: 'New west worktree',
      desc: 'Create a task worktree for this workspace — a git worktree per repository — and open a new session. No configuration needed.',
      slugLabel: 'Task name (branch wt/<name>)',
      slugPlaceholder: 'e.g. fix-hfp-audio',
      slugHint: 'Letters, digits, dots, underscores and hyphens; 64 characters at most. No "..", no trailing "." or ".lock", and no Windows reserved device name (such as CON or NUL).',
      location: 'Will be created at:',
      baseLabel: 'Base',
      baseCurrent: 'Current HEAD of each repository (default)',
      baseManifest: 'Revision pinned by west.yml',
      create: 'Create and open session',
      creating: 'Creating…',
      working: 'Checking out worktrees for all repositories; the first run takes a while.',
      cancel: 'Cancel',
      invalidSlug: 'Invalid task name: start with a letter or digit; use letters, digits, dots, underscores or hyphens; 64 characters at most; do not use "..", a trailing "." or ".lock", or a Windows reserved device name.',
      notWest: 'This workspace is not a west workspace (no .west/config found upward), so no worktree can be created.',
      infoFailed: 'Could not load workspace information from the Host; refresh the page and retry.',
      createFailed: 'Creation failed',
      doneTitle: 'Worktree created',
      doneDesc: 'The worktree was created and opened as a new session, with these notices:',
      close: 'Close',
      skippedNotGit: 'Skipped non-git projects: ',
      reattached: 'Reattached existing branches (commits kept): ',
      openFailed: 'The worktree was created but the workspace could not be opened. Add this directory as a workspace manually:',
      removeMenu: 'Remove west worktree…',
      deleteTitle: 'Remove west worktree',
      deleteDesc: 'This deletes the worktree directory and removes the workspace from the sidebar; merged wt/<task> branches are deleted while unmerged ones are kept and reported. Session history stays under "Ungrouped". Make sure no session is still running in this worktree before deleting it.',
      deleteInfoSlug: 'Task: ',
      deleteInfoPath: 'Directory: ',
      deleteInfoRepos: 'Repositories: ',
      delete: 'Remove',
      deleting: 'Removing…',
      forceDelete: 'Force remove (discard uncommitted changes)',
      deleteWorking: 'Removing the repository worktrees and branches…',
      deleteFailed: 'Removal failed',
      removeWorkspaceFailed: 'The worktree was removed, but removing the workspace from the sidebar failed: ',
      deleteClose: 'Close',
      deleteNotFound: 'No worktree registry entry matches this workspace (it may already have been removed).',
      branchesKeptNotice: 'The worktree was removed, but these unmerged wt/<task> branches were kept: ',
      activeSessionsWarning: 'Sessions are running in this worktree; removal will be refused until they stop.',
    };

    const CSS = [
      '.dsh-wwt-backdrop{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.36);pointer-events:auto}',
      '.dsh-wwt-dialog{box-sizing:border-box;width:min(440px,100%);max-height:calc(100vh - 32px);overflow:auto;padding:20px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:linear-gradient(var(--dsw-alias-bg-layer-1),var(--dsw-alias-bg-layer-1)),var(--dsw-alias-bg-base);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.28);font-size:13px;line-height:20px}',
      '.dsh-wwt-dialog:focus{outline:none}',
      '.dsh-wwt-title{margin:0 0 6px;font-size:16px;line-height:24px;font-weight:600}',
      '.dsh-wwt-desc{margin:0 0 8px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-wwt-label{display:block;margin:12px 0 6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-wwt-input{box-sizing:border-box;width:100%;height:36px;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;outline:none;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}',
      '.dsh-wwt-input:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.dsh-wwt-hint{margin:6px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.dsh-wwt-error{margin:10px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;word-break:break-word}',
      '.dsh-wwt-notice{margin:10px 0 0;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);word-break:break-word}',
      '.dsh-wwt-notice-item{margin:0 0 4px;white-space:pre-wrap}',
      '.dsh-wwt-notice-item:last-child{margin-bottom:0}',
      '.dsh-wwt-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}',
      '.dsh-wwt-btn{height:32px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}',
      '.dsh-wwt-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-wwt-btn:disabled{opacity:.5;cursor:default}',
      '.dsh-wwt-primary{border-color:var(--dsw-alias-label-primary);background:transparent;color:var(--dsw-alias-label-primary);font-weight:600}',
      '.dsh-wwt-primary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-wwt-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dsh-wwt-danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
      '.dsh-wwt-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-wwt-meta{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);word-break:break-all}',
    ].join('');

    // One shared dialog state for the menu action and the overlay host.
    let dialogState = { open: false, sourcePath: '', opener: null };
    const listeners = new Set();
    function emit() {
      for (const listener of listeners) listener();
    }
    function subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
    function setDialog(patch) {
      dialogState = { ...dialogState, ...patch };
      emit();
    }
    function openDialog(sourcePath, opener) {
      setDialog({ open: true, sourcePath, opener });
    }
    function closeDialog() {
      setDialog({ open: false, sourcePath: '', opener: null });
    }
    function useDialogState() {
      return useSyncExternalStore(subscribe, () => dialogState, () => dialogState);
    }

    // Confirmation dialog state for removing a west worktree from the workspace menu.
    let deleteState = { open: false, workspaceId: null, path: '' };
    const deleteListeners = new Set();
    function emitDelete() {
      for (const listener of deleteListeners) listener();
    }
    function subscribeDelete(listener) {
      deleteListeners.add(listener);
      return () => deleteListeners.delete(listener);
    }
    function setDeleteState(patch) {
      deleteState = { ...deleteState, ...patch };
      emitDelete();
    }
    function openDeleteDialog(workspaceId, path) {
      setDeleteState({ open: true, workspaceId, path });
    }
    function closeDeleteDialog() {
      setDeleteState({ open: false, workspaceId: null, path: '' });
    }
    function useDeleteState() {
      return useSyncExternalStore(subscribeDelete, () => deleteState, () => deleteState);
    }

    // Cache of workspace paths that lie inside a west workspace (normalized, '\' separated).
    let westPaths = new Set();
    let worktreePaths = new Set();
    function normalizePath(value) {
      const text = String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '');
      // Case-insensitive only for Windows drive / UNC paths; POSIX paths keep their case.
      return (/^[A-Za-z]:/.test(text) || text.startsWith('\\\\')) ? text.toLowerCase() : text;
    }
    function isWestPath(value) {
      return westPaths.has(normalizePath(value));
    }
    function isWorktreePath(value) {
      return worktreePaths.has(normalizePath(value));
    }
    async function refreshWestPaths() {
      try {
        const response = await fetch(API, { headers: { accept: 'application/json' } });
        const data = await response.json();
        if (data && data.ok && Array.isArray(data.westPaths)) {
          westPaths = new Set(data.westPaths.map(normalizePath));
          worktreePaths = new Set((Array.isArray(data.worktreePaths) ? data.worktreePaths : []).map(normalizePath));
        }
      } catch {
        /* keep the previous cache when the Host is unreachable */
      }
    }

    function BranchIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4 3.2v9.6M4 5.2h3.4a2.8 2.8 0 0 1 2.8 2.8v1.2',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 4, cy: 3, r: 1.6, stroke: 'currentColor', strokeWidth: '1.3' }),
        h('circle', { cx: 4, cy: 13, r: 1.6, stroke: 'currentColor', strokeWidth: '1.3' }),
        h('circle', { cx: 10.2, cy: 11, r: 1.6, stroke: 'currentColor', strokeWidth: '1.3' }),
      );
    }

    function TrashIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2h5.8l.6-8.2',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function joinPath(root, slug) {
      if (!root) return '';
      const sep = root.includes('\\') ? '\\' : '/';
      return root.replace(/[\\/]+$/, '') + sep + slug;
    }

    function WorktreeHost({ t }) {
      const state = useDialogState();
      const open = state.open;
      const [slug, setSlug] = useState('');
      const [base, setBase] = useState('current');
      const [error, setError] = useState('');
      const [notices, setNotices] = useState([]);
      const [created, setCreated] = useState(false);
      const [busy, setBusy] = useState(false);
      const [info, setInfo] = useState({ ready: false });
      const [elapsed, setElapsed] = useState(0);
      const inputRef = useRef(null);
      const dialogRef = useRef(null);
      const openerRef = useRef(null);

      useEffect(() => {
        if (!open) return undefined;
        openerRef.current = document.activeElement;
        setSlug('');
        setBase('current');
        setError('');
        setNotices([]);
        setCreated(false);
        setBusy(false);
        setElapsed(0);
        setInfo({ ready: false });
        let alive = true;
        fetch(API + '?path=' + encodeURIComponent(state.sourcePath || ''), { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return;
            if (data && data.ok) {
              if (data.isWest) {
                setInfo({ ready: true, isWest: true, owner: data.workspace || '', root: data.root || '' });
              } else {
                setInfo({ ready: true, isWest: false });
              }
            } else {
              setInfo({ ready: true, failed: true });
              setError((data && data.error) || t('infoFailed'));
            }
            if (Array.isArray(data && data.westPaths)) {
              westPaths = new Set(data.westPaths.map(normalizePath));
            }
          })
          .catch(() => {
            if (!alive) return;
            setInfo({ ready: true, failed: true });
            setError(t('infoFailed'));
          });
        const timer = setTimeout(() => {
          try {
            if (inputRef.current) inputRef.current.focus();
          } catch {
            /* ignore */
          }
        }, 0);
        return () => {
          alive = false;
          clearTimeout(timer);
          const opener = openerRef.current;
          openerRef.current = null;
          try {
            if (opener && typeof opener.focus === 'function' && opener.isConnected) opener.focus();
          } catch {
            /* ignore */
          }
        };
      }, [open, state.sourcePath]);

      useEffect(() => {
        if (!open || !busy) return undefined;
        setElapsed(0);
        const timer = setInterval(() => setElapsed((value) => value + 1), 1000);
        return () => clearInterval(timer);
      }, [open, busy]);

      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) closeDialog();
          if (event.key === 'Tab') {
            const root = dialogRef.current;
            if (!root) return;
            const focusable = Array.from(root.querySelectorAll('button, input, select, textarea, [href]'))
              .filter((el) => !el.disabled && el.tabIndex !== -1);
            if (focusable.length === 0) {
              event.preventDefault();
              return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
              if (active === first || !root.contains(active)) {
                event.preventDefault();
                last.focus();
              }
            } else if (active === last || !root.contains(active)) {
              event.preventDefault();
              first.focus();
            }
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, busy]);

      if (!open) return null;

      const notWest = info.ready && info.isWest === false;
      const unavailable = info.ready && info.failed === true;
      const loading = !info.ready;
      const root = info.ready && info.isWest === true ? info.root : '';

      async function submit(event) {
        event.preventDefault();
        if (busy || notWest || unavailable || created || loading) return;
        const name = slug.trim();
        if (!isValidSlug(name)) {
          setError(t('invalidSlug'));
          return;
        }
        setBusy(true);
        setError('');
        setTimeout(() => {
          try {
            if (dialogRef.current) dialogRef.current.focus();
          } catch {
            /* ignore */
          }
        }, 0);
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ action: 'create', slug: name, base, workspace: state.sourcePath }),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (!data || !data.ok) {
            setBusy(false);
            setError((data && data.error) || t('createFailed') + ' (HTTP ' + response.status + ')');
            return;
          }
          const warnings = Array.isArray(data.warnings)
            ? data.warnings.filter((item) => typeof item === 'string' && item.trim() !== '')
            : [];
          const skipped = Array.isArray(data.skipped) ? data.skipped.filter(Boolean) : [];
          const reused = Array.isArray(data.reusedBranches) ? data.reusedBranches.filter(Boolean) : [];
          const collected = [];
          if (skipped.length > 0) collected.push(t('skippedNotGit') + skipped.join(', '));
          if (reused.length > 0) collected.push(t('reattached') + reused.join(', '));
          collected.push(...warnings);
          let added = false;
          if (typeof state.opener === 'function') {
            try {
              added = await state.opener(data.path);
            } catch {
              added = false;
            }
          }
          if (added) {
            if (collected.length > 0) {
              setBusy(false);
              setNotices(collected);
              setCreated(true);
            } else {
              closeDialog();
            }
            return;
          }
          setBusy(false);
          setNotices(collected);
          setError(t('openFailed') + ' ' + data.path);
        } catch (err) {
          setBusy(false);
          setError(String((err && err.message) || err));
        }
      }

      const noticeBlock = notices.length > 0
        ? h(
            'div',
            { className: 'dsh-wwt-notice', role: 'status' },
            notices.map((item, index) => h('p', { key: index, className: 'dsh-wwt-notice-item' }, item)),
          )
        : null;

      const body = created
        ? h(
            React.Fragment,
            null,
            h('p', { className: 'dsh-wwt-desc' }, t('doneDesc')),
            noticeBlock,
            h(
              'div',
              { className: 'dsh-wwt-actions' },
              h(
                'button',
                { type: 'button', className: 'dsh-wwt-btn dsh-wwt-primary', onClick: () => closeDialog() },
                t('close'),
              ),
            ),
          )
        : h(
            React.Fragment,
            null,
            h('p', { className: 'dsh-wwt-desc' }, t('desc')),
            h('label', { className: 'dsh-wwt-label', htmlFor: 'dsh-wwt-slug' }, t('slugLabel')),
            h('input', {
              id: 'dsh-wwt-slug',
              ref: inputRef,
              className: 'dsh-wwt-input',
              type: 'text',
              value: slug,
              disabled: busy || notWest || unavailable || loading,
              placeholder: t('slugPlaceholder'),
              autoComplete: 'off',
              spellCheck: false,
              'aria-invalid': error ? 'true' : undefined,
              'aria-describedby': error ? 'dsh-wwt-slug-hint dsh-wwt-error' : 'dsh-wwt-slug-hint',
              onChange: (event) => {
                setSlug(event.target.value);
                if (error) setError('');
              },
            }),
            root ? h('p', { className: 'dsh-wwt-hint' }, t('location') + ' ' + joinPath(root, slug.trim() || '<slug>')) : null,
            h('p', { id: 'dsh-wwt-slug-hint', className: 'dsh-wwt-hint' }, t('slugHint')),
            h('label', { className: 'dsh-wwt-label', htmlFor: 'dsh-wwt-base' }, t('baseLabel')),
            h(
              'select',
              {
                id: 'dsh-wwt-base',
                className: 'dsh-wwt-input',
                value: base,
                disabled: busy || notWest || unavailable || loading,
                onChange: (event) => setBase(event.target.value),
              },
              h('option', { value: 'current' }, t('baseCurrent')),
              h('option', { value: 'manifest' }, t('baseManifest')),
            ),
            notWest ? h('p', { className: 'dsh-wwt-error', role: 'alert' }, t('notWest')) : null,
            noticeBlock,
            error ? h('p', { id: 'dsh-wwt-error', className: 'dsh-wwt-error', role: 'alert' }, error) : null,
            busy ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, t('working') + '  ' + elapsed + 's') : null,
            h(
              'div',
              { className: 'dsh-wwt-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wwt-btn',
                  disabled: busy,
                  onClick: () => closeDialog(),
                },
                t('cancel'),
              ),
              h(
                'button',
                {
                  type: 'submit',
                  className: 'dsh-wwt-btn dsh-wwt-primary',
                  disabled: busy || notWest || unavailable || loading,
                },
                busy ? t('creating') : t('create'),
              ),
            ),
          );

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, CSS),
        h(
          'div',
          {
            key: 'backdrop',
            className: 'dsh-wwt-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && !busy) closeDialog();
            },
          },
          h(
            'form',
            {
              ref: dialogRef,
              className: 'dsh-wwt-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'dsh-wwt-title',
              'aria-busy': busy ? 'true' : undefined,
              tabIndex: -1,
              onSubmit: submit,
            },
            h('h2', { id: 'dsh-wwt-title', className: 'dsh-wwt-title' }, created ? t('doneTitle') : t('title')),
            body,
          ),
        ),
      );
    }

    function DeleteHost({ t, removeWorkspace }) {
      const state = useDeleteState();
      const open = state.open;
      const [info, setInfo] = useState({ ready: false, worktree: null });
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [canForce, setCanForce] = useState(false);
      const [removedDir, setRemovedDir] = useState(false);
      const [elapsed, setElapsed] = useState(0);
      const dialogRef = useRef(null);
      const cancelRef = useRef(null);
      const openerRef = useRef(null);

      useEffect(() => {
        if (!open) return undefined;
        openerRef.current = document.activeElement;
        setInfo({ ready: false, worktree: null });
        setError('');
        setBusy(false);
        setCanForce(false);
        setRemovedDir(false);
        setElapsed(0);
        let alive = true;
        fetch(API + '?path=' + encodeURIComponent(state.path || ''), { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return;
            if (data && data.ok) {
              if (Array.isArray(data.westPaths)) westPaths = new Set(data.westPaths.map(normalizePath));
              if (Array.isArray(data.worktreePaths)) worktreePaths = new Set(data.worktreePaths.map(normalizePath));
              if (data.isWest && data.isWorktree && data.worktree) {
                setInfo({ ready: true, worktree: data.worktree });
              } else {
                setInfo({ ready: true, worktree: null });
                setError(t('deleteNotFound'));
              }
            } else {
              setInfo({ ready: true, worktree: null });
              setError((data && data.error) || t('deleteNotFound'));
            }
          })
          .catch(() => {
            if (!alive) return;
            setInfo({ ready: true, worktree: null });
            setError(t('deleteFailed'));
          });
        const timer = setTimeout(() => {
          try {
            if (cancelRef.current) cancelRef.current.focus();
          } catch {
            /* ignore */
          }
        }, 0);
        return () => {
          alive = false;
          clearTimeout(timer);
          const opener = openerRef.current;
          openerRef.current = null;
          try {
            if (opener && typeof opener.focus === 'function' && opener.isConnected) opener.focus();
          } catch {
            /* ignore */
          }
        };
      }, [open, state.path]);

      useEffect(() => {
        if (!open || !busy) return undefined;
        setElapsed(0);
        const timer = setInterval(() => setElapsed((value) => value + 1), 1000);
        return () => clearInterval(timer);
      }, [open, busy]);

      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) closeDeleteDialog();
          if (event.key === 'Tab') {
            const root = dialogRef.current;
            if (!root) return;
            const focusable = Array.from(root.querySelectorAll('button, [href]')).filter((el) => !el.disabled);
            if (focusable.length === 0) {
              event.preventDefault();
              return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
              if (active === first || !root.contains(active)) {
                event.preventDefault();
                last.focus();
              }
            } else if (active === last || !root.contains(active)) {
              event.preventDefault();
              first.focus();
            }
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, busy]);

      if (!open) return null;

      const worktree = info.worktree;
      const ready = info.ready && worktree !== null;

      async function perform(force) {
        if (busy || !ready) return;
        setBusy(true);
        setError('');
        setCanForce(false);
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ action: 'remove', slug: worktree.slug, workspace: state.path, force: force === true }),
          });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          if (!data || !data.ok) {
            setBusy(false);
            const message = (data && data.error) || t('deleteFailed') + ' (HTTP ' + response.status + ')';
            setError(message);
            if (force !== true && data && data.forceable === true) setCanForce(true);
            return;
          }
          let workspaceError = null;
          try {
            await removeWorkspace(state.workspaceId);
          } catch (exc) {
            workspaceError = String((exc && exc.message) || exc);
          }
          setBusy(false);
          if (workspaceError !== null) {
            setRemovedDir(true);
            setError(t('removeWorkspaceFailed') + workspaceError + '\n' + (state.path || ''));
            setCanForce(false);
            return;
          }
          const kept = Array.isArray(data.branchesKept) ? data.branchesKept : [];
          if (kept.length > 0) {
            setRemovedDir(true);
            setCanForce(false);
            setError(t('branchesKeptNotice') + '\n' + kept.join(', '));
            return;
          }
          closeDeleteDialog();
        } catch (err) {
          setBusy(false);
          setError(String((err && err.message) || err));
        }
      }

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, CSS),
        h(
          'div',
          {
            key: 'backdrop',
            className: 'dsh-wwt-backdrop',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget && !busy) closeDeleteDialog();
            },
          },
          h(
            'form',
            {
              ref: dialogRef,
              className: 'dsh-wwt-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'dsh-wwt-del-title',
              'aria-busy': busy ? 'true' : undefined,
              tabIndex: -1,
              onSubmit: (event) => {
                event.preventDefault();
                void perform(false);
              },
            },
            h('h2', { id: 'dsh-wwt-del-title', className: 'dsh-wwt-title' }, t('deleteTitle')),
            h('p', { className: 'dsh-wwt-desc' }, t('deleteDesc')),
            ready ? h('p', { className: 'dsh-wwt-meta' }, t('deleteInfoSlug') + worktree.slug) : null,
            ready ? h('p', { className: 'dsh-wwt-meta' }, t('deleteInfoPath') + (state.path || '')) : null,
            ready ? h('p', { className: 'dsh-wwt-meta' }, t('deleteInfoRepos') + worktree.repos) : null,
            ready && worktree.activeSessions > 0
              ? h(
                  'p',
                  { className: 'dsh-wwt-notice', role: 'status' },
                  t('activeSessionsWarning') + ' (' + worktree.activeSessions + ')',
                )
              : null,
            error ? h('p', { className: 'dsh-wwt-error', role: 'alert' }, error) : null,
            busy ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, t('deleteWorking') + '  ' + elapsed + 's') : null,
            h(
              'div',
              { className: 'dsh-wwt-actions' },
              canForce && !busy
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-wwt-btn dsh-wwt-danger',
                      onClick: () => void perform(true),
                    },
                    t('forceDelete'),
                  )
                : null,
              removedDir
                ? h(
                    'button',
                    { type: 'button', className: 'dsh-wwt-btn', onClick: () => closeDeleteDialog() },
                    t('deleteClose'),
                  )
                : [
                    h(
                      'button',
                      {
                        key: 'cancel',
                        ref: cancelRef,
                        type: 'button',
                        className: 'dsh-wwt-btn',
                        disabled: busy,
                        onClick: () => closeDeleteDialog(),
                      },
                      t('cancel'),
                    ),
                    h(
                      'button',
                      {
                        key: 'remove',
                        type: 'submit',
                        className: 'dsh-wwt-btn dsh-wwt-danger',
                        disabled: busy || !ready,
                      },
                      busy ? t('deleting') : t('delete'),
                    ),
                  ],
            ),
          ),
        ),
      );
    }

    return {
      name: NS,
      inject: ['slots', 'locale', 'workspaces', 'uiWorkspace', 'contextMenus'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${NS}: dictionaries`);
        const t = ctx.locale.bind(NS);

        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'west-worktree' }, BranchIcon),
        );
        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'west-worktree-delete' }, TrashIcon),
        );

        // Keep the west-workspace cache fresh: at mount, when the workspace list changes, and slowly in the background.
        ctx.effect(() => {
          void refreshWestPaths();
          const unsubscribe = ctx.workspaces.list.subscribe(() => {
            void refreshWestPaths();
          });
          const timer = setInterval(() => {
            void refreshWestPaths();
          }, 15000);
          return () => {
            clearInterval(timer);
            try {
              if (typeof unsubscribe === 'function') unsubscribe();
            } catch {
              /* already disposed */
            }
          };
        }, 'west-worktree: west workspace detection');

        ctx.effect(
          () =>
            ctx.contextMenus.register({
              id: 'west-worktree.new',
              target: 'workspace',
              order: 200,
              resolve: (target) => {
                if (!target || !isWestPath(target.path)) return [];
                return [
                  {
                    id: 'new',
                    label: t('open'),
                    icon: { key: 'west-worktree' },
                    separatorBefore: true,
                    run: () => {
                      openDialog(target.path, async (path) => {
                        const workspace = await ctx.workspaces.create({ path });
                        await ctx.uiWorkspace.openWorkspace(workspace.workspaceId);
                        return true;
                      });
                    },
                  },
                ];
              },
            }),
          'west-worktree: workspace menu entry',
        );

        ctx.effect(
          () =>
            ctx.contextMenus.register({
              id: 'west-worktree.remove',
              target: 'workspace',
              order: 290,
              resolve: (target) => {
                if (!target || !isWorktreePath(target.path)) return [];
                return [
                  {
                    id: 'remove',
                    label: t('removeMenu'),
                    icon: { key: 'west-worktree-delete' },
                    danger: true,
                    separatorBefore: true,
                    run: () => {
                      openDeleteDialog(target.workspaceId, target.path);
                    },
                  },
                ];
              },
            }),
          'west-worktree: workspace remove menu entry',
        );

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-west-worktree-dialog', order: 500 },
            () => h(WorktreeHost, { t }),
          ),
        );
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-west-worktree-delete-dialog', order: 510 },
            () => h(DeleteHost, { t, removeWorkspace: (workspaceId) => ctx.workspaces.delete(workspaceId) }),
          ),
        );
      },
    };
  },
});
