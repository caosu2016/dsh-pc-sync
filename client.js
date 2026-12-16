window.__ModuleLoader__.load({
  id: '@local/dsh-pc-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const API = '/api/dsh-pc-sync';
    const NAMESPACE = 'pcSync';

    const STRINGS = {
      zh: {
        connectTitle: '连接私有 Git 仓库',
        editSettings: '修改同步设置',
        connectDescription: '填写你自己的私有 GitHub 仓库地址。插件只同步会话、附件与工作区文件，不读取或上传模型密钥和插件配置。',
        remoteLabel: '私有 Git 仓库地址',
        remotePlaceholder: 'https://github.com/你的用户名/仓库名.git',
        machineLabel: '这台 PC 的名称',
        machinePlaceholder: '例如：办公室电脑',
        syncIntervalLabel: '自动同步间隔（分钟）',
        syncIntervalHelp: '定时自动同步的运行间隔，默认 30 分钟，可设置 0–1440 分钟。设置为 0 时不执行定时同步；启动后、每轮对话结束后以及手动的同步仍会照常运行。',
        syncIntervalSave: '保存间隔',
        syncIntervalSaving: '保存中…',
        syncIntervalSaved: '已保存，后续定时同步将按新间隔运行。',
        syncIntervalInvalid: '请输入 0–1440 的整数分钟。',
        gitLabel: 'Git 可执行文件路径（可选）',
        gitPlaceholder: '留空则自动查找',
        gitMissing: '未找到 Git。请安装 Git for Windows，或填写 Git 可执行文件路径。',
        credentialsNote: '登录凭据由 Git 凭据管理器保存；不要把令牌写进仓库地址。首次推送时可能弹出 GitHub 登录窗口。',
        saveAndSync: '保存并开始同步',
        saving: '保存中…',
        cancel: '取消',
        syncNow: '立即同步',
        syncing: '正在同步…',
        autoSync: '自动同步',
        editSettingsButton: '修改设置',
        statusSynced: '已是最新',
        statusConnectedWaiting: '已连接，等待首次同步',
        statusPaused: '自动同步已暂停',
        statusFailed: '上次同步失败',
        statusWaiting: '等待正在运行的会话结束',
        statusConflict: '已同步，有冲突副本待处理',
        statusPartial: '会话已备份，工作区待对话结束后同步',
        lastSyncAt: '上次同步',
        noSyncYet: '还没有同步记录。点击“立即同步”开始。',
        recentResult: '最近一次同步结果',
        lastError: '错误',
        warnings: '提示',
        noStats: '没有需要同步的变更',
        remote: '远程仓库',
        thisPc: '本机',
        conflictsTitle: '需要查看的冲突副本',
        conflictsHelp: '原路径保留本机版本，另一台 PC 的修改保存在带 .conflict- 的副本里。请手动合并或删除副本，然后清除提示。',
        conflictOriginal: '原文件',
        conflictCopy: '远端版本',
        ackConflicts: '清除冲突提示',
        'conflict_both-modified': '两台 PC 都修改了这个文件。',
        'conflict_remote-deleted-local-modified': '远端删除了文件，但本机修改过它；已保留本机版本。',
        'conflict_local-deleted-remote-modified': '本机删除了文件，但远端修改过它；远端版本另存为副本。',
        workspacesTitle: '同步的工作区',
        workspaceCreatedBadge: '已在本机创建',
        noWorkspaces: '还没有可同步的工作区。',
        sessionsTitle: '本地会话',
        sessionsHelp: '删除会把会话移到本插件的回收站，从 DSH 会话列表和同步仓库移除，并同步到其他 PC。正在使用的会话不能删除。',
        noSessions: '没有可管理的本地会话。',
        trashTitle: '回收站',
        trashHelp: '回收站里的会话不会出现在 DSH 主界面。恢复会回到原工作区；永久删除后无法恢复。',
        noTrash: '回收站为空。',
        deleteSession: '移入回收站',
        restoreSession: '恢复',
        purgeSession: '永久删除',
        confirmDelete: '确定把这条会话移入回收站吗？',
        confirmPurge: '永久删除后无法恢复，确定继续吗？',
        deletedAt: '删除时间',
        sessionUntitled: '未命名会话',
        sessionsErrorPrefix: '无法读取本地会话列表：',
        trashErrorPrefix: '无法读取回收站：',
        syncAfterChangeFailed: '本地操作已完成，但同步失败：',
        updateTitle: '插件版本更新',
        updateDescription: 'DSH 启动后本插件首次运行时检查一次 GitHub 上的新版。发现更新或检查失败时会阻止同步并关闭自动同步；可以更新插件后重启，或手动重新开启自动同步（之后不再检查版本）。',
        updateCurrent: '当前版本',
        updateLatest: '最新版本',
        updateCheck: '检查更新',
        updateAction: '更新插件到最新版',
        updateChecking: '正在检查…',
        updateApplying: '正在下载并更新…',
        updateSuccess: '新版本已下载并应用，请重启 DSH 完成更新。',
        updateNone: '已是最新版本。',
        updateRestartPending: '更新已下载，请重启 DSH 完成更新。',
        updateCheckFailed: '检查更新失败：',
        updateRestartRequired: '需要重启 DSH 生效',
        startupCheckPaused: '启动版本检查未通过，自动同步已关闭。请先更新插件并重启 DSH，或手动开启自动同步。',
        ignoreAction: '停止同步',
        unignoreAction: '恢复同步',
        sessionIgnoredBadge: '已停止同步',
        confirmIgnore: '停止同步后，这个会话不会进入 Git 仓库，也不会被远端版本覆盖。确定继续吗？',
        sessionsHelpMore: '正在使用的会话不能删除。「停止同步」只影响本机：会话保留在本地，不再上传、导入或随同步更新。',
        backupsTitle: '全量备份与还原',
        backupsHelp: '手动创建本地全量备份，包含会话、附件、工作区登记、投影缓存和插件状态。还原会替换本地数据并关闭自动同步；还原后请重启 DSH。',
        createBackup: '创建全量备份',
        creatingBackup: '正在备份…',
        restoreBackup: '还原此备份',
        confirmRestore: '还原会覆盖当前本地会话、附件和工作区登记，并关闭自动同步。确定继续吗？',
        restoringBackup: '正在还原…',
        noBackups: '还没有手动备份。',
        backupCreatedAt: '创建时间',
        backupSessions: '会话数',
        backupSize: '大小',
        backupRestored: '备份已还原，自动同步已关闭。请重启 DSH 使数据生效，确认正常后再手动启用自动同步。',
        backupsErrorPrefix: '无法读取备份列表：',
        footerNote: '自动同步会在每轮对话结束后、启动后和定时轮询时运行。有会话正在运行时不会应用文件变化；仍打开的会话收到远端更新后，需要重启 DSH 才会写入本机副本。',
        loading: '正在读取同步状态…',
        fetchErrorPrefix: '读取同步状态失败：',
        stat_sessionsImported: '导入会话',
        stat_sessionsUpdated: '更新会话',
        stat_sessionsBranched: '分叉副本',
        stat_sessionsExported: '导出会话',
        stat_sessionsSkipped: '跳过会话',
        stat_sessionsWaiting: '等待重启更新',
        stat_attachmentsImported: '导入附件',
        stat_attachmentsUploaded: '上传附件',
        stat_workspacesCreated: '新建工作区',
        stat_workspaceCommits: '工作区提交',
        stat_conflictCopies: '冲突副本',
        errorUnknown: '操作失败。',
      },
      en: {
        connectTitle: 'Connect a private Git repository',
        editSettings: 'Change sync settings',
        connectDescription: 'Enter your own private GitHub repository URL. The plugin syncs session logs, attachments, and workspace files only; it never reads or uploads model keys or plugin configuration.',
        remoteLabel: 'Private Git repository URL',
        remotePlaceholder: 'https://github.com/your-name/your-repo.git',
        machineLabel: 'Name for this PC',
        machinePlaceholder: 'For example: Office PC',
        syncIntervalLabel: 'Automatic sync interval (minutes)',
        syncIntervalHelp: 'Interval for scheduled automatic syncs. Default 30 minutes; valid range is 0–1440 minutes. 0 disables periodic syncs only; startup, end-of-turn, and manual syncs still run.',
        syncIntervalSave: 'Save interval',
        syncIntervalSaving: 'Saving…',
        syncIntervalSaved: 'Saved. Future scheduled syncs will use the new interval.',
        syncIntervalInvalid: 'Enter a whole number of minutes from 0 to 1440.',
        gitLabel: 'Git executable (optional)',
        gitPlaceholder: 'Leave blank to detect automatically',
        gitMissing: 'Git was not found. Install Git for Windows, or enter the Git executable path.',
        credentialsNote: 'Git Credential Manager stores your login. Do not put tokens in the repository URL. A GitHub sign-in window may open on the first push.',
        saveAndSync: 'Save and start syncing',
        saving: 'Saving…',
        cancel: 'Cancel',
        syncNow: 'Sync now',
        syncing: 'Syncing…',
        autoSync: 'Automatic sync',
        editSettingsButton: 'Change settings',
        statusSynced: 'Up to date',
        statusConnectedWaiting: 'Connected; waiting for the first sync',
        statusPaused: 'Automatic sync is paused',
        statusFailed: 'Last sync failed',
        statusWaiting: 'Waiting for active conversations to finish',
        statusConflict: 'Synced; conflict copies need review',
        statusPartial: 'Sessions backed up; workspace files wait for the conversation to finish',
        lastSyncAt: 'Last sync',
        noSyncYet: 'No sync yet. Choose “Sync now” to start.',
        recentResult: 'Latest result',
        lastError: 'Error',
        warnings: 'Notes',
        noStats: 'No changes to sync',
        remote: 'Remote repository',
        thisPc: 'This PC',
        conflictsTitle: 'Conflict copies to review',
        conflictsHelp: 'The local version stays at the original path. Changes from the other PC are saved beside it with a .conflict- suffix. Merge or delete the copy, then clear this notice.',
        conflictOriginal: 'Original path',
        conflictCopy: 'Remote version',
        ackConflicts: 'Clear conflict notice',
        'conflict_both-modified': 'Both PCs modified this file.',
        'conflict_remote-deleted-local-modified': 'The other PC deleted this file, but this PC modified it. The local version was kept.',
        'conflict_local-deleted-remote-modified': 'This PC deleted this file, but the other PC modified it. The original path stays deleted and the remote version is kept as a copy.',
        workspacesTitle: 'Synced workspaces',
        workspaceCreatedBadge: 'Created on this PC',
        noWorkspaces: 'No workspaces to sync yet.',
        sessionsTitle: 'Local sessions',
        sessionsHelp: 'Moving a session to this plugin’s recycle bin removes it from DSH and the sync repository and propagates the deletion to other PCs. Sessions currently in use cannot be deleted.',
        noSessions: 'No local sessions to manage.',
        trashTitle: 'Recycle bin',
        trashHelp: 'Recycled sessions are hidden from the DSH interface. Restore returns a session to its original workspace; permanent deletion cannot be undone.',
        noTrash: 'The recycle bin is empty.',
        deleteSession: 'Move to recycle bin',
        restoreSession: 'Restore',
        purgeSession: 'Delete permanently',
        confirmDelete: 'Move this session to the recycle bin?',
        confirmPurge: 'Permanent deletion cannot be undone. Continue?',
        deletedAt: 'Deleted',
        sessionUntitled: 'Untitled session',
        sessionsErrorPrefix: 'Could not read local sessions: ',
        trashErrorPrefix: 'Could not read recycle bin: ',
        syncAfterChangeFailed: 'The local change succeeded, but sync failed: ',
        updateTitle: 'Plugin version update',
        updateDescription: 'Once when the plugin starts with DSH, it checks GitHub for a newer version. A newer version or a failed check blocks sync and turns off automatic sync; update and restart, or manually re-enable automatic sync (later syncs do not check again).',
        updateCurrent: 'Current version',
        updateLatest: 'Latest version',
        updateCheck: 'Check for updates',
        updateAction: 'Update plugin to latest',
        updateChecking: 'Checking…',
        updateApplying: 'Downloading and applying…',
        updateSuccess: 'The new version was downloaded and applied. Restart DSH to finish updating.',
        updateNone: 'You are on the latest version.',
        updateRestartPending: 'An update is downloaded. Restart DSH to finish updating.',
        updateCheckFailed: 'Update check failed: ',
        updateRestartRequired: 'Restart DSH to apply',
        startupCheckPaused: 'The startup version check did not pass, so automatic sync is off. Update the plugin and restart DSH, or manually re-enable automatic sync.',
        ignoreAction: 'Stop syncing',
        unignoreAction: 'Resume syncing',
        sessionIgnoredBadge: 'Sync stopped',
        confirmIgnore: 'After stopping sync this session will not enter the Git repository and will not be overwritten by remote versions. Continue?',
        sessionsHelpMore: 'Sessions in use cannot be deleted. “Stop syncing” is local only: the session stays on this PC and is no longer uploaded, imported, or updated by sync.',
        backupsTitle: 'Full backup and restore',
        backupsHelp: 'Create manual local full backups containing sessions, attachments, workspace registry, projection cache, and plugin state. Restore replaces local data and turns off automatic sync; restart DSH afterwards.',
        createBackup: 'Create full backup',
        creatingBackup: 'Backing up…',
        restoreBackup: 'Restore this backup',
        confirmRestore: 'Restore replaces current local sessions, attachments, and workspace registry and turns off automatic sync. Continue?',
        restoringBackup: 'Restoring…',
        noBackups: 'No manual backups yet.',
        backupCreatedAt: 'Created',
        backupSessions: 'Sessions',
        backupSize: 'Size',
        backupRestored: 'Backup restored and automatic sync is off. Restart DSH to apply the restored data, then re-enable automatic sync when ready.',
        backupsErrorPrefix: 'Could not read backups: ',
        footerNote: 'Automatic sync runs after each turn, shortly after startup, and periodically. File changes are not applied while a conversation is running. Updates to a session that is still open in DSH are written after DSH restarts.',
        loading: 'Reading sync status…',
        fetchErrorPrefix: 'Could not read sync status: ',
        stat_sessionsImported: 'sessions imported',
        stat_sessionsUpdated: 'sessions updated',
        stat_sessionsBranched: 'branch copies',
        stat_sessionsExported: 'sessions exported',
        stat_sessionsSkipped: 'sessions skipped',
        stat_sessionsWaiting: 'waiting for restart',
        stat_attachmentsImported: 'attachments imported',
        stat_attachmentsUploaded: 'attachments uploaded',
        stat_workspacesCreated: 'workspaces created',
        stat_workspaceCommits: 'workspace commits',
        stat_conflictCopies: 'conflict copies',
        errorUnknown: 'The operation failed.',
      },
    };

    const CSS = `
      .pc-sync-root { width:100%; max-width:920px; color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.55; }
      .pc-sync-root *, .pc-sync-root *::before, .pc-sync-root *::after { box-sizing:border-box; }
      .pc-sync-root h3 { margin:0; font-size:14px; line-height:1.4; font-weight:600; }
      .pc-sync-root p { margin:0; }
      .pc-sync-card { background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1); border-radius:14px; padding:18px; display:grid; gap:18px; min-width:0; }
      .pc-sync-root code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; overflow-wrap:anywhere; white-space:pre-wrap; }
      .pc-sync-btn { appearance:none; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:6px 11px; font:inherit; line-height:1.35; cursor:pointer; white-space:nowrap; }
      .pc-sync-btn:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
      .pc-sync-btn:focus-visible, .pc-sync-input:focus-visible, .pc-sync-switch:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .pc-sync-btn:disabled { opacity:.55; cursor:not-allowed; }
      .pc-sync-btn-primary { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); font-weight:600; }
      .pc-sync-input { width:100%; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); padding:8px 10px; font:inherit; line-height:1.45; }
      .pc-sync-input::placeholder { color:var(--dsw-alias-label-secondary); opacity:.8; }
      .pc-sync-switch { appearance:none; display:inline-flex; align-items:center; gap:7px; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--dsw-alias-label-secondary); padding:5px 6px; font:inherit; line-height:1.35; cursor:pointer; white-space:nowrap; }
      .pc-sync-switch:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
      .pc-sync-switch:disabled { opacity:.55; cursor:not-allowed; }
      .pc-sync-spin { width:14px; height:14px; flex:0 0 auto; border-radius:50%; border:2px solid var(--dsw-alias-border-l2); border-top-color:var(--dsw-alias-brand-primary); animation:pc-sync-spin .85s linear infinite; }
      @keyframes pc-sync-spin { to { transform:rotate(360deg); } }
      .pc-sync-link-button { appearance:none; border:0; background:transparent; padding:0; color:var(--dsw-alias-brand-primary); font:inherit; cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
      @media (prefers-reduced-motion:reduce) { .pc-sync-spin { animation:none; } }
      @media (max-width:520px) { .pc-sync-card { padding:14px; gap:14px; } }
    `;

    const muted = { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' };
    const breakWord = { overflowWrap: 'anywhere', minWidth: 0 };
    const row = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' };
    const pill = { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '3px 8px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.45 };
    const callout = (tone) => ({ display: 'grid', gap: '6px', padding: '10px 12px', borderLeft: '3px solid var(--dsw-alias-state-' + tone + '-primary)', borderRadius: '0 8px 8px 0', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 });

    function SyncPanel({ t }) {
      const tr = useCallback((key) => {
        const value = typeof t === 'function' ? t(key) : undefined;
        return typeof value === 'string' && value !== key ? value : (STRINGS.zh[key] ?? key);
      }, [t]);
      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [fetchError, setFetchError] = useState('');
      const [actionError, setActionError] = useState('');
      const [pending, setPending] = useState('');
      const [editing, setEditing] = useState(false);
      const [remote, setRemote] = useState('');
      const [machine, setMachine] = useState('');
      const [gitPath, setGitPath] = useState('');
      const [intervalMinutes, setIntervalMinutes] = useState('30');
      const [intervalNotice, setIntervalNotice] = useState('');
      const formReady = useRef(false);
      const inFlight = useRef(false);
      const mounted = useRef(true);

      const request = useCallback(async (endpoint, options = {}) => {
        const response = await fetch(API + endpoint, {
          method: options.method || 'GET',
          credentials: 'same-origin',
          headers: options.body ? { 'content-type': 'application/json' } : undefined,
          body: options.body ? JSON.stringify(options.body) : undefined,
        });
        let data = null;
        try {
          data = await response.json();
        } catch {
          throw new Error('HTTP ' + response.status);
        }
        if (!response.ok || data?.ok === false) {
          const error = new Error(data?.error || ('HTTP ' + response.status));
          error.data = data;
          throw error;
        }
        return data;
      }, []);

      const refresh = useCallback(async () => {
        if (inFlight.current) return;
        inFlight.current = true;
        try {
          const data = await request('/state');
          if (mounted.current) {
            setState(data.state);
            setFetchError('');
          }
        } catch (error) {
          if (mounted.current) setFetchError(error.message || String(error));
        } finally {
          inFlight.current = false;
          if (mounted.current) setLoading(false);
        }
      }, [request]);

      useEffect(() => {
        mounted.current = true;
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 1800);
        return () => {
          mounted.current = false;
          clearInterval(timer);
        };
      }, [refresh]);

      useEffect(() => {
        if (!state || formReady.current) return;
        formReady.current = true;
        setRemote(state.remoteUrl || '');
        setMachine(state.machineName || state.defaults?.machineName || '');
        setGitPath(state.gitPath || '');
      }, [state]);

      useEffect(() => {
        if (state) setIntervalMinutes(String(state.syncIntervalMinutes ?? 30));
      }, [state?.syncIntervalMinutes]);

      const refreshNow = useCallback(async () => {
        inFlight.current = false;
        await refresh();
      }, [refresh]);

      async function handleSave(event) {
        if (event?.preventDefault) event.preventDefault();
        if (pending) return;
        setPending('config');
        setActionError('');
        try {
          const configured = await request('/config', {
            method: 'POST',
            body: { remoteUrl: remote.trim(), machineName: machine.trim(), gitPath: gitPath.trim() },
          });
          setState(configured.state);
          setEditing(false);
          if (configured.state.configured && configured.state.gitAvailable) {
            setPending('sync');
            try {
              const synced = await request('/sync', { method: 'POST', body: {} });
              setState(synced.state);
            } catch (error) {
              if (error.data?.state) setState(error.data.state);
              setActionError(error.message || tr('errorUnknown'));
            }
          }
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      async function handleSync() {
        if (pending || state?.busy) return;
        setPending('sync');
        setActionError('');
        try {
          const result = await request('/sync', { method: 'POST', body: {} });
          setState(result.state);
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      async function handleTogglePause() {
        if (pending || !state) return;
        setPending('pause');
        setActionError('');
        try {
          const result = await request('/pause', { method: 'POST', body: { paused: !state.paused } });
          setState(result.state);
        } catch (error) {
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
        }
      }

      async function handleSaveInterval() {
        if (pending) return;
        const minutes = Number(intervalMinutes);
        if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
          setActionError(tr('syncIntervalInvalid'));
          return;
        }
        setPending('interval');
        setActionError('');
        setIntervalNotice('');
        try {
          const result = await request('/sync-interval', { method: 'POST', body: { minutes } });
          setState(result.state);
          setIntervalMinutes(String(result.state.syncIntervalMinutes ?? minutes));
          setIntervalNotice(tr('syncIntervalSaved'));
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      async function handleAckConflicts() {
        if (pending) return;
        setPending('ack');
        setActionError('');
        try {
          const result = await request('/ack-conflicts', { method: 'POST', body: {} });
          setState(result.state);
        } catch (error) {
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
        }
      }

      async function handleCheckUpdate() {
        if (pending) return;
        setPending('check-update');
        setActionError('');
        try {
          const result = await request('/check-update', { method: 'POST', body: {} });
          setState(result.state);
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      async function handlePluginUpdate() {
        if (pending) return;
        setPending('plugin-update');
        setActionError('');
        try {
          const result = await request('/plugin-update', { method: 'POST', body: {} });
          if (result.state) setState(result.state);
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      function startEditing() {
        if (!state || state.busy) return;
        setRemote(state.remoteUrl || '');
        setMachine(state.machineName || state.defaults?.machineName || '');
        setGitPath(state.gitPath || '');
        setActionError('');
        setEditing(true);
      }

      const status = useMemo(() => {
        if (!state) return { tone: 'idle', label: tr('loading'), spin: false };
        const last = state.lastSync;
        if (state.busy || pending === 'sync') return { tone: 'brand', label: tr('syncing'), spin: true };
        if (last && last.ok === false && last.code === 'sessions-running') return { tone: 'warn', label: tr('statusWaiting'), spin: false };
        if (last && last.ok === false) return { tone: 'error', label: tr('statusFailed'), spin: false };
        if (state.conflicts && state.conflicts.length > 0) return { tone: 'warn', label: tr('statusConflict'), spin: false };
        if (last && last.ok === true && last.partial) return { tone: 'warn', label: tr('statusPartial'), spin: false };
        if (state.paused) return { tone: 'idle', label: tr('statusPaused'), spin: false };
        if (last && last.ok === true) return { tone: 'success', label: tr('statusSynced'), spin: false };
        return { tone: 'idle', label: tr('statusConnectedWaiting'), spin: false };
      }, [state, pending, tr]);

      if (!state) {
        return h('div', { className: 'pc-sync-root' },
          h('style', null, CSS),
          h('div', { className: 'pc-sync-card' },
            h('div', { style: row },
              h('span', { className: 'pc-sync-spin', 'aria-hidden': true }),
              h('span', null, loading ? tr('loading') : (fetchError ? tr('fetchErrorPrefix') + fetchError : tr('loading'))),
            ),
            fetchError ? h('button', { type: 'button', className: 'pc-sync-link-button', style: { justifySelf: 'start' }, onClick: () => { void refreshNow(); } }, tr('syncNow')) : null,
          ),
        );
      }

      const busy = Boolean(state.busy) || pending === 'sync';
      const showForm = !state.configured || editing;
      const last = state.lastSync;
      const stats = last?.stats || {};
      const statKeys = [
        'sessionsImported', 'sessionsUpdated', 'sessionsBranched', 'sessionsExported',
        'attachmentsImported', 'attachmentsUploaded', 'workspacesCreated', 'workspaceCommits',
        'conflictCopies', 'sessionsSkipped', 'sessionsWaiting',
      ];
      const visibleStats = statKeys.filter((key) => Number(stats[key] || 0) > 0);

      let dateText = '';
      if (last?.finishedAt) {
        try {
          dateText = new Date(last.finishedAt).toLocaleString();
        } catch {
          dateText = String(last.finishedAt);
        }
      }

      const toneColor = {
        brand: 'var(--dsw-alias-brand-primary)',
        success: 'var(--dsw-alias-state-success-primary)',
        warn: 'var(--dsw-alias-state-warn-primary)',
        error: 'var(--dsw-alias-state-error-primary)',
        idle: 'var(--dsw-alias-state-idle-primary)',
      }[status.tone];

      const dashboard = h(React.Fragment, null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' } },
          h('div', { style: { display: 'grid', gap: '5px', minWidth: 0 } },
            h('div', { style: row },
              status.spin
                ? h('span', { className: 'pc-sync-spin', 'aria-hidden': true })
                : h('span', { 'aria-hidden': true, style: { width: '9px', height: '9px', borderRadius: '50%', background: toneColor, flex: '0 0 auto' } }),
              h('strong', { style: { fontSize: '15px', lineHeight: 1.4 } }, status.label),
            ),
            busy && state.progress ? h('span', { style: muted }, state.progress) : null,
          ),
          h('div', { style: { ...row, justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'pc-sync-btn pc-sync-btn-primary', onClick: handleSync, disabled: busy || pending !== '' }, pending === 'sync' ? tr('syncing') : tr('syncNow')),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': !state.paused, 'aria-label': tr('autoSync'), title: tr('autoSync'),
              className: 'pc-sync-switch', onClick: handleTogglePause, disabled: busy || pending !== '',
            },
              h('span', null, tr('autoSync')),
              h('span', { 'aria-hidden': true, style: { width: '32px', height: '18px', borderRadius: '999px', background: state.paused ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-brand-primary)', position: 'relative', flex: '0 0 auto', transition: 'background .15s ease' } },
                h('span', { style: { position: 'absolute', top: '2px', left: state.paused ? '2px' : '16px', width: '14px', height: '14px', borderRadius: '50%', background: 'var(--dsw-alias-bg-base)', transition: 'left .15s ease' } }),
              ),
            ),
            h('button', { type: 'button', className: 'pc-sync-btn', onClick: startEditing, disabled: busy || pending !== '' }, tr('editSettingsButton')),
          ),
        ),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(230px,1fr))', gap: '10px 18px' } },
          h('div', { style: { display: 'grid', gap: '3px', minWidth: 0 } },
            h('span', { style: muted }, tr('remote')),
            h('code', { style: breakWord }, state.remoteUrl),
          ),
          h('div', { style: { display: 'grid', gap: '3px', minWidth: 0 } },
            h('span', { style: muted }, tr('thisPc')),
            h('span', { style: breakWord }, state.machineName),
          ),
        ),

        h('section', { style: { display: 'grid', gap: '6px', minWidth: 0 } },
          h('label', { htmlFor: 'pc-sync-interval', style: { fontSize: '13px', fontWeight: 500 } }, tr('syncIntervalLabel')),
          h('div', { style: row },
            h('input', {
              id: 'pc-sync-interval', className: 'pc-sync-input', type: 'number', min: 0, max: 1440, step: 1, inputMode: 'numeric',
              value: intervalMinutes, disabled: pending !== '',
              onChange: (event) => { setIntervalMinutes(event.target.value); setIntervalNotice(''); },
              style: { width: '130px' },
            }),
            h('span', { style: muted }, '0–1440'),
            h('button', {
              type: 'button', className: 'pc-sync-btn',
              onClick: handleSaveInterval, disabled: pending !== '' || !intervalMinutes.trim(),
            }, pending === 'interval' ? tr('syncIntervalSaving') : tr('syncIntervalSave')),
          ),
          h('p', { style: muted }, tr('syncIntervalHelp')),
          intervalNotice ? h('div', { role: 'status', style: callout('success') }, intervalNotice) : null,
        ),

        fetchError ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('fetchErrorPrefix') + fetchError) : null,
        actionError ? h('div', { role: 'alert', style: callout('error') }, actionError) : null,

        h('section', { style: { display: 'grid', gap: '8px', minWidth: 0 } },
          h('div', { style: row },
            h('h3', null, tr('updateTitle')),
            h('span', { style: pill }, tr('updateCurrent') + ' ' + (state.update?.currentVersion || state.pluginVersion || '—')),
            state.update?.latestVersion
              ? h('span', { style: pill }, tr('updateLatest') + ' ' + state.update.latestVersion)
              : null,
          ),
          h('p', { style: muted }, tr('updateDescription')),
          state.update?.available
            ? h('div', { role: 'status', style: callout('warn') },
                h('strong', { style: { fontSize: '12px' } }, tr('updateCurrent') + ' ' + (state.update.currentVersion || '—') + ' → ' + tr('updateLatest') + ' ' + state.update.latestVersion),
                h('span', { style: breakWord }, tr('updateDescription')),
              )
            : null,
          state.update?.restartPending
            ? h('div', { role: 'status', style: callout('warn') }, tr('updateRestartPending'))
            : null,
          state.pausedByUpdateCheck
            ? h('div', { role: 'status', style: callout('warn') }, tr('startupCheckPaused'))
            : null,
          state.update?.error
            ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('updateCheckFailed') + state.update.error)
            : null,
          state.update && !state.update.available && !state.update.restartPending && !state.update.error && state.update.checkedAt
            ? h('p', { style: muted }, tr('updateNone'))
            : null,
          h('div', { style: row },
            h('button', {
              type: 'button', className: 'pc-sync-btn',
              onClick: handleCheckUpdate, disabled: pending !== '' || busy,
            }, pending === 'check-update' ? tr('updateChecking') : tr('updateCheck')),
            state.update?.available
              ? h('button', {
                  type: 'button', className: 'pc-sync-btn pc-sync-btn-primary',
                  onClick: handlePluginUpdate, disabled: pending !== '' || busy,
                }, pending === 'plugin-update' ? tr('updateApplying') : tr('updateAction'))
              : null,
          ),
        ),

        h('section', { style: { display: 'grid', gap: '10px', minWidth: 0 } },
          h('h3', null, tr('recentResult')),
          !last
            ? h('p', { style: muted }, tr('noSyncYet'))
            : h(React.Fragment, null,
                last.finishedAt ? h('div', { style: { ...row, ...muted } }, h('span', null, tr('lastSyncAt')), h('span', null, '·'), h('span', null, dateText)) : null,
                last.error ? h('div', { role: 'alert', style: callout('error') }, h('strong', { style: { fontSize: '12px' } }, tr('lastError')), h('span', { style: breakWord }, last.error)) : null,
                visibleStats.length > 0
                  ? h('div', { style: row },
                      ...visibleStats.map((key) => h('span', { key, style: pill }, tr('stat_' + key) + ' ' + String(stats[key]))),
                    )
                  : (last.ok === true ? h('p', { style: muted }, tr('noStats')) : null),
                last.warnings && last.warnings.length > 0
                  ? h('div', { style: { display: 'grid', gap: '5px', minWidth: 0 } },
                      h('span', { style: muted }, tr('warnings') + ' (' + last.warnings.length + ')'),
                      h('div', { style: { display: 'grid', gap: '5px', maxHeight: '170px', overflowY: 'auto', paddingRight: '4px', minWidth: 0 } },
                        ...last.warnings.map((line, index) => h('div', { key: index, style: { ...callout('warn'), padding: '7px 10px', fontSize: '12px', ...breakWord } }, line)),
                      ),
                    )
                  : null,
              ),
        ),

        state.conflicts && state.conflicts.length > 0
          ? h('section', { style: { display: 'grid', gap: '10px', minWidth: 0 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('h3', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, tr('conflictsTitle') + ' (' + state.conflicts.length + ')'),
                h('button', { type: 'button', className: 'pc-sync-btn', onClick: handleAckConflicts, disabled: pending !== '' }, tr('ackConflicts')),
              ),
              h('p', { style: muted }, tr('conflictsHelp')),
              h('div', { style: { display: 'grid', gap: '8px' } },
                ...state.conflicts.map((conflict, index) => h('div', { key: index, style: callout('warn') },
                  h('span', null, tr('conflict_' + conflict.kind) === 'conflict_' + conflict.kind
                    ? (conflict.message || '')
                    : tr('conflict_' + conflict.kind)),
                  h('div', { style: { display: 'grid', gap: '3px' } },
                    h('span', { style: muted }, tr('conflictOriginal')),
                    h('code', { style: breakWord }, conflict.path),
                    conflict.copyPath
                      ? h(React.Fragment, null,
                          h('span', { style: { ...muted, marginTop: '4px' } }, tr('conflictCopy')),
                          h('code', { style: breakWord }, conflict.copyPath),
                        )
                      : null,
                  ),
                )),
              ),
            )
          : null,

        h('section', { style: { display: 'grid', gap: '8px', minWidth: 0 } },
          h('div', { style: row },
            h('h3', null, tr('workspacesTitle')),
            h('span', { style: pill }, String(state.workspaces?.length || 0)),
          ),
          state.workspaces && state.workspaces.length > 0
            ? h('div', { style: { display: 'grid', gap: '9px' } },
                ...state.workspaces.map((workspace) => h('div', { key: workspace.key, style: { display: 'grid', gap: '2px', minWidth: 0 } },
                  h('div', { style: row },
                    h('span', { style: { fontWeight: 500 } }, workspace.title || pathLeaf(workspace.path) || workspace.key),
                    workspace.created ? h('span', { style: pill }, tr('workspaceCreatedBadge')) : null,
                  ),
                  h('code', { style: { ...muted, ...breakWord } }, workspace.path),
                )),
              )
            : h('p', { style: muted }, tr('noWorkspaces')),
        ),
        h('p', { style: muted }, tr('footerNote')),
      );

      const form = h('form', { onSubmit: handleSave, style: { display: 'grid', gap: '14px', minWidth: 0 }, noValidate: true, 'aria-busy': pending !== '' },
        h('div', { style: { display: 'grid', gap: '5px' } },
          h('h3', null, state.configured ? tr('editSettings') : tr('connectTitle')),
          h('p', { style: { ...muted, lineHeight: 1.65 } }, tr('connectDescription')),
        ),
        h('label', { htmlFor: 'pc-sync-remote', style: { display: 'grid', gap: '5px' } },
          h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, tr('remoteLabel')),
          h('input', {
            id: 'pc-sync-remote', className: 'pc-sync-input', type: 'text', inputMode: 'url', autoComplete: 'off', spellCheck: false,
            placeholder: tr('remotePlaceholder'), value: remote, onChange: (event) => setRemote(event.target.value), disabled: pending !== '',
          }),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '12px' } },
          h('label', { htmlFor: 'pc-sync-machine', style: { display: 'grid', gap: '5px', minWidth: 0 } },
            h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, tr('machineLabel')),
            h('input', {
              id: 'pc-sync-machine', className: 'pc-sync-input', type: 'text', autoComplete: 'off', maxLength: 80,
              placeholder: tr('machinePlaceholder'), value: machine, onChange: (event) => setMachine(event.target.value), disabled: pending !== '',
            }),
          ),
          h('label', { htmlFor: 'pc-sync-git', style: { display: 'grid', gap: '5px', minWidth: 0 } },
            h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, tr('gitLabel')),
            h('input', {
              id: 'pc-sync-git', className: 'pc-sync-input', type: 'text', autoComplete: 'off', spellCheck: false,
              placeholder: tr('gitPlaceholder'), value: gitPath, onChange: (event) => setGitPath(event.target.value), disabled: pending !== '',
            }),
          ),
        ),
        !state.gitAvailable ? h('div', { role: 'alert', style: callout('warn') }, tr('gitMissing')) : null,
        h('div', { style: { ...callout('idle'), color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' } }, tr('credentialsNote')),
        actionError ? h('div', { role: 'alert', style: callout('error') }, actionError) : null,
        h('div', { style: row },
          h('button', { type: 'submit', className: 'pc-sync-btn pc-sync-btn-primary', disabled: pending !== '' || !remote.trim() || !machine.trim() }, pending === 'config' || pending === 'sync' ? tr('saving') : tr('saveAndSync')),
          editing ? h('button', { type: 'button', className: 'pc-sync-btn', onClick: () => { setEditing(false); setActionError(''); }, disabled: pending !== '' }, tr('cancel')) : null,
        ),
      );

      return h('div', { className: 'pc-sync-root' },
        h('style', null, CSS),
        h('div', { className: 'pc-sync-card' }, showForm ? form : dashboard),
      );
    }

    function formatBytes(value) {
      let size = Number(value) || 0;
      const units = ['B', 'KiB', 'MiB', 'GiB'];
      let unit = 0;
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit += 1;
      }
      return (unit === 0 ? Math.round(size) : size.toFixed(1)) + ' ' + units[unit];
    }

    function LocalDataPanel({ t }) {
      const tr = useCallback((key) => {
        const value = typeof t === 'function' ? t(key) : undefined;
        return typeof value === 'string' && value !== key ? value : (STRINGS.zh[key] ?? key);
      }, [t]);
      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [fetchError, setFetchError] = useState('');
      const [actionError, setActionError] = useState('');
      const [notice, setNotice] = useState('');
      const [pending, setPending] = useState('');
      const inFlight = useRef(false);
      const mounted = useRef(true);

      const request = useCallback(async (endpoint, options = {}) => {
        const response = await fetch(API + endpoint, {
          method: options.method || 'GET',
          credentials: 'same-origin',
          headers: options.body ? { 'content-type': 'application/json' } : undefined,
          body: options.body ? JSON.stringify(options.body) : undefined,
        });
        let data = null;
        try {
          data = await response.json();
        } catch {
          throw new Error('HTTP ' + response.status);
        }
        if (!response.ok || data?.ok === false) {
          const error = new Error(data?.error || ('HTTP ' + response.status));
          error.data = data;
          throw error;
        }
        return data;
      }, []);

      const refresh = useCallback(async () => {
        if (inFlight.current) return;
        inFlight.current = true;
        try {
          const data = await request('/state');
          if (mounted.current) {
            setState(data.state);
            setFetchError('');
          }
        } catch (error) {
          if (mounted.current) setFetchError(error.message || String(error));
        } finally {
          inFlight.current = false;
          if (mounted.current) setLoading(false);
        }
      }, [request]);

      useEffect(() => {
        mounted.current = true;
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 2200);
        return () => {
          mounted.current = false;
          clearInterval(timer);
        };
      }, [refresh]);

      const refreshNow = useCallback(async () => {
        inFlight.current = false;
        await refresh();
      }, [refresh]);

      async function runAction(endpoint, body, confirmKey) {
        if (pending) return;
        if (confirmKey && !window.confirm(tr(confirmKey))) return;
        setPending(endpoint);
        setActionError('');
        setNotice('');
        try {
          const result = await request(endpoint, { method: 'POST', body });
          if (result.state) setState(result.state);
          if (endpoint === '/backup-restore') setNotice(tr('backupRestored'));
        } catch (error) {
          if (error.data?.state) setState(error.data.state);
          setActionError(error.message || tr('errorUnknown'));
        } finally {
          setPending('');
          void refreshNow();
        }
      }

      if (!state) {
        return h('div', { className: 'pc-sync-root' },
          h('style', null, CSS),
          h('div', { className: 'pc-sync-card' },
            h('div', { style: row },
              fetchError
                ? h('span', null, tr('fetchErrorPrefix') + fetchError)
                : h('span', null, loading ? tr('loading') : tr('noSessions')),
            ),
          ),
        );
      }

      const formatDate = (value) => {
        try { return new Date(value).toLocaleString(); } catch { return String(value); }
      };
      const disabled = pending !== '';
      const sessions = state.sessions || [];
      const trash = state.trash || [];
      const backups = state.backups || [];

      return h('div', { className: 'pc-sync-root' },
        h('style', null, CSS),
        h('div', { className: 'pc-sync-card', 'aria-busy': disabled },
          h('div', { style: { display: 'grid', gap: '5px' } },
            h('div', { style: row },
              h('h3', null, tr('sessionsTitle')),
              h('span', { style: pill }, String(sessions.length)),
            ),
            h('p', { style: muted }, tr('sessionsHelp')),
            h('p', { style: muted }, tr('sessionsHelpMore')),
          ),
          fetchError ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('fetchErrorPrefix') + fetchError) : null,
          actionError ? h('div', { role: 'alert', style: callout('error') }, actionError) : null,
          notice ? h('div', { role: 'status', style: callout('success') }, notice) : null,
          state.sessionsError
            ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('sessionsErrorPrefix') + state.sessionsError)
            : null,
          sessions.length > 0
            ? h('div', { style: { display: 'grid', gap: '8px' } },
                ...sessions.map((session) => h('div', {
                  key: session.id,
                  style: { display: 'grid', gap: '7px', padding: '10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', minWidth: 0 },
                },
                  h('div', { style: { display: 'grid', gap: '2px', minWidth: 0 } },
                    h('div', { style: row },
                      h('span', { style: { fontWeight: 500, ...breakWord } }, session.title || tr('sessionUntitled')),
                      session.ignored ? h('span', { style: pill }, tr('sessionIgnoredBadge')) : null,
                    ),
                    h('code', { style: { ...muted, ...breakWord } }, session.id),
                  ),
                  h('div', { style: row },
                    h('button', {
                      type: 'button', className: 'pc-sync-btn', disabled,
                      onClick: () => { void runAction('/trash-session', { sessionId: session.id }, 'confirmDelete'); },
                    }, tr('deleteSession')),
                    session.ignored
                      ? h('button', {
                          type: 'button', className: 'pc-sync-btn', disabled,
                          onClick: () => { void runAction('/ignore-session', { sessionId: session.id, ignored: false }); },
                        }, tr('unignoreAction'))
                      : h('button', {
                          type: 'button', className: 'pc-sync-btn', disabled,
                          onClick: () => { void runAction('/ignore-session', { sessionId: session.id, ignored: true }, 'confirmIgnore'); },
                        }, tr('ignoreAction')),
                  ),
                )),
              )
            : h('p', { style: muted }, tr('noSessions')),

          h('div', { style: { display: 'grid', gap: '5px', borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '14px' } },
            h('div', { style: row },
              h('h3', null, tr('trashTitle')),
              h('span', { style: pill }, String(trash.length)),
            ),
            h('p', { style: muted }, tr('trashHelp')),
          ),
          state.trashError
            ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('trashErrorPrefix') + state.trashError)
            : null,
          trash.length > 0
            ? h('div', { style: { display: 'grid', gap: '8px' } },
                ...trash.map((session) => h('div', {
                  key: session.sessionId,
                  style: { display: 'grid', gap: '7px', padding: '10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', minWidth: 0 },
                },
                  h('div', { style: { display: 'grid', gap: '2px', minWidth: 0 } },
                    h('span', { style: { fontWeight: 500, ...breakWord } }, session.title || tr('sessionUntitled')),
                    h('code', { style: { ...muted, ...breakWord } }, session.sessionId),
                    h('span', { style: muted }, tr('deletedAt') + ' ' + formatDate(session.deletedAt)),
                  ),
                  h('div', { style: row },
                    h('button', {
                      type: 'button', className: 'pc-sync-btn', disabled,
                      onClick: () => { void runAction('/restore-trash', { sessionId: session.sessionId }); },
                    }, tr('restoreSession')),
                    h('button', {
                      type: 'button', className: 'pc-sync-btn', disabled,
                      onClick: () => { void runAction('/purge-trash', { sessionId: session.sessionId }, 'confirmPurge'); },
                    }, tr('purgeSession')),
                  ),
                )),
              )
            : h('p', { style: muted }, tr('noTrash')),

          h('div', { style: { display: 'grid', gap: '7px', borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '14px' } },
            h('h3', null, tr('backupsTitle')),
            h('p', { style: muted }, tr('backupsHelp')),
            h('div', { style: row },
              h('button', {
                type: 'button', className: 'pc-sync-btn', disabled,
                onClick: () => { void runAction('/backup-create', {}); },
              }, pending === '/backup-create' ? tr('creatingBackup') : tr('createBackup')),
            ),
            state.backupsError
              ? h('div', { role: 'status', style: { ...muted, color: 'var(--dsw-alias-state-warn-primary)' } }, tr('backupsErrorPrefix') + state.backupsError)
              : null,
            backups.length > 0
              ? h('div', { style: { display: 'grid', gap: '8px' } },
                  ...backups.map((backup) => h('div', {
                    key: backup.id,
                    style: { display: 'grid', gap: '6px', padding: '10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', minWidth: 0 },
                  },
                    h('code', { style: breakWord }, backup.id),
                    h('span', { style: muted },
                      tr('backupCreatedAt') + ': ' + formatDate(backup.createdAt) + ' · ' + tr('backupSessions') + ': ' + String(backup.sessionCount || 0) + ' · ' + tr('backupSize') + ': ' + formatBytes(backup.totalBytes || 0),
                    ),
                    h('div', { style: row },
                      h('button', {
                        type: 'button', className: 'pc-sync-btn', disabled,
                        onClick: () => { void runAction('/backup-restore', { backupId: backup.id }, 'confirmRestore'); },
                      }, pending === '/backup-restore' ? tr('restoringBackup') : tr('restoreBackup')),
                    ),
                  )),
                )
              : h('p', { style: muted }, tr('noBackups')),
          ),
        ),
      );
    }

    function pathLeaf(value) {
      const parts = String(value || '').split(/[\\\\/]+/).filter(Boolean);
      return parts[parts.length - 1] || '';
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NAMESPACE, STRINGS), 'pc-sync: locale');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@local/dsh-pc-sync',
          locale: NAMESPACE,
        }, (props) => h('div', { style: { display: 'grid', gap: '14px', width: '100%' } },
          h(SyncPanel, { t: props.t }),
          h(LocalDataPanel, { t: props.t }),
        )));
      },
    };
  },
});
