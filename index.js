import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const name = 'dsh-workspace-transfer'
export const inject = [
  'commands',
  'workspaceRegistry',
  'agents',
  'sessions',
  'sessionQuery',
  'sessionPersistence',
  'agentDefaultModel',
]

const FORKED_STARTED = 'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'
const FORKED_NOT_STARTED = 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'

/** Faithful local copy of dsh-session's buildForkSeed + openTurnClosers. */
function buildForkSeed(events, boundary) {
  const prefix = events.slice(0, boundary + 1).map(event => structuredClone(event))
  prefix.push({ type: 'session/end-seed', seq: boundary + 1, time: events[boundary].time, data: { inherited: true } })

  let openTurn
  let openStep
  const pending = new Map()
  let last
  const observe = (event) => {
    last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start': case 'turn/end': case 'step/end':
        pending.clear(); break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') pending.set(block.id, { turn: event.data.turn, step: event.data.step })
        }
        break
      case 'tool/call': {
        const entry = pending.get(event.data.callId)
        if (entry) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data.message.source.callId
        const entry = pending.get(callId)
        if (event.surfaceOp === 'append' && entry && entry.turn === event.data.turn && entry.step === event.data.step) {
          pending.delete(callId)
        }
        break
      }
      default: break
    }
  }
  for (const event of prefix) {
    observe(event)
    switch (event.type) {
      case 'turn/start': openTurn = event.data.turn; openStep = undefined; break
      case 'turn/end': openTurn = undefined; openStep = undefined; break
      case 'step/start': openStep = event.data.step; break
      case 'step/end': openStep = undefined; break
      default: break
    }
  }
  if (openTurn === undefined || last === undefined) return prefix

  const closers = []
  let seq = last.seq + 1
  for (const [callId, entry] of pending) {
    const started = entry.callSeq !== undefined
    closers.push({
      type: 'tool/result',
      seq: seq++,
      time: last.time,
      surfaceOp: 'append',
      data: {
        turn: entry.turn,
        step: entry.step,
        message: {
          id: `forked-tool-result-${callId}-${seq}`,
          role: 'tool',
          toolCallId: callId,
          isError: true,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: started ? FORKED_STARTED : FORKED_NOT_STARTED }],
        },
        error: {
          name: started ? 'ToolOutcomeUnknownError' : 'ToolNotStartedError',
          code: started ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED',
        },
      },
      ...(started ? { sourceEventSeqs: [entry.callSeq] } : {}),
    })
  }
  let next = last.seq + closers.length + 1
  if (openStep !== undefined) {
    closers.push({ type: 'step/end', seq: next++, time: last.time, data: { turn: openTurn, step: openStep } })
  }
  closers.push({ type: 'turn/end', seq: next, time: last.time, data: { turn: openTurn, reason: { kind: 'forked' } } })
  return prefix.concat(closers)
}

export function apply(ctx, config = {}) {
  const enabled = config.enabled !== false
  // Постоянный список перенесённых сессий: переживает перезапуск Host.
  const stateFile = join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '.', '.dsh'), 'dsh-workspace-transfer.json')
  const transferred = new Set()
  let writeTail = Promise.resolve()
  const loadTransferred = async () => {
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'))
      for (const id of Array.isArray(parsed.transferred) ? parsed.transferred : []) {
        if (typeof id === 'string') transferred.add(id)
      }
    } catch { /* отсутствующий или повреждённый файл — пустое состояние */ }
  }
  const markTransferred = (id) => {
    if (transferred.has(id)) return
    transferred.add(id)
    writeTail = writeTail.then(async () => {
      await mkdir(dirname(stateFile), { recursive: true })
      await writeFile(stateFile, JSON.stringify({ version: 1, transferred: [...transferred] }, null, 2) + '\n', 'utf8')
    }).catch(() => { /* лучшие усилия: память всё равно защищает текущий процесс */ })
  }
  const targets = () => ctx.workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path }))

  const resolveTarget = (rawInput) => {
    const workspaces = ctx.workspaceRegistry.list()
    const needle = String(rawInput ?? '').trim().toLowerCase()
    if (!needle) return { workspaces, target: undefined, ambiguous: [] }
    const byId = workspaces.find(w => w.id.toLowerCase() === needle)
    if (byId) return { workspaces, target: byId, ambiguous: [] }
    const matches = workspaces.filter(w => w.title.toLowerCase().includes(needle))
    return { workspaces, target: matches.length === 1 ? matches[0] : undefined, ambiguous: matches }
  }

  const format = (list) => list.length
    ? list.map(w => `- ${w.title} [${w.id}]`).join('\n')
    : '(no workspaces registered)'

  /** Remove a transferred source session completely: close its agent, drop
   * workspace membership, and delete its durable log directory. Best-effort on
   * external file removal; the in-memory/session-store part is authoritative. */
  const hardDelete = async (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent !== undefined) {
      try { await agent.cancel() } catch { /* ignore */ }
    }
    let location
    try {
      const snap = await ctx.sessionPersistence.stat(sessionId)
      location = snap && snap.location
    } catch { /* ignore */ }
    const live = ctx.sessions.get(sessionId)
    try {
      if (live !== undefined) await ctx.sessions.flush(live)
    } catch { /* ignore */ }
    // Remove from workspace accounting and the global archive set. Never
    // re-archive here: that is exactly what left the source visible in archive.
    try { await ctx.workspaceRegistry.unarchiveSession(sessionId) } catch { /* ignore */ }
    for (const workspace of ctx.workspaceRegistry.list()) {
      try { await workspace.detachSession(sessionId) } catch { /* ignore */ }
    }
    if (location && location.kind === 'jsonl' && typeof location.path === 'string') {
      try {
        const dir = dirname(location.path)
        for (const name of await readdir(dir)) {
          if (name.startsWith('session') || name === 'session.lock' || name.endsWith('.lock')) {
            await unlink(join(dir, name)).catch(() => {})
          }
        }
        await rmdir(dir).catch(() => {})
      } catch { /* ignore */ }
    }
  }

  // Загружаем постоянный список до регистрации команд.
  void loadTransferred()

  return ctx.effect(() => {
    const move = ctx.commands.register({
      name: 'movews',
      description: 'Copy this conversation into another workspace and archive the original',
      input: { hint: '<workspace title or id>' },
      async handler(invocation) {
        if (!enabled) return { kind: 'error', text: 'Workspace transfer is disabled.' }
        const source = invocation.agent?.session
        if (source === undefined) return { kind: 'error', text: 'This command needs an open conversation.' }
        const boundary = source.seq - 1
        if (boundary < 0) return { kind: 'error', text: 'This conversation has no durable history to copy yet.' }

        if (transferred.has(source.id)) {
          return { kind: 'error', text: 'Эта беседа уже перенесена. Откройте копию в целевом рабочем пространстве.' }
        }
        const { workspaces, target, ambiguous } = resolveTarget(invocation.rawInput)
        if (target === undefined) {
          return { kind: 'error', text: ambiguous.length > 1
            ? `Several workspaces match:\n${format(ambiguous)}`
            : `Choose a target workspace. Usage: /movews <title or id>\n${format(workspaces)}` }
        }
        const current = workspaces.find(w => w.sessionIds.includes(source.id))
        if (current?.id === target.id) return { kind: 'error', text: 'This conversation already belongs to that workspace.' }

        // GUARD against duplicates: an archived source can stay open in a tab,
        // and dragging it again would create another copy. Check durable facts
        // before creating anything.
        if (ctx.workspaceRegistry.archivedSessionIds.includes(source.id)) {
          return { kind: 'error', text: 'This conversation was already transferred and archived. Open the copy in the target workspace instead.' }
        }
        try {
          const seen = await ctx.sessionQuery.observeSession(source.id)
          if (seen.events.some(event => event.type === 'session/end-seed' && event.data && event.data.inherited === true)) {
            return { kind: 'error', text: 'This conversation is already a transferred copy. Transferring again would duplicate it.' }
          }
        } catch {
          // If the observation fails, the archive check above still protects
          // the common case; continue only when the source is genuinely live.
        }

        let events
        try {
          const observed = await ctx.sessionQuery.observeSession(source.id)
          events = observed.events
          if (!Array.isArray(events) || boundary >= events.length || events[boundary]?.seq !== boundary) {
            throw new Error('boundary mismatch')
          }
        } catch (error) {
          return { kind: 'error', text: `Could not read history: ${String(error)}` }
        }

        // Помечаем до создания копии: команда уже записала command/run в лог,
        // и повторный drag из открытой вкладки не должен создавать ещё копию.
        transferred.add(source.id)
        markTransferred(source.id)
        const seed = buildForkSeed(events, boundary)
        const childId = `session-${randomUUID()}`
        const selection = ctx.agentDefaultModel.currentSelection()
        let handle
        try {
          handle = await ctx.agents.create({
            sessionId: childId,
            seed,
            inheritedEventCount: boundary + 1,
            // Immutable header cwd is set correctly at creation, so the child
            // belongs to the target workspace from the start.
            meta: { cwd: target.path, isSeeded: true },
            ...(selection === undefined ? {} : { agentOptions: { provider: selection.provider, model: selection.model } }),
          })
        } catch (error) {
          // Не удалось создать копию — разрешаем повторную попытку.
          transferred.delete(source.id)
          return { kind: 'error', text: `Could not create the copy: ${String(error)}` }
        }

        try {
          await target.attachSession(childId)
        } catch {
          // Копия создана, но не прикреплена — снимаем метку, чтобы можно было повторить.
          transferred.delete(source.id)
          await handle.dispose().catch(() => {})
          return { kind: 'error', text: `Copy created but not attached: ${String(error)}` }
        }

        let archived = false
        let deleted = false
        try {
          await hardDelete(source.id)
          deleted = true
        } catch {
          // If the hard delete failed, fall back to archiving so no duplicate
          // can be created from a live source.
          try {
            await ctx.workspaceRegistry.archiveSession(source.id, { stopActivity: true })
            archived = true
          } catch { /* nothing else we can safely do */ }
        }
        return { kind: 'success', text: (deleted || archived)
          ? `Moved to "${target.title}". Original ${deleted ? 'deleted' : 'archived'}. New session: ${childId}`
          : `Copied to "${target.title}". Original still visible. New session: ${childId}` }
      },
    })

    // Explicit cleanup for sessions left ungrouped by earlier failed attempts.
    const clean = ctx.commands.register({
      name: 'moveclean',
      description: 'Archive ungrouped sessions left by failed transfers (requires confirm)',
      input: { hint: '<confirm>' },
      async handler(invocation) {
        if (String(invocation.rawInput || '').trim() !== 'confirm') {
          return { kind: 'error', text: 'Usage: /moveclean confirm — archives all ungrouped sessions.' }
        }
        const workspaces = ctx.workspaceRegistry.list()
        const accounted = new Set(workspaces.flatMap(w => w.sessionIds))
        const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
        const orphans = ctx.sessions.list()
          .filter(s => !accounted.has(s.id) && !archived.has(s.id) && s.header.isSeeded === true && !s.header.origin)
          .map(s => s.id)
        const done = []
        for (const id of orphans) {
          try { await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true }); done.push(id) } catch { /* keep going */ }
        }
        return { kind: 'success', text: `Archived ${done.length} ungrouped copied session(s).` }
      },
    })

    return () => { void move(); void clean() }
  })
}
