window.__ModuleLoader__.load({
  id: '@local/dsh-workspace-transfer',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const MIME = 'application/x-dsh-workspace-transfer'
    const PREFIX = 'dsh-ws-transfer:'
    const SESSION_KEY = 'session:'
    const WORKSPACE_KEY = 'workspace:'

    function rowKey(el) {
      let node = el
      while (node && node !== document.body) {
        if (node.getAttribute && node.getAttribute('data-row-key')) return node.getAttribute('data-row-key')
        node = node.parentElement
      }
      return undefined
    }

    /** Minimal popup: choose a workspace from the workspace follow baseline. */
    function MoveDialog(props) {
      const { sessionId, workspaces, onClose, ctx } = props
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const move = async (workspaceId) => {
        setBusy(true)
        setMessage('')
        try {
          const result = await ctx.remote.commands.execute(sessionId, '/movews ' + workspaceId, [])
          if (!result.ok) throw new Error(result.error && result.error.message || 'command failed')
          const value = result.value && result.value.result
          if (value && value.kind === 'error') throw new Error(value.text || 'transfer failed')
          setMessage('Готово.Origинальная беседа архивирована, копия создана в целевом workspace.')
          setTimeout(onClose, 1500)
        } catch (error) {
          setMessage(String(error && error.message || error))
          setBusy(false)
        }
      }

      return h('div', {
        role: 'dialog',
        'aria-label': 'Переместить беседу в рабочее пространство',
        style: {
          position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 10000, minWidth: 320, maxWidth: 460, padding: 16,
          borderRadius: 12, border: '1px solid var(--dsw-alias-stroke, #888)',
          background: 'var(--dsw-alias-surface, #1e1e1e)',
          color: 'var(--dsw-alias-text, #eee)',
          boxShadow: '0 12px 48px rgba(0,0,0,.4)',
        },
      },
        h('div', { style: { fontWeight: 600, marginBottom: 10 } }, 'Переместить в рабочее пространство'),
        h('div', { style: { maxHeight: 320, overflow: 'auto' } },
          workspaces.length === 0
            ? h('div', null, 'Нет доступных рабочих пространств')
            : workspaces.map((w) => h('button', {
                key: w.workspaceId,
                disabled: busy,
                onClick: () => move(w.workspaceId),
                style: {
                  display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px',
                  marginBottom: 4, borderRadius: 8, cursor: busy ? 'default' : 'pointer',
                  border: '1px solid var(--dsw-alias-stroke, #666)',
                  background: 'transparent', color: 'inherit',
                },
              }, w.title || w.workspaceId))
        ),
        message ? h('div', { style: { marginTop: 10, fontSize: 12 } }, message) : null,
        h('div', { style: { marginTop: 12, textAlign: 'right' } },
          h('button', { onClick: onClose, style: { padding: '5px 12px', cursor: 'pointer' } }, 'Отмена'))
      )
    }

    function Overlay(props) {
      const { ctx } = props
      const [state, setState] = React.useState(null)
      const [workspaces, setWorkspaces] = React.useState([])

      React.useEffect(() => {
        const onDragStart = (event) => {
          const key = rowKey(event.target)
          if (!key || key.indexOf(SESSION_KEY) !== 0) return
          const sessionId = key.slice(SESSION_KEY.length)
          if (!sessionId) return
          try {
            if (event.dataTransfer) {
              event.dataTransfer.setData(MIME, PREFIX + sessionId)
              event.dataTransfer.setData('text/plain', sessionId)
            }
          } catch { /* ignore */ }
        }
        const onDrop = (event) => {
          const key = rowKey(event.target)
          let payload = ''
          try { payload = event.dataTransfer ? event.dataTransfer.getData(MIME) : '' } catch { /* ignore */ }
          if (!payload || payload.indexOf(PREFIX) !== 0 || !key || key.indexOf(WORKSPACE_KEY) !== 0) return
          event.preventDefault()
          event.stopPropagation()
          const sessionId = payload.slice(PREFIX.length)
          // Workspace rows use data-row-key=workspace:<group key>; resolve the
          // real workspace id from the follow baseline before showing the dialog.
          loadWorkspaces(ctx).then((items) => {
            const match = items.find((w) => w.key === key || w.workspaceId === key.slice(WORKSPACE_KEY.length))
            setState({ sessionId, targetId: match ? match.workspaceId : undefined, items })
          }).catch(() => setState({ sessionId, targetId: undefined, items: [] }))
        }
        const onDragOver = (event) => {
          const key = rowKey(event.target)
          if (!key || key.indexOf(WORKSPACE_KEY) !== 0) return
          let types = []
          try { types = event.dataTransfer ? Array.from(event.dataTransfer.types || []) : [] } catch { /* ignore */ }
          if (types.indexOf(MIME) === -1) return
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        }
        document.addEventListener('dragstart', onDragStart, true)
        document.addEventListener('dragover', onDragOver, true)
        document.addEventListener('drop', onDrop, true)
        return () => {
          document.removeEventListener('dragstart', onDragStart, true)
          document.removeEventListener('dragover', onDragOver, true)
          document.removeEventListener('drop', onDrop, true)
        }
      }, [ctx])

      if (!state) return null
      const items = state.items.map((w) => ({ ...w, workspaceId: w.workspaceId }))
      return h(MoveDialog, {
        ctx,
        sessionId: state.sessionId,
        workspaces: items,
        onClose: () => setState(null),
        targetId: state.targetId,
      })
    }

    async function loadWorkspaces(ctx) {
      // ui-workspace already owns the reconnecting follow stream and exposes
      // the authoritative snapshot. Reuse that exact source rather than
      // opening a second Remote stream (which can miss/replace the baseline).
      const source = ctx.get && ctx.get('workspaces')
      if (source && source.list && source.list.getSnapshot) {
        const snapshot = source.list.getSnapshot()
        const items = (snapshot && snapshot.items || []).map((item) => ({
          key: 'workspace:' + item.workspaceId,
          workspaceId: item.workspaceId,
          title: item.title,
          path: item.path,
        }))
        return items
      }
      return []
    }

    return {
      inject: ['slots', 'workspaces', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'workspace-transfer-overlay', order: 9500 }, () => h(Overlay, { ctx }))
        )
      },
    }
  },
})
