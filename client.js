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
    const MANAGER_PANEL_ID = 'west-worktree-manager';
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
    const BRANCH_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
    const BRANCH_PREFIX_KEY = 'dsh-west-worktree-branch-prefix';
    function normalizeBranchPrefix(value) {
      return String(value ?? '').trim().replace(/^\/+|\/+$/g, '');
    }
    function isValidBranchPrefix(value) {
      const prefix = normalizeBranchPrefix(value);
      if (!prefix || prefix.length > 100 || !BRANCH_PREFIX_RE.test(prefix)) return false;
      return prefix.split('/').every((part) => {
        if (part.endsWith('.') || part.toLowerCase().endsWith('.lock') || part.includes('..')) return false;
        return !RESERVED_SLUG_NAMES.has(part.split('.')[0].toUpperCase());
      });
    }
    function readSavedBranchPrefix() {
      try {
        return localStorage.getItem(BRANCH_PREFIX_KEY) || '';
      } catch {
        return '';
      }
    }
    let savedBranchPrefix = readSavedBranchPrefix();
    function getSavedBranchPrefix() {
      return savedBranchPrefix;
    }
    function setSavedBranchPrefix(value) {
      const next = normalizeBranchPrefix(value);
      savedBranchPrefix = next;
      try {
        if (next) localStorage.setItem(BRANCH_PREFIX_KEY, next);
        else localStorage.removeItem(BRANCH_PREFIX_KEY);
      } catch {
        /* ignore */
      }
    }

    const zh = {
      open: '新建 west 工作树',
      title: '新建 west 工作树',
      desc: '为当前工作区创建一个任务工作树：每个仓库一条 git worktree，并打开一个新会话。不需要任何配置。',
      slugLabel: '任务名',
      slugPlaceholder: '例如 fix-hfp-audio',
      slugHint: '可用字母、数字、点、下划线和连字符，最长 64 个字符；不能含“..”、不能以“.”或“.lock”结尾，也不能用 Windows 保留设备名（如 CON、NUL）。',
      branchLabel: '分支：',
      branchPrefixLabel: '分支前缀',
      branchPrefixHint: '默认 wt，可改成 work/wt 等；分支名为 前缀/任务名。点「设为默认」会保存为下次新建时的默认值。',
      invalidBranchPrefix: '分支前缀不合规：需为字母、数字、点、下划线和连字符组成的路径（可含 /），不能含“..”、不能以“.”或“.lock”结尾，也不能用 Windows 保留设备名。',
      setAsDefault: '设为默认',
      defaultSaved: '已设为默认',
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
      deleteDesc: '将删除这个工作树的目录并从侧栏移除该工作区；已合并的任务分支会删除，未合并的分支会保留并提示。会话记录会保留在“未分组”。删除前请确认该工作树下没有仍在运行的会话。',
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
      branchesKeptNotice: '工作树已删除，但这些仓库的任务分支未合并、已保留：',
      activeSessionsWarning: '该工作树下有正在运行的会话，删除会被 Host 拒绝；请先停止它们。',
      phaseStarting: '准备中…',
      phasePreparing: '正在准备各仓库…',
      phaseWorktrees: '正在检出工作树：',
      phaseMirroring: '正在镜像工作区根配置…',
      phaseHooks: '正在执行 post-create 钩子…',
      phaseSaving: '正在保存登记…',
      managerButton: 'West 工作树',
      managerMenu: '管理 west 工作树…',
      managerTitle: 'West 工作树管理',
      managerRefresh: '刷新',
      managerCreate: '新建工作树',
      managerSearchPlaceholder: '搜索任务名、分支或路径',
      managerSource: '源工作区',
      managerNoSources: '没有发现登记过的 west 工作区。',
      managerNoWorktrees: '这个源工作区还没有工作树。',
      managerNoMatch: '没有匹配的工作树。',
      managerLoadFailed: '加载工作树列表失败。',
      managerOpen: '打开',
      managerOpenFailed: '打开工作树失败：',
      managerOpenDir: '打开目录',
      managerOpenDirFailed: '打开目录失败：',
      managerCopy: '复制路径',
      managerCopied: '路径已复制。',
      managerCopyFailed: '复制路径失败，请手动复制。',
      managerDelete: '删除',
      managerMissing: '目录丢失',
      managerIncomplete: '仓库缺失',
      managerDirty: '有改动',
      managerRunning: '运行中',
      managerOk: '正常',
      managerRepos: '仓库',
      managerDirtyRepos: '改动',
      managerActive: '运行中',
      managerCreated: '创建于',
      managerCleanup: '清理失效登记',
      managerCleanupConfirm: '将清理目录已丢失的登记记录（不会删除任何现有目录）。继续？',
      managerCleanupCancel: '取消',
      managerCleanupConfirmButton: '确认清理',
      managerCleanupDone: '已清理失效登记：',
      managerCleanupFailed: '清理失败：',
      managerCleanupNone: '没有需要清理的失效登记。',
      managerBranchesKept: '分支保留：',
      managerSummaryTotal: '总数',
      managerSummaryActive: '运行中',
      managerSummaryDirty: '有改动',
      managerSummaryMissing: '缺失',
      managerLoading: '正在加载…',
      managerWorking: '正在处理…',
      managerClose: '关闭',
      managerPanelPosition: '入口位置',
      managerPositionFront: '靠前',
      managerPositionDefault: '默认',
      managerPositionBack: '靠后',
    };

    const en = {
      open: 'New west worktree',
      title: 'New west worktree',
      desc: 'Create a task worktree for this workspace — a git worktree per repository — and open a new session. No configuration needed.',
      slugLabel: 'Task name',
      slugPlaceholder: 'e.g. fix-hfp-audio',
      slugHint: 'Letters, digits, dots, underscores and hyphens; 64 characters at most. No "..", no trailing "." or ".lock", and no Windows reserved device name (such as CON or NUL).',
      branchLabel: 'Branch: ',
      branchPrefixLabel: 'Branch prefix',
      branchPrefixHint: 'Default wt; use work/wt etc. Branch is prefix/task-name. "Set as default" saves it for next time.',
      invalidBranchPrefix: 'Invalid branch prefix: use path components of letters, digits, dots, underscores and hyphens (may contain "/"), without "..", a trailing "." or ".lock", or a Windows reserved device name.',
      setAsDefault: 'Set as default',
      defaultSaved: 'Default saved',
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
      deleteDesc: 'This deletes the worktree directory and removes the workspace from the sidebar; merged task branches are deleted while unmerged ones are kept and reported. Session history stays under "Ungrouped". Make sure no session is still running in this worktree before deleting it.',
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
      branchesKeptNotice: 'The worktree was removed, but these unmerged task branches were kept: ',
      activeSessionsWarning: 'Sessions are running in this worktree; removal will be refused until they stop.',
      phaseStarting: 'Preparing…',
      phasePreparing: 'Preparing repositories…',
      phaseWorktrees: 'Checking out worktrees:',
      phaseMirroring: 'Mirroring workspace-root configuration…',
      phaseHooks: 'Running post-create hooks…',
      phaseSaving: 'Saving the registry…',
      managerButton: 'West worktrees',
      managerMenu: 'Manage west worktrees…',
      managerTitle: 'West worktree manager',
      managerRefresh: 'Refresh',
      managerCreate: 'New worktree',
      managerSearchPlaceholder: 'Search task, branch or path',
      managerSource: 'Source workspace',
      managerNoSources: 'No registered west workspace found.',
      managerNoWorktrees: 'This source workspace has no worktrees yet.',
      managerNoMatch: 'No matching worktrees.',
      managerLoadFailed: 'Could not load worktrees.',
      managerOpen: 'Open',
      managerOpenFailed: 'Could not open the worktree: ',
      managerOpenDir: 'Open folder',
      managerOpenDirFailed: 'Could not open the folder: ',
      managerCopy: 'Copy path',
      managerCopied: 'Path copied.',
      managerCopyFailed: 'Could not copy the path.',
      managerDelete: 'Remove',
      managerMissing: 'Missing directory',
      managerIncomplete: 'Repositories missing',
      managerDirty: 'Changes',
      managerRunning: 'Running',
      managerOk: 'OK',
      managerRepos: 'Repos',
      managerDirtyRepos: 'Dirty',
      managerActive: 'Running',
      managerCreated: 'Created',
      managerCleanup: 'Clean stale entries',
      managerCleanupConfirm: 'Remove registry entries whose directory is gone (no existing directory is deleted). Continue?',
      managerCleanupCancel: 'Cancel',
      managerCleanupConfirmButton: 'Clean up',
      managerCleanupDone: 'Removed stale entries:',
      managerCleanupFailed: 'Cleanup failed:',
      managerCleanupNone: 'No stale entries to clean up.',
      managerBranchesKept: 'Branches kept:',
      managerSummaryTotal: 'Total',
      managerSummaryActive: 'Running',
      managerSummaryDirty: 'Dirty',
      managerSummaryMissing: 'Missing',
      managerLoading: 'Loading…',
      managerWorking: 'Working…',
      managerClose: 'Close',
      managerPanelPosition: 'Panel position',
      managerPositionFront: 'Top',
      managerPositionDefault: 'Default',
      managerPositionBack: 'Bottom',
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
      '.dsh-wwt-page{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:24px 24px 40px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
      '.dsh-wwt-page-inner{max-width:960px;margin:0 auto}',
      '.dsh-wwt-progress-track{height:4px;margin:6px 0 0;border-radius:999px;background:var(--dsw-alias-bg-base);overflow:hidden}',
      '.dsh-wwt-progress-fill{height:100%;background:var(--dsw-alias-brand-primary);transition:width .2s ease}',
      '.dsh-wwt-manager{width:min(860px,100%)}',
      '.dsh-wwt-manager-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}',
      '.dsh-wwt-manager-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}',
      '.dsh-wwt-manager-toolbar .dsh-wwt-input{width:auto;min-width:150px;height:32px;flex:1 1 180px}',
      '.dsh-wwt-manager-toolbar select.dsh-wwt-input{flex:0 1 220px}',
      '.dsh-wwt-position{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dsh-wwt-position .dsh-wwt-input{width:auto;min-width:72px;height:32px;padding:0 8px;font-size:12px}',
      '.dsh-wwt-pref-row{display:flex;align-items:center;gap:8px;margin-top:0}',
      '.dsh-wwt-pref-input{flex:1;min-width:0;width:auto}',
      '.dsh-wwt-pref-row .dsh-wwt-btn{height:36px}',
      '.dsh-wwt-manager-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:10px 0}',
      '.dsh-wwt-stat{padding:8px 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base)}',
      '.dsh-wwt-stat b{display:block;font-size:16px;line-height:22px}',
      '.dsh-wwt-stat span{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-wwt-manager-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}',
      '.dsh-wwt-manager-row{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;padding:10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base)}',
      '.dsh-wwt-manager-row-main{min-width:0;flex:1}',
      '.dsh-wwt-manager-row-title{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
      '.dsh-wwt-manager-path{margin-top:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.dsh-wwt-manager-meta{margin-top:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-wwt-manager-actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;flex:0 0 auto}',
      '.dsh-wwt-chip{display:inline-block;padding:1px 6px;border-radius:999px;font-size:11px;line-height:16px;border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.dsh-wwt-chip-warn{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.dsh-wwt-chip-info{color:var(--dsw-alias-label-primary)}',
      '.dsh-wwt-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:10000;padding:6px 12px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));border:.5px solid var(--dsw-alias-border-l2);box-shadow:0 4px 16px rgba(0,0,0,.2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);pointer-events:none;white-space:nowrap}',
      '@media(max-width:560px){.dsh-wwt-manager-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.dsh-wwt-manager-row{flex-direction:column}.dsh-wwt-manager-actions{justify-content:flex-start}}',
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
      bumpManager();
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
      bumpManager();
    }
    function useDeleteState() {
      return useSyncExternalStore(subscribeDelete, () => deleteState, () => deleteState);
    }

    // Shared state for the management page opened from the sidebar panel list and workspace menu.
    const MANAGER_SOURCE_KEY = 'dsh-west-worktree-manager-source';
    function readManagerSource() {
      try {
        return localStorage.getItem(MANAGER_SOURCE_KEY) || '';
      } catch {
        return '';
      }
    }
    let managerState = {
      sourcePath: '',
      selectedSource: readManagerSource(),
      pendingSelect: false,
      tick: 0,
    };
    const managerListeners = new Set();
    function emitManager() {
      for (const listener of managerListeners) listener();
    }
    function subscribeManager(listener) {
      managerListeners.add(listener);
      return () => managerListeners.delete(listener);
    }
    function setManagerState(patch) {
      managerState = { ...managerState, ...patch };
      emitManager();
    }
    function openManager(sourcePath) {
      const path = sourcePath || '';
      setManagerState({
        sourcePath: path,
        pendingSelect: path !== '',
        tick: managerState.tick + 1,
      });
    }
    function setManagerSource(value) {
      const source = value || '';
      try {
        if (source) localStorage.setItem(MANAGER_SOURCE_KEY, source);
        else localStorage.removeItem(MANAGER_SOURCE_KEY);
      } catch {
        /* ignore */
      }
      setManagerState({ selectedSource: source, pendingSelect: false });
    }
    function bumpManager() {
      setManagerState({ tick: managerState.tick + 1 });
    }
    function useManagerState() {
      return useSyncExternalStore(subscribeManager, () => managerState, () => managerState);
    }

    const PANEL_POSITION_KEY = 'dsh-west-worktree-panel-position';
    const PANEL_ORDER_VALUES = { front: 0.9, default: 5, back: 1000 };
    function readPanelPosition() {
      try {
        const value = localStorage.getItem(PANEL_POSITION_KEY);
        return value === 'front' || value === 'back' ? value : 'default';
      } catch {
        return 'default';
      }
    }
    let panelPosition = readPanelPosition();
    const panelPositionListeners = new Set();
    function emitPanelPosition() {
      for (const listener of panelPositionListeners) listener();
    }
    function subscribePanelPosition(listener) {
      panelPositionListeners.add(listener);
      return () => panelPositionListeners.delete(listener);
    }
    function setPanelPosition(value) {
      const next = value === 'front' || value === 'back' ? value : 'default';
      if (next === panelPosition) return;
      panelPosition = next;
      try {
        localStorage.setItem(PANEL_POSITION_KEY, next);
      } catch {
        /* ignore */
      }
      emitPanelPosition();
    }
    function panelOrderValue() {
      return PANEL_ORDER_VALUES[panelPosition] ?? PANEL_ORDER_VALUES.default;
    }
    function usePanelPosition() {
      return useSyncExternalStore(subscribePanelPosition, () => panelPosition, () => panelPosition);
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
      const [branchPrefix, setBranchPrefix] = useState('');
      const [defaultSaved, setDefaultSaved] = useState(false);
      const [progress, setProgress] = useState({ phase: '', done: 0, total: 0, current: '' });
      const [busy, setBusy] = useState(false);
      const [info, setInfo] = useState({ ready: false });
      const [elapsed, setElapsed] = useState(0);
      const inputRef = useRef(null);
      const dialogRef = useRef(null);
      const openerRef = useRef(null);
      const defaultSavedTimer = useRef(null);

      useEffect(() => () => {
        if (defaultSavedTimer.current) clearTimeout(defaultSavedTimer.current);
      }, []);

      useEffect(() => {
        if (!open) return undefined;
        openerRef.current = document.activeElement;
        setSlug('');
        setBase('current');
        setError('');
        setNotices([]);
        setCreated(false);
        setBranchPrefix(getSavedBranchPrefix());
        setDefaultSaved(false);
        if (defaultSavedTimer.current) {
          clearTimeout(defaultSavedTimer.current);
          defaultSavedTimer.current = null;
        }
        setProgress({ phase: '', done: 0, total: 0, current: '' });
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
                setInfo({
                  ready: true,
                  isWest: true,
                  owner: data.workspace || '',
                  root: data.root || '',
                  branchPrefix: data.branchPrefix || 'wt',
                });
                setBranchPrefix((current) => current || data.branchPrefix || 'wt');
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
      const effectiveBranchPrefix = normalizeBranchPrefix(branchPrefix) || 'wt';

      function saveAsDefault() {
        const prefix = normalizeBranchPrefix(branchPrefix);
        if (!isValidBranchPrefix(prefix)) {
          setError(t('invalidBranchPrefix'));
          return;
        }
        setSavedBranchPrefix(prefix);
        setBranchPrefix(prefix);
        setError('');
        setDefaultSaved(true);
        if (defaultSavedTimer.current) clearTimeout(defaultSavedTimer.current);
        defaultSavedTimer.current = setTimeout(() => {
          defaultSavedTimer.current = null;
          setDefaultSaved(false);
        }, 1800);
      }

      async function submit(event) {
        event.preventDefault();
        if (busy || notWest || unavailable || created || loading) return;
        const name = slug.trim();
        if (!isValidSlug(name)) {
          setError(t('invalidSlug'));
          return;
        }
        const prefix = normalizeBranchPrefix(branchPrefix);
        if (!isValidBranchPrefix(prefix)) {
          setError(t('invalidBranchPrefix'));
          return;
        }
        setBusy(true);
        setError('');
        setProgress({ phase: 'starting', done: 0, total: 0, current: '' });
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
            body: JSON.stringify({
              action: 'create', slug: name, base, branchPrefix: prefix, workspace: state.sourcePath, async: true,
            }),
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
          const jobId = data.jobId;
          if (jobId) {
            for (;;) {
              await new Promise((resolveWait) => setTimeout(resolveWait, 350));
              let jobPayload = null;
              try {
                const jobResponse = await fetch(API + '?job=' + encodeURIComponent(jobId), {
                  headers: { accept: 'application/json' },
                });
                jobPayload = await jobResponse.json();
              } catch {
                jobPayload = null;
              }
              if (!jobPayload || !jobPayload.ok || !jobPayload.job) {
                setBusy(false);
                setError((jobPayload && jobPayload.error) || t('createFailed'));
                return;
              }
              const job = jobPayload.job;
              if (job.progress) setProgress(job.progress);
              if (job.status === 'running') continue;
              if (job.status === 'done' && job.result) {
                data = job.result;
                break;
              }
              setBusy(false);
              setError(job.error || t('createFailed'));
              return;
            }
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

      function progressLabel(value) {
        const p = value || {};
        switch (p.phase) {
          case 'starting': return t('phaseStarting');
          case 'preparing': return t('phasePreparing');
          case 'worktrees': {
            let text = t('phaseWorktrees') + ' ' + (p.done || 0) + '/' + (p.total || 0);
            if (p.current) text += ' (' + p.current + ')';
            return text;
          }
          case 'mirroring': return t('phaseMirroring');
          case 'hooks': return t('phaseHooks');
          case 'saving': return t('phaseSaving');
          default: return t('working');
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
            h('label', { className: 'dsh-wwt-label', htmlFor: 'dsh-wwt-branch-prefix' }, t('branchPrefixLabel')),
            h(
              'div',
              { className: 'dsh-wwt-pref-row' },
              h('input', {
                id: 'dsh-wwt-branch-prefix',
                className: 'dsh-wwt-input dsh-wwt-pref-input',
                type: 'text',
                value: branchPrefix,
                disabled: busy || notWest || unavailable || loading,
                placeholder: 'wt',
                autoComplete: 'off',
                spellCheck: false,
                onChange: (event) => {
                  setBranchPrefix(event.target.value);
                  setDefaultSaved(false);
                  if (error) setError('');
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-wwt-btn',
                  disabled: busy || notWest || unavailable || loading,
                  onClick: saveAsDefault,
                },
                defaultSaved ? t('defaultSaved') : t('setAsDefault'),
              ),
            ),
            h('p', { className: 'dsh-wwt-hint' }, t('branchPrefixHint')),
            h(
              'p',
              { className: 'dsh-wwt-hint' },
              t('branchLabel') + ' ' + effectiveBranchPrefix + '/' + (slug.trim() || '<slug>'),
            ),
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
            busy
              ? h(
                  'div',
                  { className: 'dsh-wwt-progress', role: 'status' },
                  h('p', { className: 'dsh-wwt-hint' }, progressLabel(progress) + '  ' + elapsed + 's'),
                  progress && progress.phase === 'worktrees' && progress.total > 0
                    ? h(
                        'div',
                        { className: 'dsh-wwt-progress-track' },
                        h('div', {
                          className: 'dsh-wwt-progress-fill',
                          style: {
                            width: Math.min(100, Math.round(((progress.done || 0) / progress.total) * 100)) + '%',
                          },
                        }),
                      )
                    : null,
                )
              : null,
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
          if (state.workspaceId) {
            try {
              await removeWorkspace(state.workspaceId);
            } catch (exc) {
              workspaceError = String((exc && exc.message) || exc);
            }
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

    function GridIcon({ size = 16 } = {}) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z',
          stroke: 'currentColor',
          strokeWidth: '1.2',
          strokeLinejoin: 'round',
        }),
      );
    }

    function ManagerPage({ t, openWorkspace, workspaceIdForPath, openCreate, removeWorkspace, returnToConversation }) {
      const state = useManagerState();
      const [sources, setSources] = useState([]);
      const [query, setQuery] = useState('');
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState('');
      const [confirmCleanup, setConfirmCleanup] = useState(false);
      const [refreshKey, setRefreshKey] = useState(0);
      const [copyToast, setCopyToast] = useState('');
      const copyTimer = useRef(null);
      const panelPositionValue = usePanelPosition();

      useEffect(() => () => {
        if (copyTimer.current) clearTimeout(copyTimer.current);
      }, []);

      useEffect(() => {
        setQuery('');
        setError('');
        setNotice('');
        setBusy('');
        setConfirmCleanup(false);
        setCopyToast('');
      }, [state.sourcePath]);

      useEffect(() => {
        let alive = true;
        const load = async () => {
          setLoading(true);
          try {
            const response = await fetch(
              API + '?overview=1' + (state.sourcePath ? '&path=' + encodeURIComponent(state.sourcePath) : ''),
              { headers: { accept: 'application/json' } },
            );
            const payload = await response.json();
            if (!alive) return;
            if (!payload || !payload.ok) {
              setError((payload && payload.error) || t('managerLoadFailed'));
              return;
            }
            const nextSources = Array.isArray(payload.sources) ? payload.sources : [];
            setSources(nextSources);
            const hasSource = (path) => nextSources.some(
              (source) => normalizePath(source.workspace) === normalizePath(path),
            );
            let chosen = '';
            if (managerState.pendingSelect && payload.selected) chosen = payload.selected;
            else if (managerState.selectedSource && hasSource(managerState.selectedSource)) {
              chosen = managerState.selectedSource;
            } else {
              chosen = payload.selected || (nextSources[0] && nextSources[0].workspace) || '';
            }
            if (chosen !== managerState.selectedSource || managerState.pendingSelect) {
              setManagerSource(chosen);
            }
          } catch {
            if (alive) setError(t('managerLoadFailed'));
          } finally {
            if (alive) setLoading(false);
          }
        };
        void load();
        const timer = setInterval(() => {
          if (document.visibilityState !== 'hidden') void load();
        }, 15000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [state.sourcePath, state.tick, refreshKey]);

      const currentSource = sources.find(
        (source) => normalizePath(source.workspace) === normalizePath(state.selectedSource),
      ) || sources[0] || null;
      const worktrees = currentSource && Array.isArray(currentSource.worktrees) ? currentSource.worktrees : [];
      const filtered = worktrees.filter((wt) => {
        const text = query.trim().toLowerCase();
        if (!text) return true;
        return [wt.slug, wt.branch, wt.path].some(
          (value) => typeof value === 'string' && value.toLowerCase().includes(text),
        );
      });
      const summary = {
        total: worktrees.length,
        active: worktrees.reduce((sum, wt) => sum + (Number(wt.activeSessions) || 0), 0),
        dirty: worktrees.filter((wt) => Array.isArray(wt.dirtyRepos) && wt.dirtyRepos.length > 0).length,
        missing: worktrees.filter((wt) => wt.missing).length,
      };
      const missingWorktrees = worktrees.filter((wt) => wt.missing);

      async function refresh() {
        setError('');
        setRefreshKey((value) => value + 1);
      }

      async function openItem(wt) {
        if (busy) return;
        setBusy('open:' + wt.slug);
        setError('');
        try {
          await openWorkspace(wt.path);
          returnToConversation();
        } catch (err) {
          setBusy('');
          setError(t('managerOpenFailed') + String((err && err.message) || err));
        }
      }

      async function copyPath(path) {
        try {
          await navigator.clipboard.writeText(path);
          setCopyToast(t('managerCopied'));
          if (copyTimer.current) clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopyToast(''), 1800);
          setError('');
        } catch {
          setError(t('managerCopyFailed'));
        }
      }

      async function openDirectory(wt) {
        if (busy || !currentSource) return;
        setBusy('dir:' + wt.slug);
        setError('');
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              action: 'open-directory',
              slug: wt.slug,
              workspace: currentSource.workspace,
            }),
          });
          const payload = await response.json().catch(() => null);
          if (!payload || !payload.ok) {
            throw new Error((payload && payload.error) || ('HTTP ' + response.status));
          }
        } catch (err) {
          setError(t('managerOpenDirFailed') + String((err && err.message) || err));
        } finally {
          setBusy('');
        }
      }

      function deleteItem(wt) {
        if (busy) return;
        openDeleteDialog(workspaceIdForPath(wt.path), wt.path);
      }

      async function cleanupMissing() {
        if (!currentSource || busy) return;
        if (missingWorktrees.length === 0) {
          setNotice(t('managerCleanupNone'));
          setConfirmCleanup(false);
          return;
        }
        setBusy('cleanup');
        setError('');
        setNotice('');
        const cleaned = [];
        const failed = [];
        const kept = [];
        for (const wt of missingWorktrees) {
          try {
            const response = await fetch(API, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({
                action: 'remove',
                slug: wt.slug,
                workspace: currentSource.workspace,
                force: false,
              }),
            });
            const payload = await response.json().catch(() => null);
            if (payload && payload.ok) {
              cleaned.push(wt.slug);
              if (Array.isArray(payload.branchesKept) && payload.branchesKept.length > 0) {
                kept.push(...payload.branchesKept);
              }
              const workspaceId = workspaceIdForPath(wt.path);
              if (workspaceId) {
                try {
                  await removeWorkspace(workspaceId);
                } catch {
                  /* the missing directory is already gone; ignore sidebar cleanup errors */
                }
              }
            } else {
              failed.push(wt.slug + ': ' + ((payload && payload.error) || ('HTTP ' + response.status)));
            }
          } catch (err) {
            failed.push(wt.slug + ': ' + String((err && err.message) || err));
          }
        }
        setBusy('');
        setConfirmCleanup(false);
        if (failed.length > 0) {
          setError(t('managerCleanupFailed') + '\n' + failed.join('\n'));
        }
        if (cleaned.length > 0) {
          setNotice(
            t('managerCleanupDone') + ' ' + cleaned.join(', ')
            + (kept.length > 0 ? '\n' + t('managerBranchesKept') + ' ' + kept.join(', ') : ''),
          );
        }
        setRefreshKey((value) => value + 1);
      }

      return h(
        'div',
        { className: 'dsh-wwt-page' },
        h(
          'div',
          { className: 'dsh-wwt-page-inner' },
          h(
            'div',
            {
              className: 'dsh-wwt-manager-head',
            },
            h('h2', { id: 'dsh-wwt-manager-title', className: 'dsh-wwt-title', style: { margin: 0 } }, t('managerTitle')),
          ),
          currentSource
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'dsh-wwt-manager-toolbar' },
                    sources.length > 0
                      ? h(
                          'select',
                          {
                            className: 'dsh-wwt-input',
                            value: currentSource.workspace,
                            'aria-label': t('managerSource'),
                            onChange: (event) => setManagerSource(event.target.value),
                          },
                          sources.map((source) => h(
                            'option',
                            { key: source.workspace, value: source.workspace },
                            source.title + ' — ' + source.workspace,
                          )),
                        )
                      : null,
                    h('input', {
                      className: 'dsh-wwt-input',
                      type: 'search',
                      value: query,
                      placeholder: t('managerSearchPlaceholder'),
                      'aria-label': t('managerSearchPlaceholder'),
                      onChange: (event) => setQuery(event.target.value),
                    }),
                    h(
                      'button',
                      { type: 'button', className: 'dsh-wwt-btn', disabled: loading || !!busy, onClick: () => void refresh() },
                      t('managerRefresh'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-wwt-btn dsh-wwt-primary',
                        disabled: !!busy,
                        onClick: () => openCreate(currentSource.workspace),
                      },
                      t('managerCreate'),
                    ),
                    h(
                      'label',
                      { className: 'dsh-wwt-position' },
                      h('span', null, t('managerPanelPosition')),
                      h(
                        'select',
                        {
                          className: 'dsh-wwt-input',
                          value: panelPositionValue,
                          onChange: (event) => setPanelPosition(event.target.value),
                        },
                        h('option', { value: 'front' }, t('managerPositionFront')),
                        h('option', { value: 'default' }, t('managerPositionDefault')),
                        h('option', { value: 'back' }, t('managerPositionBack')),
                      ),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'dsh-wwt-manager-summary' },
                    h('div', { className: 'dsh-wwt-stat' }, h('b', null, String(summary.total)), h('span', null, t('managerSummaryTotal'))),
                    h('div', { className: 'dsh-wwt-stat' }, h('b', null, String(summary.active)), h('span', null, t('managerSummaryActive'))),
                    h('div', { className: 'dsh-wwt-stat' }, h('b', null, String(summary.dirty)), h('span', null, t('managerSummaryDirty'))),
                    h('div', { className: 'dsh-wwt-stat' }, h('b', null, String(summary.missing)), h('span', null, t('managerSummaryMissing'))),
                  ),
                  missingWorktrees.length > 0
                    ? confirmCleanup
                      ? h(
                          'div',
                          { className: 'dsh-wwt-notice', role: 'status' },
                          h('p', { className: 'dsh-wwt-notice-item' }, t('managerCleanupConfirm')),
                          h(
                            'div',
                            { className: 'dsh-wwt-actions', style: { marginTop: 8 } },
                            h(
                              'button',
                              { type: 'button', className: 'dsh-wwt-btn', disabled: !!busy, onClick: () => setConfirmCleanup(false) },
                              t('managerCleanupCancel'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-wwt-btn dsh-wwt-danger',
                                disabled: !!busy,
                                onClick: () => void cleanupMissing(),
                              },
                              t('managerCleanupConfirmButton'),
                            ),
                          ),
                        )
                      : h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-wwt-btn',
                            disabled: !!busy,
                            onClick: () => setConfirmCleanup(true),
                          },
                          t('managerCleanup') + ' (' + missingWorktrees.length + ')',
                        )
                    : null,
                  loading && sources.length === 0
                    ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, t('managerLoading'))
                    : null,
                  busy ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, t('managerWorking')) : null,
                  notice ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, notice) : null,
                  error ? h('p', { className: 'dsh-wwt-error', role: 'alert' }, error) : null,
                  filtered.length === 0
                    ? h(
                        'p',
                        { className: 'dsh-wwt-hint' },
                        worktrees.length === 0 ? t('managerNoWorktrees') : t('managerNoMatch'),
                      )
                    : h(
                        'div',
                        { className: 'dsh-wwt-manager-list' },
                        filtered.map((wt) => {
                          const dirtyCount = Array.isArray(wt.dirtyRepos) ? wt.dirtyRepos.length : 0;
                          const active = Number(wt.activeSessions) || 0;
                          const badges = [];
                          if (wt.missing) {
                            badges.push(['warn', t('managerMissing')]);
                          } else {
                            if (wt.repos > 0 && wt.reposPresent < wt.repos) {
                              badges.push(['warn', t('managerIncomplete')]);
                            }
                            if (dirtyCount > 0) badges.push(['warn', t('managerDirty')]);
                            if (active > 0) badges.push(['info', t('managerRunning')]);
                            if (badges.length === 0) badges.push(['ok', t('managerOk')]);
                          }
                          return h(
                            'div',
                            { key: wt.slug, className: 'dsh-wwt-manager-row' },
                            h(
                              'div',
                              { className: 'dsh-wwt-manager-row-main' },
                              h(
                                'div',
                                { className: 'dsh-wwt-manager-row-title' },
                                h('strong', null, wt.slug),
                                wt.branch ? h('span', { className: 'dsh-wwt-chip' }, wt.branch) : null,
                                badges.map((badge, index) => h(
                                  'span',
                                  { key: index, className: 'dsh-wwt-chip dsh-wwt-chip-' + badge[0] },
                                  badge[1],
                                )),
                              ),
                              h('div', { className: 'dsh-wwt-manager-path' }, wt.path || ''),
                              h(
                                'div',
                                { className: 'dsh-wwt-manager-meta' },
                                t('managerRepos') + ' ' + (wt.reposPresent || 0) + '/' + (wt.repos || 0)
                                + ' · ' + t('managerDirtyRepos') + ' ' + dirtyCount
                                + ' · ' + t('managerActive') + ' ' + active
                                + (wt.createdAt ? ' · ' + t('managerCreated') + ' ' + new Date(wt.createdAt).toLocaleString() : ''),
                              ),
                            ),
                            h(
                              'div',
                              { className: 'dsh-wwt-manager-actions' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dsh-wwt-btn',
                                  disabled: !!busy || wt.missing,
                                  onClick: () => void openItem(wt),
                                },
                                t('managerOpen'),
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dsh-wwt-btn',
                                  disabled: !!busy || wt.missing,
                                  onClick: () => void openDirectory(wt),
                                },
                                t('managerOpenDir'),
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dsh-wwt-btn',
                                  disabled: !!busy,
                                  onClick: () => void copyPath(wt.path),
                                },
                                t('managerCopy'),
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dsh-wwt-btn dsh-wwt-danger',
                                  disabled: !!busy || wt.missing,
                                  onClick: () => deleteItem(wt),
                                },
                                t('managerDelete'),
                              ),
                            ),
                          );
                        }),
                      ),
                )
              : h(
                  React.Fragment,
                  null,
                  loading
                    ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, t('managerLoading'))
                    : h('p', { className: 'dsh-wwt-hint' }, t('managerNoSources')),
                  notice ? h('p', { className: 'dsh-wwt-hint', role: 'status' }, notice) : null,
                  error ? h('p', { className: 'dsh-wwt-error', role: 'alert' }, error) : null,
                ),
        ),
        copyToast ? h('div', { className: 'dsh-wwt-toast', role: 'status' }, copyToast) : null,
      );
    }

    return {
      name: NS,
      inject: ['slots', 'locale', 'workspaces', 'uiWorkspace', 'contextMenus', 'layout', 'sessions'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${NS}: dictionaries`);
        const t = ctx.locale.bind(NS);

        ctx.effect(() => {
          const selector = 'style[data-plugin-css="dsh-west-worktree"]';
          let style = document.querySelector(selector);
          if (!style) {
            style = document.createElement('style');
            style.dataset.pluginCss = 'dsh-west-worktree';
            document.head.appendChild(style);
          }
          style.textContent = CSS;
          return () => {
            style.remove();
          };
        }, `${NS}: styles`);

        const findWorkspaceByPath = (path) => {
          try {
            const items = ctx.workspaces.list.getSnapshot().items || [];
            return items.find((item) => normalizePath(item.path) === normalizePath(path)) || null;
          } catch {
            return null;
          }
        };
        const openWorkspacePath = async (path) => {
          const existing = findWorkspaceByPath(path);
          const workspace = existing || await ctx.workspaces.create({ path });
          try {
            const workspaces = ctx.workspaces.list.getSnapshot();
            const archived = Array.isArray(workspaces.archivedSessionIds) ? workspaces.archivedSessionIds : [];
            const sessions = ctx.sessions && ctx.sessions.list ? ctx.sessions.list.getSnapshot() : null;
            const byId = sessions && sessions.byId ? sessions.byId : {};
            const candidates = (Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [])
              .filter((id) => !archived.includes(id))
              .map((id) => byId[id])
              .filter((session) => session && session.origin !== 'subagent')
              .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            const preferred = candidates.find((session) => !session.blank)
              || candidates.find((session) => session.blank);
            if (preferred) {
              ctx.uiWorkspace.openSession(preferred.id);
              return;
            }
          } catch {
            /* fall back to the normal workspace open */
          }
          await ctx.uiWorkspace.openWorkspace(workspace.workspaceId);
        };
        const openCreatedWorkspace = async (path) => {
          await openWorkspacePath(path);
          return true;
        };
        const workspaceIdForPath = (path) => {
          const found = findWorkspaceByPath(path);
          return found ? found.workspaceId : null;
        };
        const showManager = (sourcePath) => {
          openManager(sourcePath);
          try {
            ctx.layout.selectPanel(MANAGER_PANEL_ID);
          } catch {
            /* ignore */
          }
        };
        const returnToConversation = () => {
          try {
            ctx.layout.selectPanel(null);
          } catch {
            /* ignore */
          }
        };

        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'west-worktree' }, BranchIcon),
        );
        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'west-worktree-delete' }, TrashIcon),
        );
        ctx.slots.inject('contextMenu.icon', () =>
          ctx.slots.register({ name: 'contextMenu.icon', key: 'west-worktree-manage' }, GridIcon),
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
                      openDialog(target.path, openCreatedWorkspace);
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
              id: 'west-worktree.manage',
              target: 'workspace',
              order: 190,
              resolve: (target) => {
                if (!target || !isWestPath(target.path)) return [];
                return [
                  {
                    id: 'manage',
                    label: t('managerMenu'),
                    icon: { key: 'west-worktree-manage' },
                    separatorBefore: true,
                    run: () => showManager(target.path),
                  },
                ];
              },
            }),
          'west-worktree: manager menu entry',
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
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: MANAGER_PANEL_ID, locale: NS },
            () => h(ManagerPage, {
              t,
              openWorkspace: openWorkspacePath,
              workspaceIdForPath,
              removeWorkspace: (workspaceId) => ctx.workspaces.delete(workspaceId),
              openCreate: (sourcePath) => openDialog(sourcePath, openCreatedWorkspace),
              returnToConversation,
            }),
          ),
        );
        ctx.slots.inject('sidebar.panellist', () => {
          let dispose = null;
          const sync = () => {
            if (dispose) {
              dispose();
              dispose = null;
            }
            dispose = ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: MANAGER_PANEL_ID,
                order: panelOrderValue(),
                locale: NS,
                label: () => t('managerButton'),
              },
              GridIcon,
            );
          };
          sync();
          const unsubscribe = subscribePanelPosition(sync);
          return () => {
            unsubscribe();
            if (dispose) dispose();
          };
        });
      },
    };
  },
});
