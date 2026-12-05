/**
 * Browser half of `dsh-turn-rollback`.
 * Registers an icon-action Rollback button in `conversation.chat.assistant-actions`,
 * matching DSH's native 28x28 assistant action bar (copy / branch / feedback)
 * with hover reveal, tooltip, and click-to-confirm guard.
 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-rollback',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    let Tooltip = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && typeof primitives.Tooltip === 'function') {
        Tooltip = primitives.Tooltip;
      }
    } catch {}

    const LIST_PATH = '/api/dsh-turn-rollback/checkpoints';
    const RESTORE_PATH = '/api/dsh-turn-rollback/restore';
    const STYLE_TAG_ID = 'dsh-turn-rollback/AssistantAction.css';
    const LOCALE_NS = 'dsh-turn-rollback';

    const DICTIONARIES = {
      zh: {
        'action.rollback': '回滚第 {turn} 轮代码变更',
        'action.confirmTooltip': '再次点击确认回滚第 {turn} 轮代码变更',
        'action.confirmButton': '确认回滚',
        'action.rollingBack': '正在回滚第 {turn} 轮变更…',
        'status.restored': '已回滚',
        'error.failed': '回滚失败',
      },
      en: {
        'action.rollback': 'Rollback changes from turn #{turn}',
        'action.confirmTooltip': 'Click again to rollback turn #{turn}',
        'action.confirmButton': 'Confirm',
        'action.rollingBack': 'Rolling back turn #{turn}…',
        'status.restored': 'Rolled back',
        'error.failed': 'Rollback failed',
      },
    };

    const CSS_TEXT = [
      '.dsh-turn-rollback-action{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;background:0 0;border:none;justify-content:center;align-items:center;padding:6px;display:inline-flex;transition:background-color .12s,color .12s}',
      '.dsh-turn-rollback-action svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}',
      '@media (hover:hover){.dsh-turn-rollback-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,inherit)}}',
      '.dsh-turn-rollback-action:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}',
      '.dsh-turn-rollback-action:disabled{cursor:default;opacity:.45}',
      '.dsh-turn-rollback-action[data-confirming="true"]{width:auto;padding:0 8px;gap:4px;font-size:12px;line-height:1;color:var(--dsw-alias-state-danger,#d9534f);background:var(--dsw-alias-interactive-bg-hover,rgba(217,83,79,.1))}',
      '.dsh-turn-rollback-status{color:var(--dsw-alias-label-tertiary,inherit);padding-left:4px;font-size:12px;line-height:20px;display:inline-flex;align-items:center}',
      '.dsh-turn-rollback-error{color:var(--dsw-alias-state-danger,#d9534f);padding-left:4px;font-size:12px;line-height:20px;display:inline-flex;align-items:center}',
    ].join('');

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`)) return;
      const style = document.createElement('style');
      style.dataset.plugin = 'dsh-turn-rollback';
      style.dataset.pluginCss = STYLE_TAG_ID;
      style.textContent = CSS_TEXT;
      document.head.appendChild(style);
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

    function CheckIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M3.5 8.5 6.5 11.5 12.5 5' }),
      );
    }

    function RollbackAssistantAction(props) {
      const sessionId = props.sessionId;
      const messageId = props.messageId;
      const translate =
        typeof props.t === 'function'
          ? props.t
          : (key, params) => {
              const template = DICTIONARIES.en[key] || key;
              if (!params) return template;
              return template.replace(/\{(\w+)\}/g, (match, name) =>
                name in params ? String(params[name]) : match,
              );
            };
      const [checkpoint, setCheckpoint] = React.useState(null);
      const [confirming, setConfirming] = React.useState(false);
      const [state, setState] = React.useState({ loading: false, statusKey: '', error: '' });
      const confirmTimerRef = React.useRef(null);
      const loadedOnceRef = React.useRef(false);

      React.useEffect(() => {
        ensureStyles();
      }, []);

      React.useEffect(() => {
        return () => {
          if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
        };
      }, []);

      React.useEffect(() => {
        let cancelled = false;
        if (!sessionId || !messageId) return undefined;
        const delays = [0, 350, 1000];
        const timers = [];
        const fetchOnce = () => {
          window
            .fetch(`${LIST_PATH}?sessionId=${encodeURIComponent(sessionId)}`, {
              credentials: 'same-origin',
            })
            .then((res) => (res.ok ? res.json() : null))
            .then((payload) => {
              if (cancelled || !payload?.checkpoints) return;
              const match = payload.checkpoints.find((entry) => entry.messageId === messageId);
              if (match) {
                loadedOnceRef.current = true;
                setCheckpoint(match);
                if (match.restored) {
                  setState((prev) =>
                    prev.statusKey ? prev : { loading: false, statusKey: 'status.restored', error: '' },
                  );
                }
              }
            })
            .catch(() => {});
        };
        for (const delay of delays) {
          const timer = setTimeout(() => {
            if (!cancelled && !loadedOnceRef.current) fetchOnce();
          }, delay);
          timers.push(timer);
        }
        return () => {
          cancelled = true;
          for (const timer of timers) clearTimeout(timer);
        };
      }, [sessionId, messageId]);

      const canRollback = Boolean(checkpoint?.canRollback);
      const turnNumber = checkpoint?.turn;

      if (!canRollback && !state.statusKey && !state.error) return null;

      const handleClick = async () => {
        if (!sessionId || !turnNumber || state.loading || !canRollback) return;
        if (!confirming) {
          setConfirming(true);
          setState((prev) => ({ ...prev, error: '' }));
          if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          confirmTimerRef.current = setTimeout(() => {
            setConfirming(false);
          }, 4000);
          return;
        }
        if (confirmTimerRef.current) {
          clearTimeout(confirmTimerRef.current);
          confirmTimerRef.current = null;
        }
        setConfirming(false);
        setState({ loading: true, statusKey: '', error: '' });
        try {
          const response = await window.fetch(RESTORE_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, turn: turnNumber }),
          });
          const payload = await response.json();
          if (!response.ok) throw new Error(payload?.error || translate('error.failed'));
          setCheckpoint((prev) => (prev ? { ...prev, canRollback: false, restored: true } : prev));
          setState({ loading: false, statusKey: 'status.restored', error: '' });
        } catch (error) {
          setState({
            loading: false,
            statusKey: '',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      const label = state.loading
        ? translate('action.rollingBack', { turn: turnNumber })
        : confirming
          ? translate('action.confirmTooltip', { turn: turnNumber })
          : translate('action.rollback', { turn: turnNumber });

      const buttonEl = canRollback
        ? h(
            'button',
            {
              type: 'button',
              className: 'dsh-turn-rollback-action',
              'aria-label': label,
              'data-dsh-turn-rollback-turn': String(turnNumber),
              'data-confirming': confirming ? 'true' : undefined,
              title: Tooltip ? undefined : label,
              disabled: state.loading,
              onClick: handleClick,
            },
            confirming ? h(CheckIcon) : h(RollbackIcon),
            confirming ? h('span', null, translate('action.confirmButton')) : null,
          )
        : null;

      const wrappedButton =
        buttonEl && Tooltip
          ? h(Tooltip, { label, side: 'bottom' }, buttonEl)
          : buttonEl;

      const statusText = state.statusKey ? translate(state.statusKey) : '';

      return h(
        React.Fragment,
        null,
        wrappedButton,
        statusText
          ? h('span', { className: 'dsh-turn-rollback-status', 'data-dsh-turn-rollback-status': 'restored' }, statusText)
          : null,
        state.error ? h('span', { className: 'dsh-turn-rollback-error', title: state.error }, state.error) : null,
      );
    }

    return {
      inject: ['slots', 'locale'],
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
              inject: (sessionId) => ({
                sessionId,
              }),
            },
            RollbackAssistantAction,
          ),
        );
      },
    };
  },
});
