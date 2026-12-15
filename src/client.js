/**
 * Browser half of `dsh-turn-rollback`.
 * Registers an icon-action Rewind button + native DSH Menu popover in
 * `conversation.chat.assistant-actions`, matching DSH's 28x28 assistant action
 * bar (copy / branch / feedback) with unified "restore to after turn N" semantics:
 *   1. Restore conversation & code (restore workspace to after turn N + fork session)
 *   2. Restore conversation only (keep current code)
 *   3. Restore code only (keep conversation)
 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-rollback',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    let Tooltip = null;
    let Menu = null;
    try {
      // DSH 0.3.0 turns the three client packages into `immediately` dynamic
      // plugins whose recommended specifier is `<package>/client`; the package
      // root still answers the same exports for already-built plugins.
      let primitives = null;
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
      } catch {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      }
      if (primitives && typeof primitives.Tooltip === 'function') {
        Tooltip = primitives.Tooltip;
      }
      if (primitives && typeof primitives.Menu === 'function') {
        Menu = primitives.Menu;
      }
    } catch {}
    if (typeof console !== 'undefined' && (!Menu || !Tooltip)) {
      // Without the primitives a menu cannot open, so the Rewind control degrades
      // to the direct code restore only; say so once instead of rendering a
      // control whose click does nothing.
      console.warn(
        '[dsh-turn-rollback] ui-primitives unavailable; Rewind falls back to direct code restore',
      );
    }

    const LIST_PATH = '/api/dsh-turn-rollback/checkpoints';
    const RESTORE_PATH = '/api/dsh-turn-rollback/restore';
    const STYLE_TAG_ID = 'dsh-turn-rollback/AssistantAction.css';
    const LOCALE_NS = 'dsh-turn-rollback';
    const AUTO_ARCHIVE_STORAGE_KEY = 'dsh-turn-rollback:autoArchiveSourceOnRewind';

    const DICTIONARIES = {
      zh: {
        'action.rewind': '恢复到第 {turn} 轮后',
        'action.rewinding': '正在恢复到第 {turn} 轮后…',
        'menu.header': '恢复到第 {turn} 轮后',
        'menu.rewindBoth': '恢复会话并还原代码',
        'menu.rewindConversation': '仅恢复会话（保留当前代码）',
        'menu.restoreCode': '仅还原代码（保留当前会话）',
        'menu.autoArchiveSource': '回溯后自动归档原会话',
        'menu.confirmLabel': '再次点击确认：{action}',
        'menu.codeAlreadyAtTurn': '代码已处于第 {turn} 轮结束时的状态',
        'menu.codeOtherWorkspace': '该轮在另一个工作区采集，仅支持会话回溯',
        'status.restored': '已还原代码',
        'error.failed': '恢复失败',
        'error.forkUnavailable': '当前环境不支持会话恢复',
      },
      en: {
        'action.rewind': 'Restore to after turn #{turn}',
        'action.rewinding': 'Restoring to after turn #{turn}…',
        'menu.header': 'Restore to after turn #{turn}',
        'menu.rewindBoth': 'Restore conversation & code',
        'menu.rewindConversation': 'Restore conversation only (keep current code)',
        'menu.restoreCode': 'Restore code only (keep conversation)',
        'menu.autoArchiveSource': 'Auto-archive source session',
        'menu.confirmLabel': 'Click again to confirm: {action}',
        'menu.codeAlreadyAtTurn': 'Code is already at the end of turn #{turn}',
        'menu.codeOtherWorkspace': 'Captured in another workspace; conversation restore only',
        'status.restored': 'Code restored',
        'error.failed': 'Restore failed',
        'error.forkUnavailable': 'Conversation restore is unavailable',
      },
    };

    const CSS_TEXT = [
      '.dsh-turn-rollback-action{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;background:0 0;border:none;justify-content:center;align-items:center;padding:6px;display:inline-flex;transition:background-color .12s,color .12s}',
      '.dsh-turn-rollback-action svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}',
      '@media (hover:hover){.dsh-turn-rollback-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,inherit)}}',
      '.dsh-turn-rollback-action[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-turn-rollback-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}',
      '.dsh-turn-rollback-action:disabled{cursor:default;opacity:.45}',
      '.dsh-turn-rollback-status{color:var(--dsw-alias-label-tertiary,inherit);padding-left:4px;font-size:12px;line-height:20px;display:inline-flex;align-items:center}',
      '.dsh-turn-rollback-error{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-danger,#d9534f));padding-left:4px;font-size:12px;line-height:20px;display:inline-flex;align-items:center}',
      '.dsh-turn-rollback-menu-icon{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;flex:none}',
      '.dsh-turn-rollback-menu-icon svg{width:15px;height:15px;display:block}',
    ].join('');

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      let style = document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`);
      if (!style) {
        style = document.createElement('style');
        style.dataset.plugin = 'dsh-turn-rollback';
        style.dataset.pluginCss = STYLE_TAG_ID;
        document.head.appendChild(style);
      }
      style.textContent = CSS_TEXT;
    }

    function RollbackIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M3.25 6.25H10a3.25 3.25 0 1 1 0 6.5H6.25' }),
        h('path', { d: 'M5.75 3.75 3.25 6.25l2.5 2.5' }),
      );
    }

    function RewindTriggerIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: '15',
          height: '15',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M13.45 8.15A5.25 5.25 0 0 0 4.4 4.05', strokeWidth: '1.45' }),
        h('path', { d: 'M2.35 6.1 3.1 2.75 5.7 5.15Z', fill: 'currentColor', strokeWidth: '0.9' }),
        h('path', { d: 'M3.9 11.75h3.15l2.75 1.1', strokeWidth: '1.25' }),
        h('circle', { cx: '10.95', cy: '13.15', r: '1.15', strokeWidth: '1.25' }),
      );
    }

    function ChatRewindIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M2.75 4.25A1.5 1.5 0 0 1 4.25 2.75h7.5a1.5 1.5 0 0 1 1.5 1.5v5.25a1.5 1.5 0 0 1-1.5 1.5H6.5l-3 2.25V11h-.25a.5.5 0 0 1-.5-.5V4.25Z' }),
      );
    }

    function CodeRestoreIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M5.5 5 2.5 8l3 3' }),
        h('path', { d: 'M10.5 5 13.5 8l-3 3' }),
      );
    }

    function CheckboxIcon({ checked }) {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('rect', { x: '2.5', y: '2.5', width: '11', height: '11', rx: '2.2' }),
        checked ? h('path', { d: 'M5.2 8.2 7.1 10.1 10.9 6.1' }) : null,
      );
    }

    /** @type {Set<(value: boolean | null) => void>} */
    const autoArchivePrefListeners = new Set();

    function readAutoArchivePref() {
      try {
        const raw = window.localStorage?.getItem(AUTO_ARCHIVE_STORAGE_KEY);
        if (raw === 'true') return true;
        if (raw === 'false') return false;
      } catch {}
      return null;
    }

    function writeAutoArchivePref(value) {
      try {
        window.localStorage?.setItem(AUTO_ARCHIVE_STORAGE_KEY, value ? 'true' : 'false');
      } catch {}
      for (const listener of autoArchivePrefListeners) {
        try {
          listener(value);
        } catch {}
      }
    }

    function subscribeAutoArchivePref(listener) {
      autoArchivePrefListeners.add(listener);
      return () => {
        autoArchivePrefListeners.delete(listener);
      };
    }

    // Shared per-session checkpoints store so all mounted assistant-action buttons
    // stay synchronized when new turns complete or when any turn restores code.
    /** @type {Map<string, { checkpoints: any[], config: { autoArchiveSourceOnRewind: boolean }, loaded: boolean, listeners: Set<(snapshot: { checkpoints: any[], config: { autoArchiveSourceOnRewind: boolean } }) => void>, inFlight: Promise<any[]> | null, timers: Map<number, any> }>} */
    const sessionCheckpointStores = new Map();
    // The host half reports why it is disabled (a DSH contract change, a missing
    // record API). Warn once per page instead of rendering nothing at all.
    let hostDiagnosticReported = false;

    function getSessionStore(sessionId) {
      let store = sessionCheckpointStores.get(sessionId);
      if (!store) {
        store = {
          checkpoints: [],
          config: { autoArchiveSourceOnRewind: false },
          loaded: false,
          listeners: new Set(),
          inFlight: null,
          timers: new Map(),
        };
        sessionCheckpointStores.set(sessionId, store);
      }
      return store;
    }

    let transportFailureReported = false;

    function refreshSessionCheckpoints(sessionId, { force = false } = {}) {
      if (!sessionId) return Promise.resolve([]);
      const store = getSessionStore(sessionId);
      if (store.inFlight && !force) return store.inFlight;
      const request = window
        .fetch(`${LIST_PATH}?sessionId=${encodeURIComponent(sessionId)}`, {
          credentials: 'same-origin',
        })
        .then((res) => {
          if (!res.ok) {
            if (!transportFailureReported) {
              transportFailureReported = true;
              console.warn(
                `[dsh-turn-rollback] checkpoint request failed with HTTP ${res.status}; the host half may not be loaded`,
              );
            }
            return null;
          }
          return res.json();
        })
        .then((payload) => {
          if (payload?.diagnostics?.available === false && !hostDiagnosticReported) {
            hostDiagnosticReported = true;
            console.warn(
              '[dsh-turn-rollback] disabled on this DSH build:',
              payload.diagnostics.reason || 'unknown reason',
            );
          }
          if (payload && Array.isArray(payload.checkpoints)) {
            store.checkpoints = payload.checkpoints;
            store.config = {
              autoArchiveSourceOnRewind: Boolean(payload.config?.autoArchiveSourceOnRewind),
            };
            store.loaded = true;
            const snapshot = { checkpoints: store.checkpoints, config: store.config };
            for (const listener of store.listeners) {
              try {
                listener(snapshot);
              } catch {}
            }
          }
          return store.checkpoints;
        })
        .catch(() => store.checkpoints)
        .finally(() => {
          if (store.inFlight === request) {
            store.inFlight = null;
          }
        });
      store.inFlight = request;
      return request;
    }

    function scheduleSessionRefresh(sessionId, delays = [0, 350, 1000]) {
      if (!sessionId) return;
      const store = getSessionStore(sessionId);
      for (const delay of delays) {
        if (store.timers.has(delay)) continue;
        const timer = setTimeout(() => {
          store.timers.delete(delay);
          if (store.listeners.size === 0) return;
          void refreshSessionCheckpoints(sessionId);
        }, delay);
        store.timers.set(delay, timer);
      }
    }

    function subscribeSessionCheckpoints(sessionId, listener) {
      if (!sessionId) return () => {};
      const store = getSessionStore(sessionId);
      store.listeners.add(listener);
      if (store.loaded || store.checkpoints.length > 0) {
        listener({ checkpoints: store.checkpoints, config: store.config });
      }
      return () => {
        store.listeners.delete(listener);
        if (store.listeners.size === 0) {
          for (const timer of store.timers.values()) clearTimeout(timer);
          store.timers.clear();
          sessionCheckpointStores.delete(sessionId);
        }
      };
    }

    function RollbackAssistantAction(props) {
      const sessionId = props.sessionId;
      const messageId = props.messageId;
      const forkAndOpen = props.forkAndOpen;
      const canForkApi = Boolean(props.canForkApi);
      const translate = props.t;
      const [checkpoint, setCheckpoint] = React.useState(null);
      const [pluginConfig, setPluginConfig] = React.useState({ autoArchiveSourceOnRewind: false });
      const [autoArchivePref, setAutoArchivePref] = React.useState(() => readAutoArchivePref());
      const [open, setOpen] = React.useState(false);
      const [confirmAction, setConfirmAction] = React.useState(null);
      const [state, setState] = React.useState({ loading: false, statusKey: '', error: '' });

      React.useEffect(() => {
        ensureStyles();
        return subscribeAutoArchivePref((value) => {
          setAutoArchivePref(value);
        });
      }, []);

      React.useEffect(() => {
        if (!open) setConfirmAction(null);
      }, [open]);

      React.useEffect(() => {
        if (!state.statusKey) return undefined;
        const timer = setTimeout(() => {
          setState((prev) => (prev.statusKey ? { ...prev, statusKey: '' } : prev));
        }, 3000);
        return () => clearTimeout(timer);
      }, [state.statusKey]);

      React.useEffect(() => {
        if (!state.error) return undefined;
        const timer = setTimeout(() => {
          setState((prev) => (prev.error ? { ...prev, error: '' } : prev));
        }, 6000);
        return () => clearTimeout(timer);
      }, [state.error]);

      React.useEffect(() => {
        if (!sessionId || !messageId) {
          setCheckpoint(null);
          setState((prev) => (prev.error || prev.statusKey ? { ...prev, statusKey: '', error: '' } : prev));
          return undefined;
        }
        const unsubscribe = subscribeSessionCheckpoints(sessionId, ({ checkpoints, config }) => {
          const match = checkpoints.find((entry) => entry.messageId === messageId) || null;
          setCheckpoint(match);
          if (config) {
            setPluginConfig(config);
          }
          if (match) {
            setState((prev) => {
              const clearStatus = Boolean(prev.statusKey && (match.canRollback || !match.isCurrentCode));
              const matchHasAnyAction =
                Boolean(match.canRollback) ||
                (Boolean(match.canRewindConversation) &&
                  typeof match.rewindAtSeq === 'number' &&
                  canForkApi);
              const clearError = Boolean(prev.error && !matchHasAnyAction);
              if (!clearStatus && !clearError) return prev;
              return {
                ...prev,
                statusKey: clearStatus ? '' : prev.statusKey,
                error: clearError ? '' : prev.error,
              };
            });
          }
        });
        // Whenever a new assistant message mounts (e.g. a new turn completes),
        // refresh the shared store so both the new turn and all earlier turns update.
        scheduleSessionRefresh(sessionId, [0, 350, 1000]);
        return unsubscribe;
      }, [sessionId, messageId, canForkApi]);

      const canRollbackCode = Boolean(checkpoint?.canRollback);
      const canRewindConversation =
        Boolean(checkpoint?.canRewindConversation) &&
        typeof checkpoint?.rewindAtSeq === 'number' &&
        canForkApi;
      const turnNumber = checkpoint?.turn;
      // Keep the control mounted while an action runs, so DSH 0.3.0's
      // `data-action-ongoing` row persistence has something to hold visible.
      // Without the menu there is no way to offer conversation-only rewind, so
      // that case renders nothing rather than a control whose click is a no-op.
      const hasActionTarget = canRollbackCode || (Boolean(Menu) && canRewindConversation);
      const hasAnyAction = Boolean(checkpoint) && (hasActionTarget || state.loading);

      if (!hasAnyAction && !state.statusKey && !state.error) return null;

      const runRestoreCode = async () => {
        const response = await window.fetch(RESTORE_PATH, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, turn: turnNumber }),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(payload?.error || response.statusText || translate('error.failed'));
        }
        await refreshSessionCheckpoints(sessionId, { force: true });
      };

      const effectiveAutoArchive =
        autoArchivePref !== null ? autoArchivePref : Boolean(pluginConfig?.autoArchiveSourceOnRewind);

      const runForkConversation = async () => {
        if (typeof forkAndOpen !== 'function' || typeof checkpoint?.rewindAtSeq !== 'number') {
          throw new Error(translate('error.forkUnavailable'));
        }
        await forkAndOpen(checkpoint.rewindAtSeq, checkpoint.nextUserPrompt ?? null, {
          autoArchiveSource: effectiveAutoArchive,
        });
      };

      const executeAction = async (actionId) => {
        if (actionId === 'toggle-auto-archive') {
          writeAutoArchivePref(!effectiveAutoArchive);
          return;
        }
        if (!sessionId || !turnNumber || state.loading) return;
        // Require a lightweight second click for destructive disk writes.
        if ((actionId === 'rewind-both' || actionId === 'restore-code') && confirmAction !== actionId) {
          setConfirmAction(actionId);
          return;
        }
        setOpen(false);
        setConfirmAction(null);
        setState({ loading: true, statusKey: '', error: '' });
        try {
          if (actionId === 'rewind-both') {
            await runRestoreCode();
            await runForkConversation();
            setState({ loading: false, statusKey: '', error: '' });
          } else if (actionId === 'rewind-conversation') {
            await runForkConversation();
            setState({ loading: false, statusKey: '', error: '' });
          } else if (actionId === 'restore-code') {
            await runRestoreCode();
            setState({ loading: false, statusKey: 'status.restored', error: '' });
          }
        } catch (error) {
          setState({
            loading: false,
            statusKey: '',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      const label = state.loading
        ? translate('action.rewinding', { turn: turnNumber })
        : translate('action.rewind', { turn: turnNumber });

      const menuItems = [];
      if (turnNumber) {
        menuItems.push({
          type: 'label',
          id: 'rewind-header',
          text: translate('menu.header', { turn: turnNumber }),
        });
      }

      if (canRollbackCode && canRewindConversation) {
        const baseLabel = translate('menu.rewindBoth');
        menuItems.push({
          id: 'rewind-both',
          label:
            confirmAction === 'rewind-both'
              ? translate('menu.confirmLabel', { action: baseLabel })
              : baseLabel,
          icon: h('span', { className: 'dsh-turn-rollback-menu-icon' }, h(RollbackIcon)),
          danger: confirmAction === 'rewind-both',
        });
      }

      if (canRewindConversation) {
        menuItems.push({
          id: 'rewind-conversation',
          label: translate('menu.rewindConversation'),
          icon: h('span', { className: 'dsh-turn-rollback-menu-icon' }, h(ChatRewindIcon)),
        });
      }

      if (canRollbackCode) {
        const baseLabel = translate('menu.restoreCode');
        menuItems.push({
          id: 'restore-code',
          label:
            confirmAction === 'restore-code'
              ? translate('menu.confirmLabel', { action: baseLabel })
              : baseLabel,
          icon: h('span', { className: 'dsh-turn-rollback-menu-icon' }, h(CodeRestoreIcon)),
          danger: confirmAction === 'restore-code',
        });
      }

      // Only claim the code already sits at this Turn's state; a Turn captured in
      // another workspace reports neither a code action nor that reassurance, and
      // says why instead of leaving the action mysteriously absent.
      if (canRewindConversation && !canRollbackCode && turnNumber) {
        const note =
          checkpoint?.codeRestoreScope === 'other-workspace'
            ? 'menu.codeOtherWorkspace'
            : checkpoint?.isCurrentCode
              ? 'menu.codeAlreadyAtTurn'
              : null;
        if (note === 'menu.codeOtherWorkspace') {
          menuItems.push({ type: 'separator', id: 'turn-code-scope-sep' });
          menuItems.push({
            type: 'label',
            id: 'turn-code-other-workspace-note',
            text: translate(note),
          });
        } else if (note === 'menu.codeAlreadyAtTurn') {
          menuItems.push({ type: 'separator', id: 'turn-code-synced-sep' });
          menuItems.push({
            type: 'label',
            id: 'turn-code-synced-note',
            text: translate(note, { turn: turnNumber }),
          });
        }
      }

      if (canRewindConversation) {
        menuItems.push({ type: 'separator', id: 'auto-archive-sep' });
        menuItems.push({
          id: 'toggle-auto-archive',
          label: translate('menu.autoArchiveSource'),
          icon: h(
            'span',
            { className: 'dsh-turn-rollback-menu-icon' },
            h(CheckboxIcon, { checked: effectiveAutoArchive }),
          ),
        });
      }

      const buttonEl = hasAnyAction
        ? h(
            'button',
            {
              type: 'button',
              className: 'dsh-turn-rollback-action',
              'aria-label': label,
              'aria-haspopup': Menu ? 'menu' : undefined,
              'aria-expanded': Menu ? open : undefined,
              'data-dsh-turn-rollback-turn': String(turnNumber),
              // DSH 0.3.0: a control carrying `data-action-ongoing` keeps its
              // otherwise hover-only action row visible while the action runs.
              'data-action-ongoing': state.loading ? '' : undefined,
              title: Tooltip ? undefined : label,
              disabled: state.loading,
              onClick: () => {
                if (state.loading) return;
                if (state.error) {
                  setState((prev) => (prev.error ? { ...prev, error: '' } : prev));
                }
                if (Menu) {
                  setOpen(!open);
                } else if (canRollbackCode) {
                  void executeAction('restore-code');
                }
              },
            },
            h(RewindTriggerIcon),
          )
        : null;

      const anchorEl =
        buttonEl && Tooltip
          ? h(Tooltip, { label, side: 'bottom', disabled: open }, buttonEl)
          : buttonEl;

      const actionControl =
        anchorEl && Menu
          ? h(Menu, {
              open,
              items: menuItems,
              onSelect: (id) => {
                void executeAction(id);
              },
              onClose: () => setOpen(false),
              side: 'top',
              portal: true,
              anchor: anchorEl,
            })
          : anchorEl;

      const statusText = state.statusKey ? translate(state.statusKey) : '';

      return h(
        React.Fragment,
        null,
        actionControl,
        statusText
          ? h(
              'span',
              {
                className: 'dsh-turn-rollback-status',
                'data-dsh-turn-rollback-status': 'restored',
                // The row is hover-only on DSH 0.3.0; without this the result
                // fades the moment the button unmounts.
                'data-action-ongoing': '',
              },
              statusText,
            )
          : null,
        state.error ? h('span', { className: 'dsh-turn-rollback-error', title: state.error }, state.error) : null,
      );
    }

    return {
      inject: {
        slots: { required: true },
        locale: { required: true },
        sessions: { required: false },
        workspaces: { required: false },
        uiWorkspace: { required: false },
        conversation: { required: false },
      },
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(LOCALE_NS, DICTIONARIES),
          'dsh-turn-rollback: dictionaries',
        );
        ctx.slots.inject('conversation.chat.assistant-actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.chat.assistant-actions',
              id: 'dsh-turn-rollback',
              order: 20,
              locale: LOCALE_NS,
              inject: (sessionId) => {
                const sessions = ctx.get?.('sessions') ?? ctx.sessions;
                const workspaces = ctx.get?.('workspaces') ?? ctx.workspaces;
                const uiWorkspace = ctx.get?.('uiWorkspace') ?? ctx.uiWorkspace;
                const conversation = ctx.get?.('conversation') ?? ctx.conversation;
                const canForkApi = typeof sessions?.fork === 'function';
                return {
                  sessionId,
                  canForkApi,
                  forkAndOpen: canForkApi
                    ? async (atSeq, prefillPrompt, options = {}) => {
                        const childId = await sessions.fork({
                          sessionId,
                          atSeq,
                          increaseTitle: true,
                        });
                        if (typeof uiWorkspace?.openSession === 'function') {
                          await Promise.resolve(uiWorkspace.openSession(childId));
                        }
                        if (
                          typeof prefillPrompt === 'string' &&
                          prefillPrompt.length > 0 &&
                          typeof conversation?.input?.requestDraftInitialization === 'function'
                        ) {
                          const tryPrefill = () => {
                            try {
                              const binding = sessions.binding?.(childId);
                              if (!binding) return false;
                              const outcome = conversation.input.requestDraftInitialization(binding, {
                                prompt: prefillPrompt,
                                whenDraftExists: 'replace',
                              });
                              return outcome === 'applied';
                            } catch {
                              return false;
                            }
                          };
                          if (!tryPrefill()) {
                            queueMicrotask(() => {
                              if (!tryPrefill()) {
                                setTimeout(() => {
                                  tryPrefill();
                                }, 50);
                              }
                            });
                          }
                        }
                        if (
                          childId &&
                          childId !== sessionId &&
                          options?.autoArchiveSource &&
                          typeof workspaces?.archiveSession === 'function'
                        ) {
                          void Promise.resolve(workspaces.archiveSession(sessionId)).catch((error) => {
                            console.warn('[dsh-turn-rollback] failed to auto-archive source session:', error);
                          });
                        }
                        return childId;
                      }
                    : undefined,
                };
              },
            },
            RollbackAssistantAction,
          ),
        );
      },
    };
  },
});
