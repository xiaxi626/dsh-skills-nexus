import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RouteRequest, RouteResponse, RouteSpec } from '../src/http/types.js'
import type { Job } from '../src/http/jobs.js'
import type { SkillEntry } from '../src/types.js'
import { removeTree } from './fs-helpers.js'

/**
 * Route-level tests for the §7.1 HTTP table (src/http/routes.ts).
 *
 * The specs are plain objects over a minimal req/res surface, so the suite
 * drives handlers directly — no server, no sockets. `call()` invokes the
 * handler and flushes the body afterwards: the handler's synchronous segment
 * always reaches `readBody` (its executor attaches the listeners), so a
 * synchronous flush is deterministic.
 *
 * paths.ts reads DSH_HOME at import time → env before dynamic import
 * (test/remove.test.ts pattern).
 *
 * No remote may be contacted: the network cores (add / update / import's git
 * channel / adopt's clone / check-updates) are exercised only through branches
 * that decide before any git call — pre-flight rejections, the synchronous
 * dry-run of §10.2 (a bare package has no label to probe), and snapshots. The
 * jobs that do run here are local filesystem work (add against a `file://`
 * fixture, import of a bare package, remove / toggle / cancel).
 */

/** The plan shape `POST /import?dryRun=true` answers with (§10.2). */
interface ImportPlanView {
  source: string
  labelled: boolean
  entries: Array<{
    name: string
    decision: { kind: string; reason?: string }
    conflict: boolean
  }>
  skipped: unknown[]
}

let home: string
let table: RouteSpec[]
let routes: typeof import('../src/http/routes.js')
let manifest: typeof import('../src/manifest.js')
let link: typeof import('../src/link.js')
let jobs: typeof import('../src/http/jobs.js')
let locks: typeof import('../src/locks.js')
let paths: typeof import('../src/paths.js')
let codec: typeof import('../src/zip.js')

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'nexus-api-'))
  process.env.DSH_HOME = home
  delete process.env.DSH_SKILLS_NEXUS_HOME
  routes = await import('../src/http/routes.js')
  manifest = await import('../src/manifest.js')
  link = await import('../src/link.js')
  jobs = await import('../src/http/jobs.js')
  locks = await import('../src/locks.js')
  paths = await import('../src/paths.js')
  codec = await import('../src/zip.js')
  table = routes.createNexusRoutes()
})

after(async () => {
  await removeTree(home)
  delete process.env.DSH_HOME
})

/* ------------------------------------------------------------------ */
/* Fake req/res harness                                                */
/* ------------------------------------------------------------------ */

interface CallInit {
  method?: string
  url?: string
  headers?: Record<string, string>
  body?: Buffer | string
  remoteAddress?: string
}

interface CallResult {
  status: number
  headers: Record<string, string>
  raw: string
}

interface Envelope {
  data?: unknown
  error?: string
  hotReload?: string
}

async function call(path: string, init: CallInit = {}): Promise<CallResult> {
  const spec = table.find((s) => s.path === path)
  assert.ok(spec, `no route spec for ${path}`)

  const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
  const req = {
    method: init.method ?? 'GET',
    url: init.url ?? path,
    headers: init.headers ?? {},
    socket: { remoteAddress: init.remoteAddress ?? '127.0.0.1' },
    on(event: string, cb: (arg?: unknown) => void) {
      ;(listeners[event] ??= []).push(cb)
      return req
    },
  } as unknown as RouteRequest

  const captured = { status: 0, headers: {} as Record<string, string>, raw: '' }
  const res: RouteResponse = {
    writeHead(status, headers) {
      captured.status = status
      Object.assign(captured.headers, headers)
    },
    end(chunk) {
      captured.raw = chunk === undefined ? '' : String(chunk)
    },
  }

  const done = Promise.resolve(spec.handler(req, res))
  if (init.body !== undefined) {
    const buf = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body)
    for (const cb of listeners.data ?? []) cb(buf)
  }
  for (const cb of listeners.end ?? []) cb()
  await done
  return { status: captured.status, headers: captured.headers, raw: captured.raw }
}

function envelope(result: CallResult): Envelope {
  assert.ok(result.raw.length > 0, 'response carries a body')
  return JSON.parse(result.raw) as Envelope
}

function dataOf<T>(result: CallResult): T {
  const env = envelope(result)
  assert.ok('data' in env, 'envelope carries data')
  return env.data as T
}

function errorsOf(result: CallResult): { error?: string; data: Record<string, unknown> } {
  const env = envelope(result)
  return { error: env.error, data: (env.data ?? {}) as Record<string, unknown> }
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const skillMd = (name: string, description = `${name} demo skill`): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

/** Drop every manifest entry so whole-state assertions (list) start empty. */
async function clearEntries(): Promise<void> {
  for (const s of (await manifest.readManifest()).skills) await manifest.removeEntry(s.name)
}

/** Manifest entry + a local clone dir carrying one valid SKILL.md. */
async function seedClone(name: string, extra: Partial<SkillEntry> = {}): Promise<string> {
  await manifest.addEntry({
    name,
    url: `github:owner/${name}`,
    gitUrl: `https://github.com/owner/${name}.git`,
    ref: 'main',
    path: name,
    addedAt: new Date().toISOString(),
    ...extra,
  })
  const dir = paths.repoDir(name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), skillMd(name), 'utf8')
  return dir
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Let pending microtasks settle (flight-slot release is promise-based). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Poll the job registry until the job leaves `running`. */
async function waitForJob(id: string, timeoutMs = 5000): Promise<Job> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = jobs.getJob(id)
    assert.ok(job, `job ${id} exists`)
    if (job.status !== 'running') return job
    assert.ok(Date.now() < deadline, `job ${id} finished within ${timeoutMs}ms`)
    await sleep(25)
  }
}

/* ------------------------------------------------------------------ */
/* Envelope + method gating                                            */
/* ------------------------------------------------------------------ */

test('ping answers 200 with the permanent Phase 0 payload', async () => {
  const res = await call('/skills-nexus/ping')
  assert.equal(res.status, 200)
  const data = dataOf<{ name: string; status: string; now: string }>(res)
  assert.equal(data.name, 'dsh-skills-nexus')
  assert.equal(data.status, 'ok')
  assert.equal(envelope(res).hotReload, 'done')
  assert.ok(!Number.isNaN(Date.parse(data.now)))
})

test('wrong methods answer 405 with the allow header', async () => {
  const onList = await call('/skills-nexus/list', { method: 'POST' })
  assert.equal(onList.status, 405)
  assert.equal(onList.headers.allow, 'GET')
  assert.ok(errorsOf(onList).error)

  const onRemove = await call('/skills-nexus/remove', { method: 'GET' })
  assert.equal(onRemove.status, 405)
  assert.equal(onRemove.headers.allow, 'POST')
})

test('a malformed JSON body answers 400 invalid-json', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: '{nope',
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'invalid-json')
})

/* ------------------------------------------------------------------ */
/* GET /list                                                           */
/* ------------------------------------------------------------------ */

test('list answers an empty manifest with an empty entry array', async () => {
  await clearEntries()
  const res = await call('/skills-nexus/list')
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf<{ entries: unknown[] }>(res).entries, [])
  assert.equal(envelope(res).hotReload, 'done')
})

test('list reports derived link state and runtime nulls per entry', async () => {
  await clearEntries()
  const alphaDir = await seedClone('list-alpha', { locked: true })
  await link.linkSkill('list-alpha', alphaDir)
  // The second entry records no remote (a snapshot): the payload has to say so,
  // because that is what the panel gates update/switch-version on.
  await manifest.addEntry({
    name: 'list-beta',
    url: 'package:snapshot.zip',
    gitUrl: '',
    ref: '',
    path: 'list-beta',
    addedAt: new Date().toISOString(),
  })

  const res = await call('/skills-nexus/list')
  assert.equal(res.status, 200)
  const { entries } = dataOf<{ entries: unknown[] }>(res) as { entries: unknown[] }
  assert.deepEqual(entries[0], {
    name: 'list-alpha',
    url: 'github:owner/list-alpha',
    ref: 'main',
    subdir: null,
    commit: null,
    locked: true,
    hasGitSource: true,
    ownership: 'managed',
    enabled: true,
    links: [{ linkName: 'list-alpha', skillName: 'list-alpha', enabled: true }],
    update: null,
  })
  assert.deepEqual(entries[1], {
    name: 'list-beta',
    url: 'package:snapshot.zip',
    ref: '',
    subdir: null,
    commit: null,
    hasGitSource: false,
    ownership: 'managed',
    enabled: false,
    links: [],
    update: null,
  })
})

test('list reports ownership external for a --link-only entry', async () => {
  // The one field that tells "no source yet" from "not nexus's to re-source":
  // an external entry has no git source either, but `remove` leaves its
  // directory alone and `adopt` refuses it. The panel cannot tell the two
  // apart from `hasGitSource` alone, so the distinction has to come from the
  // server — which is what this pins.
  await clearEntries()
  await manifest.addEntry({
    name: 'list-linked',
    url: 'file:/home/u/my-own-skills/list-linked',
    gitUrl: '',
    ref: '',
    ownership: 'external',
    path: 'list-linked',
    addedAt: new Date().toISOString(),
  })

  const res = await call('/skills-nexus/list')
  assert.equal(res.status, 200)
  const { entries } = dataOf<{ entries: Array<Record<string, unknown>> }>(res)
  assert.equal(entries[0]!.ownership, 'external')
  assert.equal(entries[0]!.hasGitSource, false, 'an external entry never has a git source')
})

test('list preserves entry and link order once the bounded decoration pool engages', async () => {
  // The list route's decoration swap (candidate P3-3) replaces the two
  // unbounded `Promise.all` calls with `mapBounded(..., LINK_SCAN_CONCURRENCY)`
  // at both nesting levels. `mapBounded` is already tested in
  // `test/link-scan.test.ts` for its input-order assembly and 8-item
  // ceiling; what still has to be pinned at the *route* level is that the
  // swap leaves the response *entry* array in manifest order and each
  // entry's *links* array in the P1 bucket order (which itself is raw
  // `readdir` order) even when both exceed the pool ceiling. A regression
  // to completion-order assembly would show up here as a permutation.
  await clearEntries()
  const entryNames: string[] = []
  for (let i = 0; i < 10; i++) {
    // 10 entries: outer pool engages (10 > 8).
    const name = `pool-entry-${String(i).padStart(2, '0')}`
    entryNames.push(name)
    const dir = await seedClone(name)
    // First entry gets 9 links so the inner pool exceeds the ceiling too
    // (9 > 8); the others stay single-linked, matching a typical root-
    // layout skill repo.
    const linkCount = i === 0 ? 9 : 1
    for (let k = 0; k < linkCount; k++) {
      const sub = k === 0 ? dir : join(dir, `alias-${k}`)
      if (k > 0) {
        await mkdir(sub, { recursive: true })
        await writeFile(join(sub, 'SKILL.md'), skillMd(`${name}-alias-${k}`), 'utf8')
      }
      await link.linkSkill(`${name}-l${String(k).padStart(2, '0')}`, sub)
    }
  }
  const res = await call('/skills-nexus/list')
  assert.equal(res.status, 200)
  const { entries } = dataOf<{
    entries: Array<{ name: string; links: Array<{ linkName: string }> }>
  }>(res)
  assert.deepEqual(entries.map((e) => e.name), entryNames, 'entries follow manifest order')
  // Bucket order = raw `readdir` filtered to this entry's prefix; compare
  // against a fresh readdir to catch any accidental sort by link name.
  const rootNames = await readdir(paths.OFFICIAL_SKILLS_DIR)
  const expected = rootNames.filter((n) => n.startsWith('pool-entry-00-l'))
  assert.ok(expected.length > link.LINK_SCAN_CONCURRENCY, `fixture must exceed the pool ceiling, saw ${expected.length}`)
  assert.deepEqual(entries[0]!.links.map((l) => l.linkName), expected, 'links follow readdir bucket order')
})

/* ------------------------------------------------------------------ */
/* GET /doctor                                                         */
/* ------------------------------------------------------------------ */

test('doctor answers the stable report v1 with external-disabled appended last', async () => {
  const res = await call('/skills-nexus/doctor')
  assert.equal(res.status, 200)
  const report = dataOf<{
    version: number
    checks: Array<{ id: string; issues: unknown[] }>
    summary: Record<string, number>
  }>(res)
  assert.equal(report.version, 1)
  assert.deepEqual(
    report.checks.map((c) => c.id),
    ['manifest', 'roots', 'symlinks', 'orphan-repo', 'orphan-link', 'git-sanity', 'external-disabled'],
  )
  assert.equal(typeof report.summary.errors, 'number')
  assert.equal(typeof report.summary.warnings, 'number')
  assert.equal(envelope(res).hotReload, 'done')
})

/* ------------------------------------------------------------------ */
/* GET /job + POST /job/cancel                                         */
/* ------------------------------------------------------------------ */

test('job status validates the id parameter', async () => {
  const missing = await call('/skills-nexus/job')
  assert.equal(missing.status, 400)
  assert.equal(errorsOf(missing).error, 'missing-field')

  const unknown = await call('/skills-nexus/job', { url: '/skills-nexus/job?id=nope' })
  assert.equal(unknown.status, 404)
})

test('job cancel answers 404 for an unknown id', async () => {
  const res = await call('/skills-nexus/job/cancel', {
    method: 'POST',
    body: JSON.stringify({ id: 'nope' }),
  })
  assert.equal(res.status, 404)
})

/* ------------------------------------------------------------------ */
/* POST /remove                                                        */
/* ------------------------------------------------------------------ */

test('remove requires an explicit confirmation (409 confirm-required)', async () => {
  await seedClone('rm-skill')
  await link.linkSkill('rm-skill', paths.repoDir('rm-skill'))

  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ name: 'rm-skill' }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'confirm-required')
  assert.ok(String(data.question).includes('Remove "rm-skill"'))
  assert.ok(await exists(paths.skillLinkPath('rm-skill')))
})

test('remove rejects a cross-origin request before reading the body (403)', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: JSON.stringify({ name: 'rm-skill', confirm: true }),
  })
  assert.equal(res.status, 403)
  assert.ok(await exists(paths.skillLinkPath('rm-skill')))
})

test('remove rejects non-loopback sockets with 403', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    remoteAddress: '10.0.0.5',
    body: JSON.stringify({ name: 'rm-skill', confirm: true }),
  })
  assert.equal(res.status, 403)
  assert.equal(errorsOf(res).error, 'loopback only')
})

test('remove answers 404 for an unknown name', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ name: 'nope-skill', confirm: true }),
  })
  assert.equal(res.status, 404)
})

test('remove deletes the clone, every attributed link and the registration', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ name: 'rm-skill', confirm: true }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), { name: 'rm-skill', removed: true, links: ['rm-skill'] })
  assert.equal(envelope(res).hotReload, 'pending')

  const after = await manifest.readManifest()
  assert.equal(manifest.findEntry(after, 'rm-skill'), undefined)
  assert.ok(!(await exists(paths.skillLinkPath('rm-skill'))))
  assert.ok(!(await exists(paths.repoDir('rm-skill'))))
})

test('remove without links answers hotReload done (no watcher event)', async () => {
  await seedClone('rm-bare')
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ name: 'rm-bare', confirm: true }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), { name: 'rm-bare', removed: true, links: [] })
  assert.equal(envelope(res).hotReload, 'done')
})

/* ------------------------------------------------------------------ */
/* POST /remove — group mode                                          */
/* ------------------------------------------------------------------ */

test('remove group mode requires confirmation (409)', async () => {
  await seedExternalEntry('rg.skills.alpha', ['rg', 'skills', 'alpha'], join(home, 'rg-alpha'))
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ group: 'rg' }),
  })
  assert.equal(res.status, 409)
  assert.equal(errorsOf(res).error, 'confirm-required')
})

test('remove group mode rejects name+group (400 ambiguous)', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ name: 'x', group: 'rg', confirm: true }),
  })
  // ambiguous check fires before requireConfirm, so 400 not 409
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'ambiguous')
})

test('remove group mode answers 404 for an empty group', async () => {
  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ group: 'nonexistent', confirm: true }),
  })
  assert.equal(res.status, 404)
})

test('remove group mode deletes every matching entry', async () => {
  await seedExternalEntry('rg2.skills.alpha', ['rg2', 'skills', 'alpha'], join(home, 'rg2-alpha'))
  await seedExternalEntry('rg2.skills.beta', ['rg2', 'skills', 'beta'], join(home, 'rg2-beta'))
  await seedExternalEntry('rg2.other.gamma', ['rg2', 'other', 'gamma'], join(home, 'rg2-gamma'))
  await link.linkSkill('rg2.skills.alpha', join(home, 'rg2-alpha'))
  await link.linkSkill('rg2.skills.beta', join(home, 'rg2-beta'))
  await link.linkSkill('rg2.other.gamma', join(home, 'rg2-gamma'))

  const res = await call('/skills-nexus/remove', {
    method: 'POST',
    body: JSON.stringify({ group: 'rg2/skills', confirm: true }),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{ group: string; results: Array<{ name: string; removed: boolean }> }>(res)
  assert.equal(data.group, 'rg2/skills')
  assert.equal(data.results.length, 2)
  const after = await manifest.readManifest()
  assert.ok(manifest.findEntry(after, 'rg2.other.gamma') !== undefined)
  assert.equal(manifest.findEntry(after, 'rg2.skills.alpha'), undefined)
  assert.equal(manifest.findEntry(after, 'rg2.skills.beta'), undefined)
})

/* ------------------------------------------------------------------ */
/* POST /toggle (§6.4 target attribution)                              */
/* ------------------------------------------------------------------ */

test('toggle validates name and enabled', async () => {
  await seedClone('tog-a')
  const noEnabled = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-a' }),
  })
  assert.equal(noEnabled.status, 400)
  assert.equal(errorsOf(noEnabled).data.field, 'enabled')

  const unknown = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'nope-skill', enabled: false }),
  })
  assert.equal(unknown.status, 404)
})

test('toggle disable removes every link attributed by target', async () => {
  const dir = paths.repoDir('tog-a')
  // A second link with a name that is NOT the entry name — attribution is by
  // readlink target, so disable must remove both.
  await link.linkSkill('tog-a', dir)
  await link.linkSkill('tog-a-alias', dir)

  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-a', enabled: false }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), { name: 'tog-a', enabled: false, links: [] })
  assert.equal(envelope(res).hotReload, 'pending')
  assert.ok(!(await exists(paths.skillLinkPath('tog-a'))))
  assert.ok(!(await exists(paths.skillLinkPath('tog-a-alias'))))
})

test('toggle enable rebuilds only the missing links', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-a', enabled: true }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), {
    name: 'tog-a',
    enabled: true,
    links: [{ linkName: 'tog-a', enabled: true }],
  })
  assert.equal(envelope(res).hotReload, 'pending')
  assert.ok(await exists(paths.skillLinkPath('tog-a')))
  // The alias link was not resurrected — enable fills in missing links only.
  assert.ok(!(await exists(paths.skillLinkPath('tog-a-alias'))))
})

test('toggle enable refuses a real directory collision with 409', async () => {
  await seedClone('tog-col')
  const colliding = paths.skillLinkPath('tog-col')
  await mkdir(colliding, { recursive: true })
  try {
    const res = await call('/skills-nexus/toggle', {
      method: 'POST',
      body: JSON.stringify({ name: 'tog-col', enabled: true }),
    })
    assert.equal(res.status, 409)
    const { error, data } = errorsOf(res)
    assert.equal(error, 'collision')
    assert.equal(data.name, 'tog-col')
  } finally {
    await rm(colliding, { recursive: true, force: true })
  }
})

test('a no-op disable (no links to remove) answers hotReload done', async () => {
  await seedClone('tog-bare')
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-bare', enabled: false }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), { name: 'tog-bare', enabled: false, links: [] })
  assert.equal(envelope(res).hotReload, 'done')
})

test('a no-op enable (links already present) answers hotReload done', async () => {
  await seedClone('tog-keep')
  await link.linkSkill('tog-keep', paths.repoDir('tog-keep'))
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-keep', enabled: true }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(dataOf(res), {
    name: 'tog-keep',
    enabled: true,
    links: [{ linkName: 'tog-keep', enabled: true }],
  })
  assert.equal(envelope(res).hotReload, 'done')
})

/* ------------------------------------------------------------------ */
/* POST /toggle — per-skill mode (issue #25 exclusion intent)          */
/* ------------------------------------------------------------------ */

/** Like seedClone, but the clone yields one flat skill per given name. */
async function seedMultiClone(name: string, skillNames: string[]): Promise<string> {
  await manifest.addEntry({
    name,
    url: `github:owner/${name}`,
    gitUrl: `https://github.com/owner/${name}.git`,
    ref: 'main',
    path: name,
    addedAt: new Date().toISOString(),
  })
  const dir = paths.repoDir(name)
  await mkdir(dir, { recursive: true })
  for (const n of skillNames) {
    await writeFile(join(dir, `skill-${n}.md`), skillMd(`skill-${n}`), 'utf8')
  }
  return dir
}

test('toggle skill disable removes one link and records the exclusion', async () => {
  const dir = await seedMultiClone('tog-multi', ['m-one', 'm-two'])
  await link.linkSkill('skill-m-one', dir)
  await link.linkSkill('skill-m-two', dir)

  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false, skill: 'skill-m-one' }),
  })
  assert.equal(res.status, 200)
  // The entry stays enabled — its other link is still up.
  assert.deepEqual(dataOf(res), {
    name: 'tog-multi',
    enabled: true,
    links: [{ linkName: 'skill-m-two', enabled: true }],
  })
  assert.equal(envelope(res).hotReload, 'pending')
  assert.ok(!(await exists(paths.skillLinkPath('skill-m-one'))))
  assert.ok(await exists(paths.skillLinkPath('skill-m-two')))
  const entry = manifest.findEntry(await manifest.readManifest(), 'tog-multi')!
  assert.deepEqual(entry.excluded, ['skill-m-one'])
})

test('whole-entry enable after a per-skill exclusion does not resurrect it', async () => {
  const off = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false }),
  })
  assert.equal(off.status, 200)
  const on = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: true }),
  })
  assert.equal(on.status, 200)
  assert.deepEqual(dataOf(on), {
    name: 'tog-multi',
    enabled: true,
    links: [{ linkName: 'skill-m-two', enabled: true }],
  })
  assert.ok(!(await exists(paths.skillLinkPath('skill-m-one'))))
})

test('toggle skill enable lifts the exclusion and restores the link', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: true, skill: 'skill-m-one' }),
  })
  assert.equal(res.status, 200)
  assert.equal(envelope(res).hotReload, 'pending')
  assert.ok(await exists(paths.skillLinkPath('skill-m-one')))
  const entry = manifest.findEntry(await manifest.readManifest(), 'tog-multi')!
  assert.equal(entry.excluded, undefined)
})

test('an intent-only skill enable answers hotReload done and keeps links off', async () => {
  // Exclude one skill while the entry is on, then switch the whole entry off.
  await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false, skill: 'skill-m-one' }),
  })
  await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false }),
  })
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: true, skill: 'skill-m-one' }),
  })
  assert.equal(res.status, 200)
  // No link was built — the entry is off — so the watcher stays silent (§11).
  assert.equal(envelope(res).hotReload, 'done')
  assert.deepEqual(dataOf(res), { name: 'tog-multi', enabled: false, links: [] })
  assert.ok(!(await exists(paths.skillLinkPath('skill-m-one'))))

  // The next whole-entry enable builds both links: the intent was recorded.
  const on = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: true }),
  })
  assert.equal(on.status, 200)
  assert.ok(await exists(paths.skillLinkPath('skill-m-one')))
  assert.ok(await exists(paths.skillLinkPath('skill-m-two')))
})

test('toggle skill on a single-skill entry is a 400 single-skill', async () => {
  await seedClone('tog-solo')
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-solo', enabled: false, skill: 'tog-solo' }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'single-skill')
})

test('toggle skill with an unknown skill name is a 404 carrying the skill', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false, skill: 'nope' }),
  })
  assert.equal(res.status, 404)
  assert.equal(errorsOf(res).data.name, 'tog-multi')
  assert.equal(errorsOf(res).data.skill, 'nope')
})

test('toggle rejects skill together with group (400 ambiguous)', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'tog-multi', enabled: false, skill: 'skill-m-one', group: 'g' }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'ambiguous')
})

/* ------------------------------------------------------------------ */
/* POST /toggle — group mode (trae-cn link channel)                    */
/* ------------------------------------------------------------------ */

/** Seed an external entry with groupPath for toggle group tests. */
async function seedExternalEntry(
  name: string,
  groupPath: string[],
  externalDir: string,
): Promise<void> {
  await manifest.addEntry({
    name,
    url: `trae-cn:${groupPath.slice(1).join('/')}`,
    gitUrl: '',
    ref: '',
    ownership: 'external',
    path: externalDir,
    addedAt: new Date().toISOString(),
    externalDir,
    groupPath,
  })
}

test('toggle group mode disables all matching entries', async () => {
  // Seed entries with groupPath.
  await seedExternalEntry('grp.skills.alpha', ['grp', 'skills', 'alpha'], join(home, 'grp-alpha'))
  await seedExternalEntry('grp.skills.beta', ['grp', 'skills', 'beta'], join(home, 'grp-beta'))
  await seedExternalEntry('other.skills.gamma', ['other', 'skills', 'gamma'], join(home, 'other-gamma'))

  // Enable them first by creating symlinks.
  await link.linkSkill('grp.skills.alpha', join(home, 'grp-alpha'))
  await link.linkSkill('grp.skills.beta', join(home, 'grp-beta'))
  await link.linkSkill('other.skills.gamma', join(home, 'other-gamma'))

  // Disable the 'grp' group.
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ group: 'grp', enabled: false }),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{ group: string; results: Array<{ name: string; enabled: boolean; changed: boolean }> }>(res)
  assert.equal(data.group, 'grp')
  assert.equal(data.results.length, 2)
  assert.equal(data.results.every((r) => r.enabled === false), true)

  // The 'other' entry should still be enabled.
  assert.ok(await exists(paths.skillLinkPath('other.skills.gamma')))
})

test('toggle group mode returns 404 when no entries match', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ group: 'nonexistent', enabled: false }),
  })
  assert.equal(res.status, 404)
})

test('toggle group mode rejects both name and group (400)', async () => {
  const res = await call('/skills-nexus/toggle', {
    method: 'POST',
    body: JSON.stringify({ name: 'grp.skills.alpha', group: 'grp', enabled: false }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'ambiguous')
})

test('toggle group mode matches whole path segments, not a string prefix', async () => {
  // 'trae-cn/skill' must NOT match entries under 'trae-cn/skills/*'. The old
  // joined-string `startsWith` compared past the segment boundary, so a prefix
  // missing its final 's' swept up the whole 'trae-cn/skills' family. The route
  // now uses the same segment-exact rule as the CLI's `toggle --group`.
  await seedExternalEntry('seg.skills.alpha', ['trae-cn', 'skills', 'alpha'], join(home, 'seg-alpha'))
  try {
    const miss = await call('/skills-nexus/toggle', {
      method: 'POST',
      body: JSON.stringify({ group: 'trae-cn/skill', enabled: false }),
    })
    assert.equal(miss.status, 404, 'a partial segment must not match')

    const hit = await call('/skills-nexus/toggle', {
      method: 'POST',
      body: JSON.stringify({ group: 'trae-cn/skills', enabled: false }),
    })
    assert.equal(hit.status, 200)
    const data = dataOf<{ results: Array<{ name: string }> }>(hit)
    assert.deepEqual(data.results.map((r) => r.name), ['seg.skills.alpha'])
  } finally {
    await manifest.removeEntry('seg.skills.alpha')
  }
})

/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* POST /add (pre-flight only, plus one local-clone happy path)        */
/* ------------------------------------------------------------------ */

test('add requires a url field (400)', async () => {
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).data.field, 'url')
})

test('add rejects a duplicate registration before any clone (409 already-registered)', async () => {
  await seedClone('dup-skill')
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({ url: 'github:owner/dup-skill' }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'already-registered')
  assert.equal(data.name, 'dup-skill')
})

test('add recomputes the entry name from an explicit name field', async () => {
  // The preflight 409 pins the recompute: under the old chain the repo slug
  // 'some-repo' would be the name and no entry would collide.
  await seedClone('custom-name')
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({ url: 'github:owner/some-repo', name: 'custom-name' }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'already-registered')
  assert.equal(data.name, 'custom-name')
})

test('add: two sources sharing one explicit name collide on the name (409)', async () => {
  // The clone path stays repo-based, so the two paths differ — this 409 is
  // decided by the shared name: a second source must not register a second
  // entry (and therefore a second link name) behind the same override.
  await seedClone('shared-name', { path: 'first-repo-tools' })
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({
      url: 'github:owner/second-repo',
      subdir: 'skills/tools',
      name: 'shared-name',
    }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'already-registered')
  assert.equal(data.name, 'shared-name')
})

test('add: a path conflict carries the actual occupant in data.occupant (409)', async () => {
  // Same repo+subdir registered under a name override: the requested name
  // has no entry, so the payload must expose who actually holds the path.
  await seedClone('occupant-name', { path: 'some-repo' })
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({ url: 'github:owner/some-repo' }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'already-registered')
  assert.equal(data.name, 'some-repo')
  assert.equal(data.occupant, 'occupant-name')
})

test('add rejects a skills-root collision with 409', async () => {
  const colliding = paths.skillLinkPath('col-skill')
  await mkdir(colliding, { recursive: true })
  try {
    const res = await call('/skills-nexus/add', {
      method: 'POST',
      body: JSON.stringify({ url: 'github:owner/col-skill' }),
    })
    assert.equal(res.status, 409)
    const { error, data } = errorsOf(res)
    assert.equal(error, 'collision')
    assert.equal(data.name, 'col-skill')
  } finally {
    await rm(colliding, { recursive: true, force: true })
  }
})

test('add rejects a cross-origin request with 403', async () => {
  const res = await call('/skills-nexus/add', {
    method: 'POST',
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: JSON.stringify({ url: 'github:owner/x' }),
  })
  assert.equal(res.status, 403)
})

test('an accepted add reports its clone stage on the job record (no spinner bytes)', async () => {
  // The install phase is the shared core (§10.1) and its progress indicator is
  // the caller's `io.spin`; a polled job record must receive the stage, never
  // the CLI's `\r`-animated spinner. This is the one case that runs the job to
  // completion, so it is also the closest thing to an end-to-end install here —
  // a local `file://` repo, so nothing touches the network.
  const src = join(home, 'src-api-add')
  await mkdir(src, { recursive: true })
  const git = (args: string[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      execFile('git', args, { cwd: src }, (err) => (err ? reject(err) : resolve(undefined)))
    })
  await git(['init'])
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await git(['config', 'user.email', 'test@example.com'])
  await git(['config', 'user.name', 'Nexus Test'])
  await writeFile(join(src, 'SKILL.md'), skillMd('src-api-add'), 'utf8')
  await git(['add', '.'])
  await git(['commit', '-m', 'skill'])

  const accepted = await call('/skills-nexus/add', {
    method: 'POST',
    body: JSON.stringify({ url: 'file:///' + src.replaceAll('\\', '/') }),
  })
  assert.equal(accepted.status, 202)
  const { jobId } = dataOf<{ jobId: string }>(accepted)
  const job = await waitForJob(jobId)

  assert.equal(job.status, 'done', job.error ?? '')
  // The stage the pre-unification mirror set, preserved through the seam.
  assert.equal(job.stage, 'cloning')
  assert.equal(job.detail, 'main')
  assert.ok(job.output.some((l) => l.startsWith('Cloning ')), 'the clone line is recorded')
  for (const line of job.output) {
    assert.doesNotMatch(line, /[\r\x1b]/, 'no spinner control bytes in a polled record')
  }
})

/* ------------------------------------------------------------------ */
/* POST /update                                                        */
/* ------------------------------------------------------------------ */

test('update requires confirmation and an existing entry (409/404)', async () => {
  await seedClone('up-git')
  const noConfirm = await call('/skills-nexus/update', {
    method: 'POST',
    body: JSON.stringify({ name: 'up-git' }),
  })
  assert.equal(noConfirm.status, 409)
  assert.equal(errorsOf(noConfirm).error, 'confirm-required')

  const unknown = await call('/skills-nexus/update', {
    method: 'POST',
    body: JSON.stringify({ name: 'nope-update', confirm: true }),
  })
  assert.equal(unknown.status, 404)
})

test('update refuses an entry with no git source with 400 not-a-git-clone', async () => {
  await seedClone('up-snapshot', { gitUrl: '', ref: '' })
  const res = await call('/skills-nexus/update', {
    method: 'POST',
    body: JSON.stringify({ name: 'up-snapshot', confirm: true }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'not-a-git-clone')
})

test('update answers 409 busy while the skill flight is held', async () => {
  await seedClone('busy-skill')
  const release = locks.tryClaimSkillFlight('busy-skill')
  assert.ok(release, 'flight slot is free before the test')
  try {
    const res = await call('/skills-nexus/update', {
      method: 'POST',
      body: JSON.stringify({ name: 'busy-skill', confirm: true }),
    })
    assert.equal(res.status, 409)
    const { error, data } = errorsOf(res)
    assert.equal(error, 'busy')
    assert.equal(data.name, 'busy-skill')
  } finally {
    release()
  }
  await flush()
  const again = locks.tryClaimSkillFlight('busy-skill')
  assert.ok(again, 'the flight slot was released')
  again()
})

test('update answers 409 locked while the lock file is held', async () => {
  await seedClone('locked-skill')
  const held = await locks.acquireSkillFileLock('locked-skill')
  try {
    const res = await call('/skills-nexus/update', {
      method: 'POST',
      body: JSON.stringify({ name: 'locked-skill', confirm: true }),
    })
    assert.equal(res.status, 409)
    const { error, data } = errorsOf(res)
    assert.equal(error, 'locked')
    const lock = data.lock as { pid: number; startedAt: string }
    assert.equal(lock.pid, process.pid)
  } finally {
    await held.release()
  }
  // The acceptance path claimed the flight before the lock failed — the
  // failure must have released it again.
  await flush()
  const again = locks.tryClaimSkillFlight('locked-skill')
  assert.ok(again, 'the flight slot was released after the lock failure')
  again()
})

/* ------------------------------------------------------------------ */
/* POST /switch-version                                                */
/* ------------------------------------------------------------------ */

test('switch-version validates ref and refType (400)', async () => {
  const noRef = await call('/skills-nexus/switch-version', {
    method: 'POST',
    body: JSON.stringify({ name: 'x' }),
  })
  assert.equal(noRef.status, 400)
  assert.equal(errorsOf(noRef).data.field, 'ref')

  const badType = await call('/skills-nexus/switch-version', {
    method: 'POST',
    body: JSON.stringify({ name: 'x', ref: 'v1.0.0', refType: 'weird' }),
  })
  assert.equal(badType.status, 400)
  assert.equal(errorsOf(badType).error, 'invalid-ref-type')
})

test('switch-version requires confirmation and refuses source-less entries (409/400)', async () => {
  const noConfirm = await call('/skills-nexus/switch-version', {
    method: 'POST',
    body: JSON.stringify({ name: 'x', ref: 'v1.0.0' }),
  })
  assert.equal(noConfirm.status, 409)
  assert.equal(errorsOf(noConfirm).error, 'confirm-required')

  // `up-snapshot` was registered without a remote by the update test above.
  const sourceLess = await call('/skills-nexus/switch-version', {
    method: 'POST',
    body: JSON.stringify({ name: 'up-snapshot', ref: 'v1.0.0', confirm: true }),
  })
  assert.equal(sourceLess.status, 400)
  assert.equal(errorsOf(sourceLess).error, 'not-a-git-clone')
})

/* ------------------------------------------------------------------ */
/* POST /check-updates                                                 */
/* ------------------------------------------------------------------ */

test('check-updates rejects a cross-origin request before any network (403)', async () => {
  const res = await call('/skills-nexus/check-updates', {
    method: 'POST',
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 403)
  assert.equal(errorsOf(res).error, 'untrusted origin')
})

/* ------------------------------------------------------------------ */
/* POST /add-zip — retired                                             */
/* ------------------------------------------------------------------ */

test('the add-zip route is gone: zip is not an installation method any more', () => {
  // §8 phase 3: the route, its hand-written multipart reader and the
  // `installFromZip` orchestration behind it were deleted together. Pinned as
  // an absence so a later refactor cannot quietly bring the upload path back;
  // the panel row it occupied is where `import` lives now (§10.3).
  assert.equal(
    table.some((s) => s.path === '/skills-nexus/add-zip'),
    false,
    'no route may answer /skills-nexus/add-zip',
  )
  // The package channel took that row over with exactly two routes (import and
  // the adopt action), export adds one more, the link channel adds one, the
  // project scope adds four (list/link/remove/toggle), and the workspace panel
  // adds seven (list/skills/toggle plus workspace/project{,/link,/toggle,/remove})
  // — so the table is 11 + 2 + 1 + 1 + 4 + 7.
  // The upload path itself is a raw body, not a restored multipart endpoint.
  assert.equal(table.length, 26, 'the §7.1 table plus import/adopt/export/link/project/workspace')
  assert.deepEqual(
    table.filter((s) => s.path.startsWith('/skills-nexus/import')).map((s) => s.path),
    ['/skills-nexus/import'],
  )
  assert.ok(table.some((s) => s.path === '/skills-nexus/adopt'))
})

/* ------------------------------------------------------------------ */
/* POST /import — the package channel (§10.3)                          */
/* ------------------------------------------------------------------ */

/** A minimal bare package: one skill at the root, no `nexus-package.json`. */
function barePackage(skillName: string): Buffer {
  return codec.createZip([
    { name: 'SKILL.md', data: Buffer.from(skillMd(skillName), 'utf8') },
  ])
}

/** A labelled package: `nexus-package.json` (§5) + the payload it describes. */
function labelledPackage(entryName: string, gitUrl: string, commit = ''): Buffer {
  const label = {
    schema: 'dsh-skills-nexus/package',
    version: 1,
    exportedAt: '2026-10-02T00:00:00.000Z',
    generator: 'dsh-skills-nexus@test',
    skipped: [],
    entries: [
      {
        name: entryName,
        url: gitUrl,
        gitUrl,
        ref: 'main',
        commit,
        enabled: true,
        skills: [{ name: entryName, description: 'demo', root: `${entryName}`, links: [entryName] }],
      },
    ],
  }
  return codec.createZip([
    { name: 'nexus-package.json', data: Buffer.from(JSON.stringify(label), 'utf8') },
    { name: `skills/${entryName}/SKILL.md`, data: Buffer.from(skillMd(entryName), 'utf8') },
  ])
}

test('import requires the package bytes (400 missing-field)', async () => {
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    url: '/skills-nexus/import?dryRun=true',
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'missing-field')
  assert.equal(errorsOf(res).data.field, 'package')
})

test('import rejects a cross-origin request before reading the body (403)', async () => {
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    url: '/skills-nexus/import?dryRun=true',
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: barePackage('x'),
  })
  assert.equal(res.status, 403)
  assert.equal(errorsOf(res).error, 'untrusted origin')
})

test('import dry-run answers the plan synchronously and changes nothing', async () => {
  await clearEntries()
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    // `noNetCheck` keeps the verdict deterministic (and offline): a bare
    // package has no label to probe anyway, but the flag pins the reason.
    url: '/skills-nexus/import?dryRun=true&noNetCheck=true',
    headers: { 'x-nexus-filename': 'third-party.ZIP' },
    body: barePackage('api-import-bare'),
  })
  assert.equal(res.status, 200)
  const { plan } = dataOf<{ plan: ImportPlanView }>(res)
  assert.equal(plan.labelled, false)
  assert.equal(plan.entries.length, 1)
  // A bare package names its entry after the uploaded file — so the filename
  // travels outside the body and reaches the plan intact (§10.2's `package:`
  // line is the name the user recognises), only sanitized into kebab-case.
  assert.equal(plan.entries[0]!.name, 'third-party')
  assert.match(plan.source, /third-party\.ZIP$/)
  // §10.2 verdict: no label at all → snapshot, and never "unreachable" (there
  // is no url to have failed to reach).
  assert.equal(plan.entries[0]!.decision.kind, 'snapshot')
  assert.equal(plan.entries[0]!.decision.reason, 'no-source')

  // The preview must not have registered anything, and the temporary upload
  // must be gone — a dry run leaves no server-side state at all.
  assert.deepEqual((await manifest.readManifest()).skills, [])
  const uploaded = (await readdir(paths.NEXUS_HOME)).filter((f) => f.startsWith('upload-'))
  assert.deepEqual(uploaded, [])
  // …and it never took the per-entry flight, so a following operation can.
  const release = locks.tryClaimSkillFlight('third-party')
  assert.ok(release, 'the dry run released (never took) the flight slot')
  release()
})

test('import dry-run reports a labelled package as not-checked, never unreachable', async () => {
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    // The label records a remote; `--no-net-check` (offline mode) must report
    // "not checked", not a verdict it never obtained (§10.2).
    url: '/skills-nexus/import?dryRun=true&noNetCheck=true',
    headers: { 'x-nexus-filename': 'labelled.zip' },
    body: labelledPackage('api-import-labelled', 'github:owner/api-import-labelled'),
  })
  assert.equal(res.status, 200)
  const { plan } = dataOf<{ plan: ImportPlanView }>(res)
  assert.equal(plan.labelled, true)
  assert.equal(plan.entries.length, 1)
  assert.equal(plan.entries[0]!.name, 'api-import-labelled')
  assert.equal(plan.entries[0]!.decision.kind, 'snapshot')
  assert.equal(plan.entries[0]!.decision.reason, 'not-checked')
  assert.deepEqual((await manifest.readManifest()).skills, [])
})

test('import dry-run with locked answers git-locked when the label carries a commit SHA', async () => {
  const sha = 'a'.repeat(40)
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    url: '/skills-nexus/import?dryRun=true&locked=true',
    headers: { 'x-nexus-filename': 'locked-pkg.zip' },
    body: labelledPackage('api-locked-entry', 'github:owner/api-locked-entry', sha),
  })
  assert.equal(res.status, 200)
  const { plan } = dataOf<{ plan: ImportPlanView }>(res)
  assert.equal(plan.labelled, true)
  assert.equal(plan.entries.length, 1)
  assert.equal(plan.entries[0]!.name, 'api-locked-entry')
  assert.equal(plan.entries[0]!.decision.kind, 'git-locked')
  // The locked path skips network probing entirely — offline-safe by design.
  assert.deepEqual((await manifest.readManifest()).skills, [])
})

test('import refused a run without confirm (409) and registers nothing', async () => {
  const res = await call('/skills-nexus/import', {
    method: 'POST',
    url: '/skills-nexus/import?noNetCheck=true',
    headers: { 'x-nexus-filename': 'unconfirmed.zip' },
    body: barePackage('api-import-noconfirm'),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'confirm-required')
  assert.match(String(data.question), /Import the package "unconfirmed\.zip"/)
  assert.deepEqual((await manifest.readManifest()).skills, [])})

test('import with confirm lands the package as a snapshot (202 + job)', async () => {
  await clearEntries()
  const accepted = await call('/skills-nexus/import', {
    method: 'POST',
    url: '/skills-nexus/import?confirm=true&noNetCheck=true',
    headers: { 'x-nexus-filename': 'api-import-snap.zip' },
    body: barePackage('api-import-snap'),
  })
  assert.equal(accepted.status, 202)
  const { jobId } = dataOf<{ jobId: string }>(accepted)
  const job = await waitForJob(jobId)

  assert.equal(job.status, 'done', job.error ?? '')
  assert.equal(job.kind, 'import')
  // A package without a label names its entry after the file (peel-scan rule),
  // so the uploaded basename has to survive staging.
  const entry = manifest.findEntry(await manifest.readManifest(), 'api-import-snap')
  assert.ok(entry, 'the entry was registered under the package name')
  // No label → snapshot: no git source to update from (§10.2).
  assert.equal(manifest.hasGitSource(entry), false)
  assert.ok(await exists(paths.repoDir('api-import-snap')))
  assert.equal(await link.isLinked('api-import-snap'), true)
  // A job that registers and links wakes the host watcher.
  assert.ok(job.output.some((l) => l.includes('api-import-snap')))
  const uploaded = (await readdir(paths.NEXUS_HOME)).filter((f) => f.startsWith('upload-'))
  assert.deepEqual(uploaded, [], 'the uploaded temporary directory was cleaned up')
})

/* ------------------------------------------------------------------ */
/* POST /adopt — attach a source to a snapshot (§10.3)                 */
/* ------------------------------------------------------------------ */

test('adopt validates name and url before anything else (400)', async () => {
  const noName = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ url: 'github:owner/x' }),
  })
  assert.equal(noName.status, 400)
  assert.equal(errorsOf(noName).data.field, 'name')

  const noUrl = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ name: 'x' }),
  })
  assert.equal(noUrl.status, 400)
  assert.equal(errorsOf(noUrl).data.field, 'url')
})

test('adopt rejects a cross-origin request (403)', async () => {
  const res = await call('/skills-nexus/adopt', {
    method: 'POST',
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: JSON.stringify({ name: 'x', url: 'github:owner/x', confirm: true }),
  })
  assert.equal(res.status, 403)
})

test('adopt answers 404 for an unknown entry and 409 without confirmation', async () => {
  await seedClone('ad-snapshot', { gitUrl: '', ref: '' })
  const unknown = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ name: 'nope-adopt', url: 'github:owner/x', confirm: true }),
  })
  assert.equal(unknown.status, 404)
  assert.equal(errorsOf(unknown).error, 'not-found')

  const noConfirm = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ name: 'ad-snapshot', url: 'github:owner/x' }),
  })
  assert.equal(noConfirm.status, 409)
  assert.equal(errorsOf(noConfirm).error, 'confirm-required')
})

test('adopt refuses an external entry with 409 external-entry', async () => {
  await seedClone('ad-external', { gitUrl: '', ref: '', ownership: 'external' })
  const res = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ name: 'ad-external', url: 'github:owner/x', confirm: true }),
  })
  assert.equal(res.status, 409)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'external-entry')
  // §2.1: nexus must not touch a directory the user owns — the message says so
  // and the clone directory is still exactly where it was.
  assert.match(String(data.message), /directory you own/)
  assert.ok(await exists(paths.repoDir('ad-external')))
})

test('adopt maps a bad url to 400 invalid-url before any clone', async () => {
  await seedClone('ad-badurl', { gitUrl: '', ref: '' })
  const res = await call('/skills-nexus/adopt', {
    method: 'POST',
    body: JSON.stringify({ name: 'ad-badurl', url: 'ext::sh -c echo', confirm: true }),
  })
  // `ext::` is Git's remote-ext transport — the core refuses it as an unsafe
  // spec, and the route decides that *before* the 202 (a job error would only
  // reach the client as an untyped message).
  assert.equal(res.status, 400)
  const { error, data } = errorsOf(res)
  assert.equal(error, 'invalid-url')
  assert.match(String(data.message), /Invalid repo spec/)
})

/* ------------------------------------------------------------------ */
/* Job channel (registry-level determinism for cancel / confirm)       */
/* ------------------------------------------------------------------ */

test('a cancelled job stops at the next io boundary (status cancelled)', async () => {
  const job = jobs.createJob('update', 'job-cancel-skill')
  jobs.requestCancel(job.id)
  let released = 0
  jobs.runJob(
    job,
    async () => {
      released++
    },
    async (io) => {
      io.progress('working')
    },
  )

  const settled = await waitForJob(job.id)
  assert.equal(settled.status, 'cancelled')
  assert.ok(settled.endedAt)
  assert.equal(released, 1)
})

test('a confirm inside a job surfaces as a needs-confirm error', async () => {
  const job = jobs.createJob('add', 'job-confirm-skill')
  jobs.runJob(
    job,
    async () => undefined,
    async (io) => {
      await io.confirm('Proceed?', false)
    },
  )

  const settled = await waitForJob(job.id)
  assert.equal(settled.status, 'error')
  assert.equal(settled.error, 'confirmation required: Proceed?')
})

test('the job release callback runs exactly once after a failure', async () => {
  const job = jobs.createJob('switch-version', 'job-fail-skill')
  let released = 0
  jobs.runJob(
    job,
    async () => {
      released++
    },
    async () => {
      throw new Error('boom')
    },
  )

  const settled = await waitForJob(job.id)
  assert.equal(settled.status, 'error')
  assert.equal(settled.error, 'boom')
  assert.equal(released, 1)
})

/* ------------------------------------------------------------------ */
/* POST /export                                                         */
/* ------------------------------------------------------------------ */

test('export rejects GET (405)', async () => {
  const res = await call('/skills-nexus/export')
  assert.equal(res.status, 405)
})

test('export rejects cross-origin (403)', async () => {
  const res = await call('/skills-nexus/export', {
    method: 'POST',
    headers: { origin: 'https://evil.com' },
    body: JSON.stringify({ all: true }),
  })
  assert.equal(res.status, 403)
})

test('export rejects non-loopback (403)', async () => {
  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ all: true }),
    remoteAddress: '192.168.1.2',
  })
  assert.equal(res.status, 403)
})

test('export all with an empty manifest answers 400 export-failed', async () => {
  await clearEntries()
  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ all: true }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'export-failed')
})

test('export all packages managed entries into a zip under exports/', async () => {
  await clearEntries()
  await seedClone('exp-a')
  await seedClone('exp-b')

  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ all: true }),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{ out: string; format: string; entries: number; files: number; skipped: unknown[] }>(res)
  assert.equal(data.entries, 2)
  assert.equal(data.files, 2) // one SKILL.md per entry
  assert.equal(data.format, 'zip')
  assert.match(data.out, /nexus-export-\d{8}\.zip$/)
  assert.ok(await exists(data.out), 'zip file exists on disk')
  assert.equal(data.skipped.length, 0)
})

test('export all skips external entries and records them in skipped', async () => {
  await clearEntries()
  await seedClone('exp-git')
  // external: link-only, marked by ownership — the exporter must not copy it.
  await manifest.addEntry({
    name: 'exp-ext',
    url: '/home/user/custom',
    gitUrl: '',
    ref: '',
    path: '',
    ownership: 'external',
    addedAt: new Date().toISOString(),
  })

  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ all: true }),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{ entries: number; skipped: Array<{ name: string; reason: string }> }>(res)
  assert.equal(data.entries, 1)
  assert.equal(data.skipped.length, 1)
  assert.equal(data.skipped[0]?.name, 'exp-ext')
  assert.match(data.skipped[0]?.reason ?? '', /external/)
})

test('export by name rejects an unknown skill', async () => {
  await clearEntries()
  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ names: ['no-such-skill'] }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'export-failed')
})

test('export by name writes a single-entry zip', async () => {
  await clearEntries()
  await seedClone('exp-single')
  const res = await call('/skills-nexus/export', {
    method: 'POST',
    body: JSON.stringify({ names: ['exp-single'] }),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{ out: string; entries: number; files: number }>(res)
  assert.equal(data.entries, 1)
  assert.equal(data.files, 1)
  assert.match(data.out, /exp-single\.zip$/)
  assert.ok(await exists(data.out))
})

/* ------------------------------------------------------------------ */
/* Link route                                                          */
/* ------------------------------------------------------------------ */

test('link preview returns plan without creating entries', async () => {
  await clearEntries()
  const traeCnDir = await mkdtemp(join(tmpdir(), 'nexus-api-link-'))
  try {
    // Seed a trae-cn-like skill directory.
    const skillDir = join(traeCnDir, 'skills', 'test-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), skillMd('test-skill'))

    const res = await call('/skills-nexus/link', {
      method: 'POST',
      body: JSON.stringify({ source: 'trae-cn', traeCnDir }),
    })
    assert.equal(res.status, 200)
    const data = dataOf<{ plan: { source: string; entries: Array<{ name: string }>; conflicts: string[] } }>(res)
    assert.equal(data.plan.source, 'trae-cn')
    assert.equal(data.plan.entries.length, 1)
    assert.equal(data.plan.entries[0]?.name, 'trae-cn.skills.test-skill')
    assert.equal(data.plan.conflicts.length, 0)

    // Verify no entry was created.
    const m = await manifest.readManifest()
    assert.equal(m.skills.length, 0)
  } finally {
    await rm(traeCnDir, { recursive: true, force: true })
  }
})

test('link with confirm creates entries and symlinks', async () => {
  await clearEntries()
  const traeCnDir = await mkdtemp(join(tmpdir(), 'nexus-api-link-'))
  try {
    const skillDir = join(traeCnDir, 'skills', 'confirm-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), skillMd('confirm-skill'))

    const res = await call('/skills-nexus/link', {
      method: 'POST',
      body: JSON.stringify({ source: 'trae-cn', traeCnDir, confirm: true }),
    })
    assert.equal(res.status, 202)
    const data = dataOf<{ jobId: string }>(res)
    assert.ok(data.jobId)

    // Wait for the job to complete.
    const job = await waitForJob(data.jobId)
    assert.equal(job.status, 'done')

    // Verify the entry was created.
    const m = await manifest.readManifest()
    const entry = m.skills.find((s) => s.name === 'trae-cn.skills.confirm-skill')
    assert.ok(entry, 'entry not created')
    assert.equal(entry.ownership, 'external')
    assert.equal(entry.externalDir, skillDir)
  } finally {
    await rm(traeCnDir, { recursive: true, force: true })
  }
})

for (const source of ['trae', 'trae-cn']) {
  test(`link ${source} previews and executes sourceDir ahead of the legacy alias`, async (t) => {
    await clearEntries()
    const sourceDir = await mkdtemp(join(tmpdir(), 'nexus-api-link-source-'))
    t.after(() => removeTree(sourceDir))
    const skillDir = join(sourceDir, 'skills', 'source-override')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), skillMd('source-override'))
    const name = `${source}.skills.source-override`
    const body = { source, sourceDir, traeCnDir: join(sourceDir, 'missing-alias') }
    const preview = await call('/skills-nexus/link', {
      method: 'POST', body: JSON.stringify(body),
    })
    assert.equal(preview.status, 200)
    const { plan } = dataOf<{
      plan: { source: string; entries: Array<{ name: string; externalDir: string }>; conflicts: string[] }
    }>(preview)
    assert.equal(plan.source, source)
    assert.equal(plan.entries.length, 1)
    assert.equal(plan.entries[0]!.name, name)
    assert.equal(plan.entries[0]!.externalDir, skillDir)
    assert.deepEqual(plan.conflicts, [])
    assert.equal((await manifest.readManifest()).skills.length, 0)
    assert.equal(await exists(paths.skillLinkPath(name)), false)

    const execute = await call('/skills-nexus/link', {
      method: 'POST', body: JSON.stringify({ ...body, confirm: true }),
    })
    assert.equal(execute.status, 202)
    const job = await waitForJob(dataOf<{ jobId: string }>(execute).jobId)
    assert.equal(job.status, 'done', job.error)
    const entries = (await manifest.readManifest()).skills
    assert.equal(entries.length, 1)
    assert.equal(entries[0]!.name, name)
    assert.equal(entries[0]!.ownership, 'external')
    assert.equal(entries[0]!.externalDir, skillDir)
    assert.equal(entries[0]!.url, `${source}:skills/source-override`)
    assert.equal(await realpath(paths.skillLinkPath(name)), await realpath(skillDir))
  })
}

test('link missing sourceDir never falls back to the valid alias or writes state', async (t) => {
  await clearEntries()
  const root = await mkdtemp(join(tmpdir(), 'nexus-api-link-missing-'))
  t.after(() => removeTree(root))
  const res = await call('/skills-nexus/link', {
    method: 'POST',
    body: JSON.stringify({ source: 'trae', sourceDir: join(root, 'missing'), traeCnDir: root }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'not-found')
  assert.match(String(errorsOf(res).data.message), /--source-dir.*TRAE_DIR/)
  assert.equal((await manifest.readManifest()).skills.length, 0)
})

test('link rejects unknown source', async () => {
  await clearEntries()
  const res = await call('/skills-nexus/link', {
    method: 'POST',
    body: JSON.stringify({ source: 'unknown-source' }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'resolve-failed')
})
/* ------------------------------------------------------------------ */
/* Project scope routes                                                */
/* ------------------------------------------------------------------ */

/** A project with a `.git` marker and one source skill directory. */
async function projectFixture(
  name: string,
  skillName: string,
): Promise<{ root: string; source: string }> {
  const root = join(home, 'projects', name)
  await mkdir(join(root, '.git'), { recursive: true })
  const source = join(home, 'sources', name, skillName)
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'SKILL.md'), skillMd(skillName), 'utf8')
  return { root, source }
}

const projectSkillsPath = (root: string, name: string): string =>
  join(root, '.dsh', 'skills', name)

test('project/list answers the entries and validates the root parameter', async () => {
  await clearEntries()
  const { root, source } = await projectFixture('api-proj-list', 'proj-skill')
  await link.linkAt(projectSkillsPath(root, 'proj-skill'), source)

  const listed = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(root)}`,
  })
  assert.equal(listed.status, 200)
  const data = dataOf<{
    projectRoot: string
    entries: Array<{ name: string; kind: string; target: string; dangling: boolean }>
  }>(listed)
  assert.equal(resolve(data.projectRoot), resolve(root))
  assert.equal(data.entries.length, 1)
  assert.equal(data.entries[0]!.name, 'proj-skill')
  assert.equal(data.entries[0]!.kind, 'link')
  assert.equal(data.entries[0]!.dangling, false)

  const missing = await call('/skills-nexus/project/list', {
    url: '/skills-nexus/project/list',
  })
  assert.equal(missing.status, 400)
  assert.equal(errorsOf(missing).error, 'missing-field')

  const invalid = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(join(home, 'does-not-exist'))}`,
  })
  assert.equal(invalid.status, 400)
  assert.equal(errorsOf(invalid).error, 'invalid-root')
})

test('project/list reads the folder SKILL.md and keeps the entry name too', async () => {
  const root = join(home, 'projects', 'api-proj-folder')
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, 'SKILL.md'), skillMd('folder-skill'), 'utf8')

  const res = await call('/skills-nexus/project/list', {
    url: '/skills-nexus/project/list?root=' + encodeURIComponent(root),
  })
  assert.equal(res.status, 200)
  const data = dataOf<{
    folderSkills: Array<{ name: string; description: string; linked: boolean }>
    entries: unknown[]
  }>(res)
  assert.equal(data.folderSkills.length, 1)
  assert.equal(data.folderSkills[0]!.name, 'folder-skill')
  assert.equal(data.folderSkills[0]!.linked, false)
  assert.equal(data.entries.length, 0)
})

test('project/list rejects non-loopback sockets with 403', async () => {
  const { root } = await projectFixture('api-proj-loopback', 'x')
  const res = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(root)}`,
    remoteAddress: '10.0.0.7',
  })
  assert.equal(res.status, 403)
})

test('project/link previews without writing, then creates the link as a job', async () => {
  await clearEntries()
  const { root, source } = await projectFixture('api-proj-link', 'link-skill')

  const preview = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, dir: source }),
  })
  assert.equal(preview.status, 200)
  const plan = dataOf<{
    projectRoot: string
    source: string
    results: Array<{ name: string; status: string }>
  }>(preview)
  assert.equal(resolve(plan.projectRoot), resolve(root))
  assert.deepEqual(plan.results.map((r) => [r.name, r.status]), [['link-skill', 'link']])
  assert.equal(await exists(projectSkillsPath(root, 'link-skill')), false)

  const accepted = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, dir: source, confirm: true }),
  })
  assert.equal(accepted.status, 202)
  const job = await waitForJob(dataOf<{ jobId: string }>(accepted).jobId)
  assert.equal(job.status, 'done')
  assert.equal(job.kind, 'project-link')
  assert.equal(await exists(projectSkillsPath(root, 'link-skill')), true)

  await link.unlinkAt(projectSkillsPath(root, 'link-skill'))
})

test('project/link validates its fields and the source directory', async () => {
  const { root } = await projectFixture('api-proj-link-bad', 'x')

  const missingRoot = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ dir: root }),
  })
  assert.equal(missingRoot.status, 400)
  assert.equal(errorsOf(missingRoot).error, 'missing-field')

  const missingDir = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root }),
  })
  assert.equal(missingDir.status, 400)
  assert.equal(errorsOf(missingDir).error, 'missing-field')

  const noSource = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, dir: join(home, 'no-such-source') }),
  })
  assert.equal(noSource.status, 400)
  assert.equal(errorsOf(noSource).error, 'no-source')
})

/** A project with one platform-source bundle under a project-relative folder. */
async function projectSourceFixture(
  name: string,
  relativeDir: string,
  skillName: string,
): Promise<{ root: string; source: string }> {
  const root = join(home, 'projects', name)
  await mkdir(join(root, '.git'), { recursive: true })
  const bundle = join(root, ...relativeDir.split('/'), skillName)
  await mkdir(bundle, { recursive: true })
  await writeFile(join(bundle, 'SKILL.md'), skillMd(skillName), 'utf8')
  return { root, source: join(root, ...relativeDir.split('/')) }
}

test('project/list discovers platform sources only when ?sources= is given', async () => {
  const { root } = await projectSourceFixture(
    'api-proj-sources',
    '.qoder/skills',
    'qoder-skill',
  )

  const plain = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(root)}`,
  })
  assert.equal(plain.status, 200)
  const plainData = dataOf<{ sources?: unknown; sourceSkills?: unknown }>(plain)
  assert.equal(plainData.sources, undefined)
  assert.equal(plainData.sourceSkills, undefined)

  const all = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(root)}&sources=all`,
  })
  assert.equal(all.status, 200)
  const report = dataOf<{
    sources: Array<{ id: string; state: string; present: boolean; relativeDir: string }>
    sourceSkills: Array<{ source: string; name: string; state: string; linkable: boolean }>
  }>(all)
  assert.equal(report.sources.length, 14)
  assert.deepEqual(
    report.sources.slice(0, 3).map((s) => [s.id, s.state]),
    [
      ['qoder', 'ready'],
      ['trae', 'missing'],
      ['shared', 'missing'],
    ],
  )
  assert.equal(report.sources.slice(3).every((s) => s.state === 'missing'), true)
  assert.equal(report.sources[0]!.present, true)
  assert.equal(report.sources[0]!.relativeDir, '.qoder/skills')
  assert.deepEqual(
    report.sourceSkills.map((s) => [s.source, s.name, s.state]),
    [['qoder', 'qoder-skill', 'available']],
  )
  assert.equal(report.sourceSkills[0]!.linkable, true)

  const alias = await call('/skills-nexus/project/list', {
    url: `/skills-nexus/project/list?root=${encodeURIComponent(root)}&sources=qoder-cn`,
  })
  assert.equal(alias.status, 200)
  const aliasData = dataOf<{ sources: Array<{ id: string }> }>(alias)
  assert.deepEqual(aliasData.sources.map((s) => s.id), ['qoder'])

  for (const sources of ['', 'bogus', 'all,qoder', 'qoder,']) {
    const res = await call('/skills-nexus/project/list', {
      url:
        `/skills-nexus/project/list?root=${encodeURIComponent(root)}` +
        `&sources=${encodeURIComponent(sources)}`,
    })
    assert.equal(res.status, 400, JSON.stringify(sources))
    assert.equal(errorsOf(res).error, 'invalid-source', JSON.stringify(sources))
  }
})

test('project/link previews and links a platform source by ID or alias', async () => {
  const { root } = await projectSourceFixture(
    'api-proj-source-link',
    '.qoder/skills',
    'source-link-skill',
  )
  const sourceFile = join(root, '.qoder', 'skills', 'source-link-skill', 'SKILL.md')

  const preview = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, source: 'qoder-cn' }),
  })
  assert.equal(preview.status, 200)
  const plan = dataOf<{
    projectRoot: string
    source: string
    sourceId: string
    sourceAliases: string[]
    results: Array<{ name: string; status: string }>
  }>(preview)
  assert.equal(plan.sourceId, 'qoder')
  assert.deepEqual(plan.sourceAliases, ['qoder-cn'])
  assert.equal(resolve(plan.source), resolve(join(root, '.qoder', 'skills')))
  assert.deepEqual(
    plan.results.map((r) => [r.name, r.status]),
    [['source-link-skill', 'link']],
  )
  assert.equal(await exists(projectSkillsPath(root, 'source-link-skill')), false)

  const accepted = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, source: 'qoder', confirm: true }),
  })
  assert.equal(accepted.status, 202)
  const job = await waitForJob(dataOf<{ jobId: string }>(accepted).jobId)
  assert.equal(job.status, 'done')
  assert.equal(job.kind, 'project-link')
  assert.equal(await exists(projectSkillsPath(root, 'source-link-skill')), true)
  assert.equal(await exists(sourceFile), true)

  await link.unlinkAt(projectSkillsPath(root, 'source-link-skill'))
})

test('project/link source mode validates the target, the ID and the plan', async () => {
  const { root } = await projectSourceFixture(
    'api-proj-source-bad',
    '.qoder/skills',
    'fixed-skill',
  )

  const ambiguous = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, dir: root, source: 'qoder' }),
  })
  assert.equal(ambiguous.status, 400)
  assert.equal(errorsOf(ambiguous).error, 'ambiguous-target')

  const neither = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root }),
  })
  assert.equal(neither.status, 400)
  assert.equal(errorsOf(neither).error, 'missing-field')

  for (const source of ['all', 'bogus']) {
    const res = await call('/skills-nexus/project/link', {
      method: 'POST',
      body: JSON.stringify({ root, source }),
    })
    assert.equal(res.status, 400, source)
    assert.equal(errorsOf(res).error, 'invalid-source', source)
  }

  const missing = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, source: 'trae' }),
  })
  assert.equal(missing.status, 400)
  assert.equal(errorsOf(missing).error, 'no-source')

  const emptyRoot = join(home, 'projects', 'api-proj-source-empty')
  await mkdir(join(emptyRoot, '.qoder', 'skills'), { recursive: true })
  const emptyPreview = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root: emptyRoot, source: 'qoder' }),
  })
  assert.equal(emptyPreview.status, 200)
  assert.deepEqual(dataOf<{ results: unknown[] }>(emptyPreview).results, [])

  const empty = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root: emptyRoot, source: 'qoder', confirm: true }),
  })
  assert.equal(empty.status, 400)
  assert.equal(errorsOf(empty).error, 'no-linkable-skills')

  const flatRoot = join(home, 'projects', 'api-proj-source-flat')
  await mkdir(join(flatRoot, '.qoder', 'skills'), { recursive: true })
  await writeFile(join(flatRoot, '.qoder', 'skills', 'flat.md'), skillMd('flat-skill'), 'utf8')
  const flat = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root: flatRoot, source: 'qoder', confirm: true }),
  })
  assert.equal(flat.status, 400)
  assert.equal(errorsOf(flat).error, 'no-linkable-skills')
})

test('project/link refuses a source directory that escapes the project', async (t) => {
  const root = join(home, 'projects', 'api-proj-source-unsafe')
  await mkdir(join(root, '.git'), { recursive: true })
  const outside = join(home, 'outside-source')
  const bundle = join(outside, 'escape-skill')
  await mkdir(bundle, { recursive: true })
  await writeFile(join(bundle, 'SKILL.md'), skillMd('escape-skill'), 'utf8')
  await mkdir(join(root, '.qoder'), { recursive: true })
  try {
    await link.linkAt(join(root, '.qoder', 'skills'), outside)
  } catch (err) {
    t.skip(`cannot create a source link on this platform: ${String(err)}`)
    return
  }

  const listed = await call('/skills-nexus/project/list', {
    url:
      `/skills-nexus/project/list?root=${encodeURIComponent(root)}` +
      '&sources=qoder',
  })
  assert.equal(listed.status, 200)
  const report = dataOf<{ sources: Array<{ state: string; present: boolean }> }>(listed)
  assert.equal(report.sources[0]!.state, 'unsafe')
  assert.equal(report.sources[0]!.present, true)

  const res = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, source: 'qoder' }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'unsafe-source')
})

test('project/link refuses a UNC source on Windows with 400 unsupported-source', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('UNC targets are a Windows concern')
    return
  }
  const { root } = await projectFixture('api-proj-unc', 'x')
  const unc = '\\\\server\\share\\skill'
  const res = await call('/skills-nexus/project/link', {
    method: 'POST',
    body: JSON.stringify({ root, dir: unc }),
  })
  assert.equal(res.status, 400)
  assert.equal(errorsOf(res).error, 'unsupported-source')
})

test('project/link rejects a cross-origin request before reading the body (403)', async () => {
  const res = await call('/skills-nexus/project/link', {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
    body: '{}',
  })
  assert.equal(res.status, 403)
  assert.equal(errorsOf(res).error, 'untrusted origin')
})

test('project/toggle moves a link between active and disabled without touching the target', async () => {
  const { root, source } = await projectFixture('api-proj-toggle', 'toggle-skill')
  await link.linkAt(projectSkillsPath(root, 'toggle-skill'), source)
  const disabledPath = join(root, '.dsh', 'skills-disabled', 'toggle-skill')

  const disabled = await call('/skills-nexus/project/toggle', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'toggle-skill', enabled: false }),
  })
  assert.equal(disabled.status, 200)
  assert.equal(dataOf<{ enabled: boolean; status: string }>(disabled).enabled, false)
  assert.equal(await exists(projectSkillsPath(root, 'toggle-skill')), false)
  assert.equal(await exists(disabledPath), true)
  assert.equal(await exists(join(source, 'SKILL.md')), true)

  const enabled = await call('/skills-nexus/project/toggle', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'toggle-skill', enabled: true }),
  })
  assert.equal(enabled.status, 200)
  assert.equal(dataOf<{ status: string }>(enabled).status, 'enabled')
  assert.equal(await exists(projectSkillsPath(root, 'toggle-skill')), true)

  const missing = await call('/skills-nexus/project/toggle', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'nope', enabled: false }),
  })
  assert.equal(missing.status, 404)

  const vendored = projectSkillsPath(root, 'vendored')
  await mkdir(vendored, { recursive: true })
  const refused = await call('/skills-nexus/project/toggle', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'vendored', enabled: false }),
  })
  assert.equal(refused.status, 409)
  assert.equal(errorsOf(refused).error, 'not-a-link')
})

test('project/remove requires confirmation, removes only links, and refuses user files', async () => {
  const { root, source } = await projectFixture('api-proj-remove', 'remove-skill')
  await link.linkAt(projectSkillsPath(root, 'remove-skill'), source)

  const noConfirm = await call('/skills-nexus/project/remove', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'remove-skill' }),
  })
  assert.equal(noConfirm.status, 409)
  assert.equal(errorsOf(noConfirm).error, 'confirm-required')
  assert.equal(await exists(projectSkillsPath(root, 'remove-skill')), true)

  const removed = await call('/skills-nexus/project/remove', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'remove-skill', confirm: true }),
  })
  assert.equal(removed.status, 200)
  assert.equal(dataOf<{ status: string }>(removed).status, 'removed')
  assert.equal(await exists(projectSkillsPath(root, 'remove-skill')), false)
  assert.equal(await exists(join(source, 'SKILL.md')), true)

  const notFound = await call('/skills-nexus/project/remove', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'nope', confirm: true }),
  })
  assert.equal(notFound.status, 404)
  assert.equal(errorsOf(notFound).error, 'not-found')

  const vendored = projectSkillsPath(root, 'vendored')
  await mkdir(vendored, { recursive: true })
  await writeFile(join(vendored, 'SKILL.md'), skillMd('vendored'), 'utf8')
  const refused = await call('/skills-nexus/project/remove', {
    method: 'POST',
    body: JSON.stringify({ root, name: 'vendored', confirm: true }),
  })
  assert.equal(refused.status, 409)
  assert.equal(errorsOf(refused).error, 'not-a-link')
  assert.equal(await exists(join(vendored, 'SKILL.md')), true)

  const traversal = await call('/skills-nexus/project/remove', {
    method: 'POST',
    body: JSON.stringify({ root, name: '../escape', confirm: true }),
  })
  assert.equal(traversal.status, 400)
  assert.equal(errorsOf(traversal).error, 'invalid-name')
})

