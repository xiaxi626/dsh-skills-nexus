import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ApiError,
  confirmQuestion,
  confirmable,
  createApi,
  isConfirmRequired,
  isProjectLinkPlan,
  jobConfirmationQuestion,
  pollJob,
  PollTimeoutError,
  reconcileList,
  ReconcileTimeoutError,
} from '../src/client/api.js'
import type { ApiFetch, ApiFetchInit, GroupState, Job, ListEntry, ProjectSkillEntry } from '../src/client/api.js'

/**
 * Unit tests for the browser-half api client (src/client/api.ts, §10.1).
 *
 * The transport is injectable precisely for this: a recording fake fetch
 * answers every route with queued envelope objects — no server, no network,
 * no DOM. `src/client` is excluded from the main build tsconfig but visible
 * to this file through tsconfig.test.json's own exclude list.
 */

/* ------------------------------------------------------------------ */
/* Recording fake fetch                                                */
/* ------------------------------------------------------------------ */

interface RecordedCall {
  input: string
  init?: ApiFetchInit
}

interface QueuedResponse {
  status: number
  body: unknown
}

function fakeFetch(responses: QueuedResponse[]) {
  const calls: RecordedCall[] = []
  const fetchFn: ApiFetch = async (input, init) => {
    calls.push({ input, init })
    const next = responses.shift()
    if (next === undefined) throw new Error('no queued response left')
    return {
      status: next.status,
      json: async () => next.body,
    }
  }
  return { fetchFn, calls }
}

function ok(data: unknown, hotReload?: string): QueuedResponse {
  return { status: 200, body: hotReload === undefined ? { data } : { data, hotReload } }
}

function job(id: string, status: Job['status'], extra: Partial<Job> = {}): Job {
  return { id, kind: 'update', name: 'demo', status, output: [], startedAt: 'now', ...extra }
}

/* ------------------------------------------------------------------ */
/* Envelope + error dialect                                            */
/* ------------------------------------------------------------------ */

test('a success envelope unwraps data and hotReload', async () => {
  const { fetchFn } = fakeFetch([ok({ entries: [] }, 'done')])
  const api = createApi(fetchFn)
  const env = await api.list()
  assert.deepEqual(env.data, { entries: [] })
  assert.equal(env.hotReload, 'done')
})

test('a 202 acceptance envelope keeps jobId and omits hotReload', async () => {
  const { fetchFn } = fakeFetch([{ status: 202, body: { data: { jobId: 'job-1' } } }])
  const api = createApi(fetchFn)
  const env = await api.add({ url: 'github:owner/repo' })
  assert.deepEqual(env.data, { jobId: 'job-1' })
  assert.equal(env.hotReload, undefined)
})

test('an error envelope throws ApiError with status, code and data', async () => {
  const { fetchFn } = fakeFetch([
    { status: 409, body: { error: 'confirm-required', data: { question: 'Remove "x"?' } } },
  ])
  const api = createApi(fetchFn)
  await assert.rejects(api.remove('x'), (err: unknown) => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 409)
    assert.equal(err.error, 'confirm-required')
    assert.deepEqual(err.data, { question: 'Remove "x"?' })
    return true
  })
})

test('a non-JSON body throws invalid-response', async () => {
  const fetchFn: ApiFetch = async () => ({
    status: 200,
    json: async () => {
      throw new SyntaxError('unexpected token')
    },
  })
  await assert.rejects(createApi(fetchFn).list(), (err: unknown) => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 200)
    assert.equal(err.error, 'invalid-response')
    return true
  })
})

test('a 200 body without a data key throws invalid-envelope', async () => {
  const { fetchFn } = fakeFetch([{ status: 200, body: { nope: true } }])
  await assert.rejects(createApi(fetchFn).list(), (err: unknown) => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.error, 'invalid-envelope')
    return true
  })
})

test('an error body without a known error code degrades gracefully', async () => {
  const { fetchFn } = fakeFetch([{ status: 500, body: {} }])
  await assert.rejects(createApi(fetchFn).list(), (err: unknown) => {
    assert.ok(err instanceof ApiError)
    assert.equal(err.status, 500)
    assert.equal(err.error, 'unknown-error')
    return true
  })
})

/* ------------------------------------------------------------------ */
/* Request shapes                                                      */
/* ------------------------------------------------------------------ */

test('add posts the url body as JSON with the content-type header', async () => {
  const { fetchFn, calls } = fakeFetch([{ status: 202, body: { data: { jobId: 'j' } } }])
  await createApi(fetchFn).add({
    url: 'github:owner/repo',
    name: 'short',
    ref: 'main',
    subdir: 'skills/foo',
  })
  const call = calls[0]!
  assert.equal(call.input, '/skills-nexus/add')
  assert.equal(call.init?.method, 'POST')
  assert.equal(call.init?.headers?.['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(call.init?.body as string), {
    url: 'github:owner/repo',
    name: 'short',
    ref: 'main',
    subdir: 'skills/foo',
  })
})

for (const source of ['trae', 'trae-cn']) {
  test(`link API forwards ${source} and directory options in preview and execution`, async () => {
    const plan = { source, entries: [], conflicts: [] }
    const { fetchFn, calls } = fakeFetch([
      ok({ plan }),
      { status: 202, body: { data: { jobId: 'link-job' } } },
    ])
    const api = createApi(fetchFn)
    const opts = { sourceDir: '/custom root', traeCnDir: '/legacy', group: 'custom', force: true }
    assert.deepEqual((await api.linkPreview(source, opts)).data.plan, plan)
    assert.deepEqual((await api.linkLocal(source, opts)).data, { jobId: 'link-job' })
    assert.equal(calls.length, 2)
    for (const [i, call] of calls.entries()) {
      assert.equal(call.input, '/skills-nexus/link')
      assert.equal(call.init?.method, 'POST')
      assert.equal(call.init?.headers?.['content-type'], 'application/json')
      assert.deepEqual(JSON.parse(call.init?.body as string), { source, ...opts, confirm: i === 1 })
    }
  })
}

test('link API omits directory overrides unless provided', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ plan: { source: 'trae', entries: [], conflicts: [] } }),
    { status: 202, body: { data: { jobId: 'j' } } },
  ])
  const api = createApi(fetchFn)
  await api.linkPreview('trae')
  await api.linkLocal('trae')
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { source: 'trae', confirm: false })
  assert.deepEqual(JSON.parse(calls[1]!.init?.body as string), { source: 'trae', confirm: true })
})

test('link API preserves legacy traeCnDir-only requests', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ plan: { source: 'trae-cn', entries: [], conflicts: [] } }),
    { status: 202, body: { data: { jobId: 'j' } } },
  ])
  const api = createApi(fetchFn)
  await api.linkPreview('trae-cn', { traeCnDir: '/legacy' })
  await api.linkLocal('trae-cn', { traeCnDir: '/legacy' })
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(JSON.parse(call.init?.body as string), {
      source: 'trae-cn', traeCnDir: '/legacy', confirm: i === 1,
    })
  }
})

test('export posts the body as JSON', async () => {
  const { fetchFn, calls } = fakeFetch([{
    status: 200,
    body: { data: { out: '/x/y.zip', format: 'zip', entries: 1, files: 1, skipped: [] } },
  }])
  await createApi(fetchFn).export({ all: true })
  const call = calls[0]!
  assert.equal(call.input, '/skills-nexus/export')
  assert.equal(call.init?.method, 'POST')
  assert.equal(call.init?.headers?.['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(call.init?.body as string), { all: true })
})

test('add omits optional fields the caller did not provide', async () => {
  // The panel's own payload shape: stripped values must not ride along as
  // empty strings or undefined keys.
  const { fetchFn, calls } = fakeFetch([{ status: 202, body: { data: { jobId: 'j' } } }])
  await createApi(fetchFn).add({ url: 'github:owner/repo', confirm: true })
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), {
    url: 'github:owner/repo',
    confirm: true,
  })
})

test('remove/update default to confirm:false and forward confirm:true on demand', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ name: 'a', removed: true, links: [] }, 'pending'),
    { status: 202, body: { data: { jobId: 'j1' } } },
    { status: 202, body: { data: { jobId: 'j2' } } },
  ])
  const api = createApi(fetchFn)
  await api.remove('a')
  await api.update('a')
  await api.update('a', true)
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { name: 'a', confirm: false })
  assert.deepEqual(JSON.parse(calls[1]!.init?.body as string), { name: 'a', confirm: false })
  assert.deepEqual(JSON.parse(calls[2]!.init?.body as string), { name: 'a', confirm: true })
})

test('removeGroup forwards confirm flag', async () => {
  const { fetchFn, calls } = fakeFetch([
    { status: 409, body: { error: 'confirm-required', data: { question: 'Remove 2 skill(s) in group "g"?' } } },
    ok({ group: 'g', results: [{ name: 'a', removed: true, links: [] }] }, 'pending'),
  ])
  const api = createApi(fetchFn)
  const result = await confirmable(
    (confirm) => api.removeGroup('g', confirm),
    async () => true,
  )
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { group: 'g', confirm: false })
  assert.deepEqual(JSON.parse(calls[1]!.init?.body as string), { group: 'g', confirm: true })
  assert.deepEqual(result?.data, { group: 'g', results: [{ name: 'a', removed: true, links: [] }] })
})

test('toggle posts {name, enabled} and switch-version forwards the full body', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ name: 'a', enabled: false, links: [] }, 'pending'),
    { status: 202, body: { data: { jobId: 'j' } } },
  ])
  const api = createApi(fetchFn)
  await api.toggle('a', false)
  await api.switchVersion({ name: 'a', ref: 'v1.0.0', refType: 'tag', confirm: true })
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { name: 'a', enabled: false })
  assert.deepEqual(JSON.parse(calls[1]!.init?.body as string), {
    name: 'a',
    ref: 'v1.0.0',
    refType: 'tag',
    confirm: true,
  })
})

test('job poll encodes the id into the query string', async () => {
  const { fetchFn, calls } = fakeFetch([ok({ job: job('job 1&x', 'done') }, 'done')])
  const env = await createApi(fetchFn).job('job 1&x')
  assert.equal(env.data.job.status, 'done')
  assert.equal(calls[0]!.input, '/skills-nexus/job?id=job%201%26x')
})

test('cancelJob posts {id}', async () => {
  const { fetchFn, calls } = fakeFetch([ok({ id: 'j', status: 'running' }, 'done')])
  await createApi(fetchFn).cancelJob('j')
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { id: 'j' })
})

/* ------------------------------------------------------------------ */
/* Package upload (§10.3) — raw body + filename header                 */
/* ------------------------------------------------------------------ */

/** The browser object the upload sends: only `name` and the bytes matter. */
function fakeFile(name: string, content = 'zip-bytes'): File {
  return {
    name,
    size: content.length,
    type: 'application/zip',
    bytes: async () => new TextEncoder().encode(content),
  } as unknown as File
}

test('importPreview uploads the file as the body with dryRun in the query', async () => {
  const plan = { source: 'pkg.zip', labelled: false, entries: [] }
  const { fetchFn, calls } = fakeFetch([ok({ plan }, 'done')])
  const file = fakeFile('my.skills.zip')
  const env = await createApi(fetchFn).importPreview(file, { locked: true })

  assert.deepEqual(env.data.plan, plan)
  const call = calls[0]!
  // The bytes are the body — not a JSON envelope, not multipart.
  assert.equal(call.init?.body, file)
  assert.equal(call.init?.method, 'POST')
  // The filename rides in a header, because the body is the package itself.
  assert.equal(call.init?.headers?.['x-nexus-filename'], 'my.skills.zip')
  assert.equal(call.init?.headers?.['content-type'], 'application/octet-stream')
  // §10.3 step 1: the preview is a dry run and can never import.
  const query = new URLSearchParams(call.input.split('?')[1]!)
  assert.equal(query.get('dryRun'), 'true')
  assert.equal(query.get('confirm'), 'false')
  assert.equal(query.get('locked'), 'true')
})

test('importPackage asks for the real run (confirm) and forwards the options', async () => {
  const { fetchFn, calls } = fakeFetch([{ status: 202, body: { data: { jobId: 'job-9' } } }])
  const env = await createApi(fetchFn).importPackage(fakeFile('pkg.zip'), {
    force: true,
    each: true,
    noNetCheck: true,
    subdir: 'skills/alpha',
    locked: true,
  })

  assert.deepEqual(env.data, { jobId: 'job-9' })
  const call = calls[0]!
  const query = new URLSearchParams(call.input.split('?')[1]!)
  assert.equal(query.get('dryRun'), 'false')
  assert.equal(query.get('confirm'), 'true')
  assert.equal(query.get('force'), 'true')
  assert.equal(query.get('each'), 'true')
  assert.equal(query.get('noNetCheck'), 'true')
  assert.equal(query.get('subdir'), 'skills/alpha')
  assert.equal(query.get('locked'), 'true')
  // Options nobody set must not appear as "undefined" strings — the server
  // reads `flag()`/`strField` and would treat them as truthy garbage.
  assert.equal(query.has('name'), false)
  assert.equal(query.has('noRemote'), false)
})

test('adopt posts the entry name and the explicitly typed url as JSON', async () => {
  const { fetchFn, calls } = fakeFetch([{ status: 202, body: { data: { jobId: 'job-3' } } }])
  await createApi(fetchFn).adopt({ name: 'snap', url: 'github:owner/repo', confirm: true })
  const call = calls[0]!
  assert.equal(call.input, '/skills-nexus/adopt')
  assert.equal(call.init?.headers?.['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(call.init?.body as string), {
    name: 'snap',
    url: 'github:owner/repo',
    confirm: true,
  })
})

/* ------------------------------------------------------------------ */
/* confirm-required retry flow (§7.1 约定 4 / §10.4)                   */
/* ------------------------------------------------------------------ */

test('isConfirmRequired / confirmQuestion classify only the 409 dialect', () => {
  const yes = new ApiError(409, 'confirm-required', { question: 'Really?' })
  const notStatus = new ApiError(400, 'confirm-required')
  const notCode = new ApiError(409, 'busy', { name: 'x' })
  assert.equal(isConfirmRequired(yes), true)
  assert.equal(isConfirmRequired(notStatus), false)
  assert.equal(isConfirmRequired(notCode), false)
  assert.equal(confirmQuestion(yes), 'Really?')
  assert.equal(confirmQuestion(notCode), undefined)
  assert.equal(confirmQuestion(new Error('nope')), undefined)
})

test('confirmable retries with confirm:true after the user accepts', async () => {
  const { fetchFn, calls } = fakeFetch([
    { status: 409, body: { error: 'confirm-required', data: { question: 'Update "a"?' } } },
    { status: 202, body: { data: { jobId: 'j' } } },
  ])
  const api = createApi(fetchFn)
  const asked: string[] = []
  const env = await confirmable(
    (confirm) => api.update('a', confirm),
    async (question) => {
      asked.push(question)
      return true
    },
  )
  assert.deepEqual(asked, ['Update "a"?'])
  assert.deepEqual(env?.data, { jobId: 'j' })
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), { name: 'a', confirm: false })
  assert.deepEqual(JSON.parse(calls[1]!.init?.body as string), { name: 'a', confirm: true })
})

test('confirmable resolves undefined when the user declines', async () => {
  const { fetchFn, calls } = fakeFetch([
    { status: 409, body: { error: 'confirm-required', data: { question: 'Remove "a"?' } } },
  ])
  const api = createApi(fetchFn)
  const result = await confirmable(
    (confirm) => api.remove('a', confirm),
    async () => false,
  )
  assert.equal(result, undefined)
  assert.equal(calls.length, 1) // no retry happened
})

test('confirmable propagates non-confirm errors untouched', async () => {
  const { fetchFn } = fakeFetch([{ status: 409, body: { error: 'busy', data: { name: 'a' } } }])
  const api = createApi(fetchFn)
  await assert.rejects(
    confirmable(
      (confirm) => api.update('a', confirm),
      async () => true,
    ),
    (err: unknown) => err instanceof ApiError && err.error === 'busy',
  )
})

test('jobConfirmationQuestion extracts the marker from job errors', () => {
  assert.equal(
    jobConfirmationQuestion(job('j', 'error', { error: 'confirmation required: Proceed?' })),
    'Proceed?',
  )
  assert.equal(
    jobConfirmationQuestion(job('j', 'error', { error: 'some other failure' })),
    undefined,
  )
  assert.equal(jobConfirmationQuestion(job('j', 'done')), undefined)
})

/* ------------------------------------------------------------------ */
/* Job polling (§7.5)                                                  */
/* ------------------------------------------------------------------ */

/** A sleep that records its argument — the backoff-rhythm oracle. */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = []
  return { waits, sleep: async (ms: number) => { waits.push(ms) } }
}

test('pollJob settles once the job leaves running and reports every tick', async () => {
  const { fetchFn } = fakeFetch([
    ok({ job: job('j', 'running', { stage: 'cloning' }) }, 'done'),
    ok({ job: job('j', 'running', { stage: 'linking' }) }, 'done'),
    ok({ job: job('j', 'done', { stage: 'linking', endedAt: 'later' }) }, 'done'),
  ])
  const ticks: string[] = []
  const { sleep, waits } = recordingSleep()
  const settled = await pollJob(createApi(fetchFn), 'j', {
    sleep,
    onTick: (j) => ticks.push(j.stage ?? '?'),
  })
  assert.equal(settled.status, 'done')
  assert.deepEqual(ticks, ['cloning', 'linking', 'linking'])
  // Helper default (no intervalMs): two running answers pay the 200/400 early
  // steps; the third is settled so no third wait exists.
  assert.deepEqual(waits, [200, 400])
})

test('pollJob backs off early, then holds at the steady 800ms the panel supplies', async () => {
  // The panel's `track` supplies intervalMs: 800 — a distinct steady-state
  // value from the helper default, so the ramp must land on 800, not 1000.
  const { fetchFn } = fakeFetch(
    Array.from({ length: 6 }, (_, i) =>
      ok({ job: job('j', i < 5 ? 'running' : 'done', { stage: `s${i}` }) }, 'done'),
    ),
  )
  const { sleep, waits } = recordingSleep()
  const settled = await pollJob(createApi(fetchFn), 'j', { intervalMs: 800, sleep })
  assert.equal(settled.status, 'done')
  assert.deepEqual(waits, [200, 400, 800, 800, 800])
})

test('pollJob backs off early, then holds at the helper default 1000ms', async () => {
  const { fetchFn } = fakeFetch(
    Array.from({ length: 5 }, (_, i) =>
      ok({ job: job('j', i < 4 ? 'running' : 'done', { stage: `s${i}` }) }, 'done'),
    ),
  )
  const { sleep, waits } = recordingSleep()
  const settled = await pollJob(createApi(fetchFn), 'j', { sleep })
  assert.equal(settled.status, 'done')
  assert.deepEqual(waits, [200, 400, 1000, 1000])
})

for (const status of ['done', 'error', 'cancelled'] as const) {
  test(`pollJob never sleeps when the first answer already settled (${status})`, async () => {
    // The backoff may not delay an already-settled first response.
    const { fetchFn } = fakeFetch([ok({ job: job('j', status) }, 'done')])
    const { sleep, waits } = recordingSleep()
    const settled = await pollJob(createApi(fetchFn), 'j', { sleep })
    assert.equal(settled.status, status)
    assert.deepEqual(waits, [])
  })
}

test('pollJob resolves cancelled jobs without throwing', async () => {
  const { fetchFn } = fakeFetch([ok({ job: job('j', 'cancelled') }, 'done')])
  const settled = await pollJob(createApi(fetchFn), 'j', { sleep: async () => undefined })
  assert.equal(settled.status, 'cancelled')
})

test('pollJob throws PollTimeoutError carrying the last running snapshot', async () => {
  const { fetchFn } = fakeFetch([ok({ job: job('j', 'running', { stage: 'pulling' }) }, 'done')])
  const { sleep, waits } = recordingSleep()
  await assert.rejects(
    pollJob(createApi(fetchFn), 'j', {
      intervalMs: 10,
      maxWaitMs: 0,
      sleep,
    }),
    (err: unknown) => {
      assert.ok(err instanceof PollTimeoutError)
      assert.equal(err.job.id, 'j')
      assert.equal(err.job.stage, 'pulling')
      return true
    },
  )
  // The deadline check still precedes any wait — early backoff cannot buy
  // a zero-budget poll an extra sleep, and the throw semantics are unchanged.
  assert.deepEqual(waits, [])
})

/* ------------------------------------------------------------------ */
/* List reconciliation (§11)                                           */
/* ------------------------------------------------------------------ */

const listEntry = (name: string, enabled = true): ListEntry => ({
  name,
  url: `github:owner/${name}`,
  ref: 'main',
  subdir: null,
  commit: null,
  hasGitSource: true,
  ownership: 'managed',
  enabled,
  links: [],
  update: null,
})

const groupState = (path: string[], state: GroupState['state'], count: number): GroupState => ({
  path,
  state,
  count,
})

test('reconcileList resolves when the first snapshot already satisfies the predicate', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ entries: [listEntry('a')], groupStates: [groupState(['g1'], 'on', 1)] }, 'done'),
  ])
  const result = await reconcileList(createApi(fetchFn), (es) => es.some((e) => e.name === 'a'))
  assert.deepEqual(result.entries.map((e) => e.name), ['a'])
  assert.deepEqual(result.groupStates, [{ path: ['g1'], state: 'on', count: 1 }])
  assert.equal(calls.length, 1, 'no extra polls once the snapshot fits')
})

test('reconcileList polls until a snapshot satisfies the predicate, carrying groupStates in every tick', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ entries: [listEntry('a')], groupStates: [groupState(['g1'], 'on', 1)] }, 'done'),
    ok({ entries: [listEntry('a')], groupStates: [groupState(['g1'], 'mixed', 1)] }, 'done'),
    ok({ entries: [listEntry('a'), listEntry('b')], groupStates: [groupState(['g1'], 'mixed', 2)] }, 'done'),
  ])
  const ticks: Array<{ names: string[]; groups: GroupState[] }> = []
  const result = await reconcileList(
    createApi(fetchFn),
    (es) => es.some((e) => e.name === 'b'),
    {
      sleep: async () => undefined,
      onTick: (snap) => ticks.push({ names: snap.entries.map((e) => e.name), groups: snap.groupStates }),
    },
  )
  assert.deepEqual(result.entries.map((e) => e.name), ['a', 'b'])
  assert.deepEqual(result.groupStates, [{ path: ['g1'], state: 'mixed', count: 2 }])
  assert.equal(ticks.length, 2, 'every missed poll is reported')
  assert.deepEqual(ticks[0]!.names, ['a'])
  assert.deepEqual(ticks[0]!.groups, [{ path: ['g1'], state: 'on', count: 1 }])
  assert.deepEqual(ticks[1]!.names, ['a'])
  assert.deepEqual(ticks[1]!.groups, [{ path: ['g1'], state: 'mixed', count: 1 }])
  assert.equal(calls.length, 3)
})

test('reconcileList throws ReconcileTimeoutError carrying both entries and groupStates', async () => {
  const { fetchFn } = fakeFetch([
    ok({ entries: [listEntry('a')], groupStates: [groupState(['g1'], 'off', 1)] }, 'done'),
  ])
  await assert.rejects(
    reconcileList(createApi(fetchFn), (es) => es.some((e) => e.name === 'b'), {
      intervalMs: 10,
      timeoutMs: 0,
      sleep: async () => undefined,
    }),
    (err: unknown) => {
      assert.ok(err instanceof ReconcileTimeoutError)
      assert.deepEqual(err.entries.map((e) => e.name), ['a'])
      assert.deepEqual(err.groupStates, [{ path: ['g1'], state: 'off', count: 1 }])
      return true
    },
  )
})

test('reconcileList defaults groupStates to empty array for older responses without the field', async () => {
  // A server that predates the groupStates field omits it from the response;
  // the snapshot must still be well-formed with an empty array fallback.
  const { fetchFn } = fakeFetch([
    ok({ entries: [listEntry('a')] }, 'done'),
  ])
  const result = await reconcileList(createApi(fetchFn), (es) => es.some((e) => e.name === 'a'))
  assert.deepEqual(result.groupStates, [])
})

test('reconcileList makes exactly k list calls for k polls — no redundant post-success call', async () => {
  // P2-1 contract: the panel no longer fires an extra api.list() after
  // reconcileList succeeds. k list responses = k calls, not k+1.
  const { fetchFn, calls } = fakeFetch([
    ok({ entries: [listEntry('a')], groupStates: [groupState(['g'], 'off', 1)] }, 'done'),
    ok({ entries: [listEntry('a', false)], groupStates: [groupState(['g'], 'off', 1)] }, 'done'),
  ])
  const result = await reconcileList(
    createApi(fetchFn),
    (es) => es.some((e) => e.name === 'a' && e.enabled === false),
    { sleep: async () => undefined },
  )
  // Exactly 2 polls, no 3rd call from the panel post-success.
  assert.equal(calls.length, 2, 'k polls = k list calls, not k+1')
  assert.deepEqual(result.entries[0]!.enabled, false)
  assert.deepEqual(result.groupStates, [{ path: ['g'], state: 'off', count: 1 }])
})

test('projectToggle posts the requested state', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ projectRoot: '/p', name: 's', enabled: false, status: 'disabled' }, 'pending'),
  ])
  const api = createApi(fetchFn)

  const env = await api.projectToggle('/p', 's', false)
  assert.equal(calls[0]!.input, '/skills-nexus/project/toggle')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    root: '/p',
    name: 's',
    enabled: false,
  })
  assert.equal(env.data.status, 'disabled')
  assert.equal(env.hotReload, 'pending')
})

/* ------------------------------------------------------------------ */
/* Project scope methods                                               */
/* ------------------------------------------------------------------ */

test('projectList encodes the root into the query string', async () => {
  const entries: ProjectSkillEntry[] = [
    { name: 'proj-skill', path: '/p/.dsh/skills/proj-skill', kind: 'link', target: '/s', dangling: false, enabled: true, skill: null },
  ]
  const { fetchFn, calls } = fakeFetch([ok({ projectRoot: '/p', folderSkills: [], entries }, 'done')])
  const api = createApi(fetchFn)

  const env = await api.projectList('/a b/c?d')
  assert.equal(calls[0]!.input, '/skills-nexus/project/list?root=%2Fa%20b%2Fc%3Fd')
  assert.equal(calls[0]!.init, undefined)
  assert.deepEqual(env.data, { projectRoot: '/p', folderSkills: [], entries })
})

test('projectList adds a source selection to the query string', async () => {
  const report = { projectRoot: '/p', folderSkills: [], entries: [] }
  const { fetchFn, calls } = fakeFetch([
    ok(report, 'done'),
    ok(report, 'done'),
    ok(report, 'done'),
  ])
  const api = createApi(fetchFn)

  await api.projectList('/p', 'all')
  const allUrl = new URL(calls[0]!.input, 'http://nexus.test')
  assert.equal(allUrl.pathname, '/skills-nexus/project/list')
  assert.equal(allUrl.searchParams.get('root'), '/p')
  assert.equal(allUrl.searchParams.get('sources'), 'all')

  await api.projectList('/p', ['qoder', 'trae'])
  const csvUrl = new URL(calls[1]!.input, 'http://nexus.test')
  assert.equal(csvUrl.searchParams.get('sources'), 'qoder,trae')

  // An empty selection is the old request, not a blank `sources=` (400).
  await api.projectList('/p', [])
  assert.equal(calls[2]!.input, '/skills-nexus/project/list?root=%2Fp')
})

test('projectLink posts a preview, then a confirmed job', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ projectRoot: '/p', source: '/s', results: [{ name: 's', target: '/s', status: 'link' }] }, 'done'),
    { status: 202, body: { data: { jobId: 'job-p' } } },
  ])
  const api = createApi(fetchFn)

  const preview = await api.projectLink('/p', '/s')
  assert.equal(JSON.parse(String(calls[0]!.init?.body)).confirm, false)
  assert.ok(isProjectLinkPlan(preview.data))
  assert.equal(preview.data.results[0]!.status, 'link')

  const accepted = await api.projectLink('/p', '/s', true)
  assert.equal(JSON.parse(String(calls[1]!.init?.body)).confirm, true)
  assert.deepEqual(accepted.data, { jobId: 'job-p' })
  assert.equal(isProjectLinkPlan(accepted.data), false)
})

test('projectSourceLink posts the source ID, not a directory', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok(
      {
        projectRoot: '/p',
        source: '/p/.qoder/skills',
        sourceId: 'qoder',
        sourceAliases: ['qoder-cn'],
        results: [{ name: 's', target: '/p/.qoder/skills/s', status: 'link' }],
      },
      'done',
    ),
    { status: 202, body: { data: { jobId: 'job-source' } } },
  ])
  const api = createApi(fetchFn)

  const preview = await api.projectSourceLink('/p', 'qoder-cn')
  assert.equal(calls[0]!.input, '/skills-nexus/project/link')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    root: '/p',
    source: 'qoder-cn',
    confirm: false,
  })
  assert.ok(isProjectLinkPlan(preview.data))
  assert.equal(preview.data.sourceId, 'qoder')
  assert.deepEqual(preview.data.sourceAliases, ['qoder-cn'])

  const accepted = await api.projectSourceLink('/p', 'qoder', true)
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), {
    root: '/p',
    source: 'qoder',
    confirm: true,
  })
  assert.deepEqual(accepted.data, { jobId: 'job-source' })
})

test('projectRemove posts the name and the confirm flag', async () => {
  const { fetchFn, calls } = fakeFetch([ok({ projectRoot: '/p', name: 's', status: 'removed' }, 'pending')])
  const api = createApi(fetchFn)

  const env = await api.projectRemove('/p', 's', true)
  assert.equal(calls[0]!.input, '/skills-nexus/project/remove')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    root: '/p',
    name: 's',
    confirm: true,
  })
  assert.equal(env.hotReload, 'pending')
})

/* ------------------------------------------------------------------ */
/* Workspace project methods                                           */
/* ------------------------------------------------------------------ */

test('workspaceProject encodes the workspace and optional source selection', async () => {
  const report = {
    workspace: '/ws',
    projectRoot: '/p',
    folderSkills: [],
    entries: [],
  }
  const { fetchFn, calls } = fakeFetch([
    ok(report, 'done'),
    ok(report, 'done'),
    ok(report, 'done'),
    ok(report, 'done'),
  ])
  const api = createApi(fetchFn)

  const env = await api.workspaceProject('/a b/c?d')
  assert.equal(
    calls[0]!.input,
    '/skills-nexus/workspace/project?workspace=%2Fa%20b%2Fc%3Fd',
  )
  assert.equal(calls[0]!.init, undefined)
  assert.equal(env.data.workspace, '/ws')
  assert.equal(env.hotReload, 'done')

  await api.workspaceProject('/ws', 'all')
  const allUrl = new URL(calls[1]!.input, 'http://nexus.test')
  assert.equal(allUrl.pathname, '/skills-nexus/workspace/project')
  assert.equal(allUrl.searchParams.get('workspace'), '/ws')
  assert.equal(allUrl.searchParams.get('sources'), 'all')

  await api.workspaceProject('/ws', ['qoder', 'trae'])
  const csvUrl = new URL(calls[2]!.input, 'http://nexus.test')
  assert.equal(csvUrl.searchParams.get('sources'), 'qoder,trae')

  await api.workspaceProject('/ws', [])
  assert.equal(calls[3]!.input, '/skills-nexus/workspace/project?workspace=%2Fws')
})

test('workspaceProjectSourceLink posts workspace, source and confirm', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok(
      {
        projectRoot: '/p',
        source: '/p/.qoder/skills',
        sourceId: 'qoder',
        sourceAliases: ['qoder-cn'],
        results: [{ name: 's', target: '/p/.qoder/skills/s', status: 'link' }],
      },
      'done',
    ),
    { status: 202, body: { data: { jobId: 'job-ws-source' } } },
  ])
  const api = createApi(fetchFn)

  const preview = await api.workspaceProjectSourceLink('/ws', 'qoder-cn')
  assert.equal(calls[0]!.input, '/skills-nexus/workspace/project/link')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    workspace: '/ws',
    source: 'qoder-cn',
    confirm: false,
  })
  assert.ok(isProjectLinkPlan(preview.data))
  assert.equal(preview.data.sourceId, 'qoder')

  const accepted = await api.workspaceProjectSourceLink('/ws', 'qoder', true)
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), {
    workspace: '/ws',
    source: 'qoder',
    confirm: true,
  })
  assert.deepEqual(accepted.data, { jobId: 'job-ws-source' })
})

test('workspaceProjectToggle posts workspace, name and enabled', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok(
      {
        workspace: '/ws',
        name: 's',
        enabled: false,
        kind: 'link',
        status: 'disabled',
      },
      'pending',
    ),
  ])
  const api = createApi(fetchFn)

  const env = await api.workspaceProjectToggle('/ws', 's', false)
  assert.equal(calls[0]!.input, '/skills-nexus/workspace/project/toggle')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    workspace: '/ws',
    name: 's',
    enabled: false,
  })
  assert.equal(env.data.kind, 'link')
  assert.equal(env.hotReload, 'pending')
})

test('workspaceProjectRemove posts workspace, name and confirm', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ workspace: '/ws', name: 's', status: 'removed' }, 'pending'),
    ok({ workspace: '/ws', name: 's', status: 'removed' }, 'pending'),
  ])
  const api = createApi(fetchFn)

  const env = await api.workspaceProjectRemove('/ws', 's', true)
  assert.equal(calls[0]!.input, '/skills-nexus/workspace/project/remove')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    workspace: '/ws',
    name: 's',
    confirm: true,
  })
  assert.equal(env.hotReload, 'pending')

  await api.workspaceProjectRemove('/ws', 's')
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), {
    workspace: '/ws',
    name: 's',
    confirm: false,
  })
})

test('legacy workspaceSkills and workspaceToggle requests are unchanged', async () => {
  const { fetchFn, calls } = fakeFetch([
    ok({ workspace: '/ws', entries: [] }, 'done'),
    ok({ workspace: '/ws', name: 's', enabled: true, status: 'enabled' }, 'pending'),
  ])
  const api = createApi(fetchFn)

  await api.workspaceSkills('/a b')
  assert.equal(calls[0]!.input, '/skills-nexus/workspace/skills?workspace=%2Fa%20b')

  await api.workspaceToggle('/ws', 's', true)
  assert.equal(calls[1]!.input, '/skills-nexus/workspace/toggle')
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), {
    workspace: '/ws',
    name: 's',
    enabled: true,
  })
})

