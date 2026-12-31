import type { EngineInterface, Register } from 'claude-code'

// Orchestrate: starts a fresh context in the registered sessions of an orchestrator run.
// A timer reads the state. At a limit, it asks for a handoff. After the `ready` marker, it clears the context.
// The README gives the format of the files that this mod shares with orch.py.

export const SOFT_LIMIT_TOKENS = 400_000
export const HARD_LIMIT_TOKENS = 500_000
export const POLL_MS = 10_000
const DEFAULT_ROOT = '.local/state/claude-handoffs'
// A worker that waits keeps its context for the answer. A worker that ended needs no new context.
const HELD_STATUSES = new Set(['WAITING', 'DONE', 'BLOCKED'])

type Registration = {
  run: string
  ready: string
  status: string | null
  handoff: string
  ready_command: string
  restart: string
}

export type Facts = {
  tokens: number | undefined
  session: 'busy' | 'waiting' | 'idle' | undefined
  worker: string | null
  draft: string
  readyAt: number | null
}

export type Memory = {
  askedAt: number | null
  isRepeated: boolean
  isReminded: boolean
  turnStartedAt: number
  isStopped: boolean
}

export type Action = 'none' | 'ask' | 'remind' | 'repeat' | 'refresh' | 'restart'

const NEW_MEMORY: Memory = { askedAt: null, isRepeated: false, isReminded: false, turnStartedAt: 0, isStopped: false }

/** The next step of the handoff. It gives 'restart' only with a marker that is newer than the instruction. */
export function decide(facts: Facts, memory: Memory): Action {
  if (memory.isStopped || (facts.worker !== null && HELD_STATUSES.has(facts.worker))) return 'none'
  const isReady = memory.askedAt !== null && facts.readyAt !== null && facts.readyAt > memory.askedAt
  if (isReady && facts.readyAt !== null) {
    if (facts.session !== 'idle') return 'none'
    // A turn after the marker can hold facts that the handoff does not have.
    if (memory.turnStartedAt > facts.readyAt) return 'refresh'
    return facts.draft === '' ? 'restart' : 'none'
  }
  const tokens = facts.tokens ?? 0
  if (tokens >= HARD_LIMIT_TOKENS && !memory.isRepeated) return 'repeat'
  if (tokens >= SOFT_LIMIT_TOKENS && memory.askedAt === null) return 'ask'
  if (memory.askedAt !== null && !memory.isReminded && facts.session === 'idle') return 'remind'
  return 'none'
}

function isRegistration(value: unknown): value is Registration {
  if (typeof value !== 'object' || value === null) return false
  const data = value as Record<string, unknown>
  const isComplete = ['run', 'ready', 'handoff', 'ready_command', 'restart'].every(key => typeof data[key] === 'string')
  return isComplete && (data.status === null || typeof data.status === 'string')
}

/** The registration of this session, or null if it is not a part of a run. */
async function readRegistration($: EngineInterface): Promise<Registration | null> {
  const root = (await $.env.get('ORCH_ROOT')) ?? `${await $.env.get('HOME')}/${DEFAULT_ROOT}`
  const run = await $.env.get('ORCH_RUN')
  const worker = await $.env.get('ORCH_WORKER')
  const path = run && worker ? `${root}/${run}/session-${worker}.json` : `${root}/.sessions/${await $.session.id()}.json`
  if (!(await $.fs.exists(path))) return null
  const data: unknown = JSON.parse(await $.fs.read(path))
  if (!isRegistration(data)) throw new Error(`${path} is not a valid registration`)
  return data
}

async function readFacts($: EngineInterface, registration: Registration): Promise<Facts> {
  const { status, ready } = registration
  const hasStatus = status !== null && (await $.fs.exists(status))
  return {
    tokens: (await $.session.usage()).context.tokens,
    session: (await $.session.info()).state?.status,
    worker: hasStatus ? (await $.fs.read(status)).trim().toUpperCase() : null,
    draft: (await $.prompt.read()).text,
    readyAt: (await $.fs.exists(ready)) ? (await $.fs.stat(ready)).mtimeMs : null,
  }
}

const REASONS: Partial<Record<Action, string>> = {
  refresh: 'A turn started after the ready marker, so the handoff can be old.',
  remind: 'The last turn ended with no ready marker, and the context of this session is near its limit.',
}

function instruction(registration: Registration, action: Action): string {
  return (
    `${REASONS[action] ?? 'The context of this session is near its limit.'} Finish only the current step. Then write the handoff to ${registration.handoff}: the finished steps, the next step, ` +
    `the decisions, the branch and worktree, and the open questions. Then run \`${registration.ready_command}\` and end the turn. ` +
    'After that, the context is cleared and the run continues automatically.'
  )
}

// One session runs in each process, so the module holds its state.
let memory = NEW_MEMORY
let isRunning = false

/** Stop until the next context: the session must continue as normal. */
function stop($: EngineInterface, error: unknown): void {
  memory = { ...memory, isStopped: true }
  $.ui.toast(`${$.plugin.name}: the context handoff stopped: ${String(error)}`)
}

// The promise of a prompt can stay open for the whole turn, so the timer must not wait for it.
function submit($: EngineInterface, text: string, isRestart: boolean): void {
  const sent = isRestart ? $.prompt.submit({ text, asUser: true }) : $.prompt.submit({ text })
  void sent.catch(error => stop($, error))
}

/** An idle session needs a new turn. In a running turn, a submitted prompt can wait until the turn ends, but a row goes into the next request. */
function send($: EngineInterface, text: string, session: Facts['session']): void {
  if (session === 'idle') return submit($, text, false)
  void $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(error => stop($, error))
}

async function restart($: EngineInterface, registration: Registration): Promise<void> {
  await $.command.run({ command: 'clear' })
  memory = NEW_MEMORY
  await $.fs.remove(registration.ready)
  if (!registration.restart.startsWith('/')) return submit($, registration.restart, true)
  const [command = '', ...args] = registration.restart.slice(1).split(' ')
  await $.command.run({ command, args: args.join(' ') })
}

async function check($: EngineInterface): Promise<void> {
  const registration = await readRegistration($)
  if (registration === null) return
  const facts = await readFacts($, registration)
  const action = decide(facts, memory)
  if (action === 'none') return
  if (action === 'restart') return restart($, registration)
  const askedAt = await $.clock.now()
  memory = {
    ...memory,
    askedAt,
    isRepeated: memory.isRepeated || action === 'repeat',
    // A prompt to an idle session starts a turn of its own, so only an instruction in a running turn needs a reminder.
    isReminded: memory.isReminded || facts.session === 'idle',
  }
  if (action === 'repeat') {
    $.ui.toast(`${$.plugin.name}: the context passed ${HARD_LIMIT_TOKENS} tokens and no handoff is ready.`)
  }
  send($, instruction(registration, action), facts.session)
}

async function tick($: EngineInterface): Promise<void> {
  if (isRunning || memory.isStopped) return
  isRunning = true
  try {
    await check($)
  } catch (error) {
    stop($, error)
  } finally {
    isRunning = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (e.isInteractive) $.clock.every(POLL_MS, () => void tick($))
    return next(e)
  })

  // A new context starts with a new state. For /clear, session.start does not fire.
  on('session.end', async (_, e, next) => {
    memory = NEW_MEMORY
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const turnStartedAt = await $.clock.now()
    memory = { ...memory, turnStartedAt }
    return next(e)
  })
}
