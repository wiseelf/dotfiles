import { describe, expect, mock, test } from 'claude-code/testing'

import { type Facts, HARD_LIMIT_TOKENS, type Memory, POLL_MS, SOFT_LIMIT_TOKENS, decide } from '../hooks/register'

const FACTS: Facts = { tokens: SOFT_LIMIT_TOKENS, session: 'idle', worker: null, draft: '', readyAt: null }
const MEMORY: Memory = { askedAt: null, isRepeated: false, isReminded: false, turnStartedAt: 0, isStopped: false }
const ASKED: Memory = { ...MEMORY, askedAt: 100, isReminded: true, turnStartedAt: 100 }
const READY: Facts = { ...FACTS, readyAt: 200 }

describe('decide', () => {
  test('asks at the soft limit, one time', () => {
    expect(decide({ ...FACTS, tokens: SOFT_LIMIT_TOKENS - 1 }, MEMORY)).toBe('none')
    expect(decide({ ...FACTS, tokens: undefined }, MEMORY)).toBe('none')
    expect(decide(FACTS, MEMORY)).toBe('ask')
    expect(decide({ ...FACTS, session: 'busy' }, MEMORY)).toBe('ask')
    expect(decide(FACTS, ASKED)).toBe('none')
  })

  test('repeats at the hard limit, one time', () => {
    const facts = { ...FACTS, tokens: HARD_LIMIT_TOKENS }
    expect(decide(facts, ASKED)).toBe('repeat')
    expect(decide(facts, MEMORY)).toBe('repeat')
    expect(decide(facts, { ...ASKED, isRepeated: true })).toBe('none')
  })

  test('reminds one time when the turn ended with no marker', () => {
    const memory = { ...ASKED, isReminded: false }
    expect(decide(FACTS, memory)).toBe('remind')
    expect(decide({ ...FACTS, session: 'busy' }, memory)).toBe('none')
    expect(decide({ ...FACTS, session: 'waiting' }, memory)).toBe('none')
    expect(decide(READY, memory)).toBe('restart')
  })

  test('restarts only with a marker that is newer than the instruction', () => {
    expect(decide(READY, ASKED)).toBe('restart')
    expect(decide({ ...READY, readyAt: 100 }, ASKED)).toBe('none')
    expect(decide({ ...READY, tokens: 10 }, MEMORY)).toBe('none')
    expect(decide({ ...READY, tokens: HARD_LIMIT_TOKENS }, ASKED)).toBe('restart')
  })

  test('waits while the session is not idle or the prompt box has text', () => {
    expect(decide({ ...READY, session: 'busy' }, ASKED)).toBe('none')
    expect(decide({ ...READY, session: 'waiting' }, ASKED)).toBe('none')
    expect(decide({ ...READY, draft: 'my text' }, ASKED)).toBe('none')
  })

  test('does nothing for a worker that waits or ended', () => {
    for (const worker of ['WAITING', 'DONE', 'BLOCKED']) {
      expect([worker, decide({ ...READY, worker }, ASKED)]).toEqual([worker, 'none'])
      expect([worker, decide({ ...FACTS, worker }, MEMORY)]).toEqual([worker, 'none'])
    }
    expect(decide({ ...READY, worker: 'RUNNING' }, ASKED)).toBe('restart')
  })

  test('asks for a new handoff when a turn started after the marker', () => {
    expect(decide(READY, { ...ASKED, turnStartedAt: 300 })).toBe('refresh')
    expect(decide({ ...READY, session: 'busy' }, { ...ASKED, turnStartedAt: 300 })).toBe('none')
  })

  test('does nothing after a failure', () => {
    expect(decide(READY, { ...ASKED, isStopped: true })).toBe('none')
  })
})

type World = {
  files: Record<string, { text: string; mtimeMs: number }>
  tokens: number
  calls: string[]
  session?: 'busy' | 'idle'
  isClearRefused?: boolean
}

const ROOT = '/home/me/.local/state/claude-handoffs'
const ORCHESTRATOR = `${ROOT}/.sessions/s1.json`
const WORKER = `${ROOT}/demo/session-one.json`

function registration(role: 'orchestrator' | 'worker'): string {
  const name = role === 'worker' ? 'one' : 'orchestrator'
  return JSON.stringify({
    run: 'demo',
    role,
    name,
    ready: `${ROOT}/demo/ready-${name}`,
    status: role === 'worker' ? `${ROOT}/demo/status-one` : null,
    handoff: `${ROOT}/demo/handoff.md`,
    ready_command: 'ORCH ready demo',
    restart: role === 'worker' ? 'You are worker one.' : '/orchestrate continue demo',
  })
}

// The kit gives `$` and `on` types that this file does not name.
async function begin($: any, on: any, world: World, env: Record<string, string> = {}): Promise<ReturnType<typeof mock.clock>> {
  const clock = mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/me', ...env })
  let id = 's1'
  on('session.id', () => ({ value: id }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: world.tokens, window: 1_000_000 }, rateLimits: [] } }))
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: world.session ?? 'idle' } } }))
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('ui.toast', (_: unknown, e: any) => {
    world.calls.push(`toast ${e.text}`)
    return { value: undefined }
  })
  on('fs.exists', (_: unknown, e: any) => ({ value: e.path in world.files }))
  on('fs.read', (_: unknown, e: any) => ({ value: world.files[e.path]?.text ?? '' }))
  on('fs.stat', (_: unknown, e: any) => ({ value: { kind: 'file', size: 1, isLink: false, mtimeMs: world.files[e.path]?.mtimeMs ?? 0 } }))
  on('fs.remove', (_: unknown, e: any) => {
    delete world.files[e.path]
    world.calls.push(`remove ${e.path}`)
    return { value: undefined }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: unknown, e: any) => ({ sessionId: e.sessionId }))
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('prompt.submit', (_: unknown, e: any) => {
    world.calls.push(`prompt ${e.text}`)
    return { text: e.text }
  })
  on('session.append', (_: unknown, e: any, next: any) => {
    world.calls.push(`append ${e.message.content[0].text}`)
    return next(e)
  })
  on('command.run', async (_: unknown, e: any) => {
    if (e.command === 'clear' && world.isClearRefused) throw new Error('refused')
    world.calls.push(`/${e.command} ${e.args ?? ''}`.trim())
    if (e.command === 'clear') {
      id = 's2'
      world.tokens = 0
    }
    return { text: '' }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  return clock
}

const file = (text: string, mtimeMs = 1): { text: string; mtimeMs: number } => ({ text, mtimeMs })

describe('timer', () => {
  test('does nothing in a session that is not registered', async ($, on) => {
    const world: World = { files: {}, tokens: 900_000, calls: [] }
    const clock = await begin($, on, world)
    await clock.advance(POLL_MS * 3)
    expect(world.calls).toEqual([])
  })

  test('asks an orchestrator, then clears and continues the run', async ($, on) => {
    const world: World = { files: { [ORCHESTRATOR]: file(registration('orchestrator')) }, tokens: SOFT_LIMIT_TOKENS, calls: [] }
    const clock = await begin($, on, world)
    await clock.advance(POLL_MS * 3)
    expect(world.calls.length).toBe(1)
    expect(world.calls[0]).toContain('ORCH ready demo')
    expect(world.calls[0]).toContain(`${ROOT}/demo/handoff.md`)

    world.files[`${ROOT}/demo/ready-orchestrator`] = file('s1', clock.now() + 1)
    await clock.advance(POLL_MS * 3)
    expect(world.calls.slice(1)).toEqual(['/clear', `remove ${ROOT}/demo/ready-orchestrator`, '/orchestrate continue demo'])
  })

  test('puts the instruction in the running turn of a busy session', async ($, on) => {
    const world: World = { files: { [ORCHESTRATOR]: file(registration('orchestrator')) }, tokens: SOFT_LIMIT_TOKENS, calls: [], session: 'busy' }
    const clock = await begin($, on, world)
    await clock.advance(POLL_MS * 3)
    expect(world.calls.length).toBe(1)
    expect(world.calls[0]).toContain('append The context of this session')

    world.session = 'idle'
    await clock.advance(POLL_MS * 3)
    expect(world.calls.length).toBe(2)
    expect(world.calls[1]).toContain('prompt The last turn ended')
  })

  test('sends a worker its restart prompt', async ($, on) => {
    const world: World = { files: { [WORKER]: file(registration('worker')), [`${ROOT}/demo/status-one`]: file('RUNNING\n') }, tokens: SOFT_LIMIT_TOKENS, calls: [] }
    const clock = await begin($, on, world, { ORCH_RUN: 'demo', ORCH_WORKER: 'one' })
    await clock.advance(POLL_MS)
    world.files[`${ROOT}/demo/ready-one`] = file('s1', clock.now() + 1)
    await clock.advance(POLL_MS)
    expect(world.calls.slice(1)).toEqual(['/clear', `remove ${ROOT}/demo/ready-one`, 'prompt You are worker one.'])
  })

  test('uses ORCH_ROOT', async ($, on) => {
    const world: World = { files: { '/state/.sessions/s1.json': file(registration('orchestrator')) }, tokens: SOFT_LIMIT_TOKENS, calls: [] }
    const clock = await begin($, on, world, { ORCH_ROOT: '/state' })
    await clock.advance(POLL_MS)
    expect(world.calls.length).toBe(1)
  })

  test('stops and keeps the marker when the clear fails', async ($, on) => {
    const world: World = { files: { [ORCHESTRATOR]: file(registration('orchestrator')) }, tokens: SOFT_LIMIT_TOKENS, calls: [], isClearRefused: true }
    const clock = await begin($, on, world)
    await clock.advance(POLL_MS)
    world.files[`${ROOT}/demo/ready-orchestrator`] = file('s1', clock.now() + 1)
    await clock.advance(POLL_MS * 5)
    expect(world.calls.filter(call => call.startsWith('toast')).length).toBe(1)
    expect(world.calls.some(call => call.startsWith('remove') || call.startsWith('/'))).toBe(false)
  })

  test('ignores a registration that is not valid', async ($, on) => {
    const world: World = { files: { [ORCHESTRATOR]: file('{') }, tokens: SOFT_LIMIT_TOKENS, calls: [] }
    const clock = await begin($, on, world)
    await clock.advance(POLL_MS * 3)
    expect(world.calls.filter(call => !call.startsWith('toast'))).toEqual([])
  })
})
