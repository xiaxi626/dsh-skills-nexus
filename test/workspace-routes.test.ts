import { strict as assert } from 'node:assert'
import { lstat, mkdir, mkdtemp, realpath, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createNexusRoutes } from '../src/http/routes.js'
import type { NexusRouteDeps } from '../src/http/routes.js'
import type { RouteRequest, RouteResponse } from '../src/http/types.js'
import { getJob } from '../src/http/jobs.js'
import { linkAt } from '../src/link.js'

async function makeProject(): Promise<string> {
  const root = join(tmpdir(), 'nexus-wsroute-')
  await mkdir(root, { recursive: true })
  await mkdir(join(root, '.dsh', 'skills', 'alpha'), { recursive: true })
  await writeFile(join(root, '.dsh', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n\n# alpha\n')
  return root
}

class FakeRes implements RouteResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ''
  writeHead(status: number, headers: Record<string, string>): unknown {
    this.status = status
    this.headers = headers
    return undefined
  }
  end(body?: string | Buffer): unknown {
    this.body = body ? (typeof body === 'string' ? body : body.toString('utf8')) : ''
    return undefined
  }
  json(body: unknown): void {
    this.writeHead(200, { 'content-type': 'application/json' })
    this.end(JSON.stringify(body))
  }
}

function makeReq(
  path: string,
  body?: unknown,
  method = 'GET',
  extra: { remoteAddress?: string; headers?: Record<string, string> } = {},
): RouteRequest {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const qIdx = path.indexOf('?')
  const query = qIdx === -1 ? '' : path.slice(qIdx + 1)
  return {
    method,
    url: path, // Node IncomingMessage.req.url is a raw string (may include query)
    query: Object.fromEntries(new URLSearchParams(query).entries()),
    body: buf,
    headers: body ? { 'content-type': 'application/json', ...(extra.headers ?? {}) } : extra.headers ?? {},
    socket: { remoteAddress: extra.remoteAddress ?? '127.0.0.1' },
    on(event: string, cb: (chunk?: Buffer | Error) => void) {
      if (event === 'data' && buf.length > 0) cb(buf)
      else if (event === 'end') cb()
      else if (event === 'error') cb()
      return this
    },
  } as unknown as RouteRequest
}

/** Unique project with a `.git` marker, one real `.dsh` dir and one qoder skill. */
async function makeTempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-wsroute-'))
  await mkdir(join(root, '.git'), { recursive: true })
  await mkdir(join(root, '.dsh', 'skills', 'alpha'), { recursive: true })
  await writeFile(join(root, '.dsh', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n\n# alpha\n')
  const qoderSkill = join(root, '.qoder', 'skills', 'qoder-skill')
  await mkdir(qoderSkill, { recursive: true })
  await writeFile(
    join(qoderSkill, 'SKILL.md'),
    '---\nname: qoder-skill\ndescription: qoder skill\n---\n\n# qoder-skill\n',
  )
  return root
}

function registryFor(path: string) {
  return { list: () => [{ id: 'ws-1', path, title: 'Test' }] }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function waitForJob(id: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = getJob(id)
    assert.ok(job, `job ${id} exists`)
    if (job.status !== 'running') return job
    assert.ok(Date.now() < deadline, `job ${id} finished within ${timeoutMs}ms`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function runRoute(
  path: string,
  body?: unknown,
  deps: NexusRouteDeps = {},
  method = 'GET',
  extra: { remoteAddress?: string; headers?: Record<string, string> } = {},
): Promise<FakeRes> {
  const routePath = path.split('?')[0]!
  const routes = createNexusRoutes(deps)
  const spec = routes.find((r) => r.path === routePath)
  assert.ok(spec, `route ${routePath} not found (available: ${routes.map((r) => r.path).join(',')})`)
  const res = new FakeRes()
  await spec!.handler(makeReq(path, body, method, extra), res)
  return res
}

test('/workspaces/list returns available:false when no registry', async () => {
  const res = await runRoute('/skills-nexus/workspaces/list')
  assert.equal(res.status, 200)
  const j = JSON.parse(res.body)
  assert.equal(j.data.available, false)
  assert.deepEqual(j.data.items, [])
})

test('/workspaces/list returns rows when registry is available', async () => {
  const root = await makeProject()
  try {
    const res = await runRoute('/skills-nexus/workspaces/list', undefined, {
      workspaces: () => registryFor(root),
    })
    assert.equal(res.status, 200)
    const j = JSON.parse(res.body)
    assert.equal(j.data.available, true)
    assert.equal(j.data.items.length, 1)
    assert.equal(j.data.items[0]!.path, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/skills returns 503 when registry is unavailable', async () => {
  const res = await runRoute('/skills-nexus/workspace/skills?workspace=C:/does/not/exist')
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).error, 'workspace-unavailable')
})

test('/workspace/skills with unregistered workspace returns 400', async () => {
  const res = await runRoute('/skills-nexus/workspace/skills?workspace=C:/does/not/exist', undefined, {
    workspaces: () => ({ list: () => [] }),
  })
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).error, 'workspace-unregistered')
})

test('/workspace/toggle rejects invalid names', async () => {
  const root = await makeProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const res = await runRoute(
      '/skills-nexus/workspace/toggle',
      { workspace: root, name: '../bad', enabled: false },
      deps,
      'POST',
    )
    assert.equal(res.status, 400)
    assert.equal(JSON.parse(res.body).error, 'invalid-name')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/toggle disables a real directory via the workspace route', async () => {
  const root = await makeProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const disable = await runRoute(
      '/skills-nexus/workspace/toggle',
      { workspace: root, name: 'alpha', enabled: false },
      deps,
      'POST',
    )
    assert.equal(disable.status, 200)
    const j = JSON.parse(disable.body)
    assert.equal(j.data.status, 'disabled')
    assert.equal(j.data.enabled, false)

    // Verify it actually moved
    const res = await runRoute('/skills-nexus/workspace/skills?workspace=' + encodeURIComponent(root), undefined, deps)
    assert.equal(res.status, 200)
    const entries = JSON.parse(res.body).data.entries
    const disabled = entries.find((e: { name: string }) => e.name === 'alpha')
    assert.ok(disabled)
    assert.equal(disabled.enabled, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace-unavailable when registry is missing on toggle', async () => {
  const res = await runRoute(
    '/skills-nexus/workspace/toggle',
    { workspace: '/abs', name: 'x', enabled: true },
    {},
    'POST',
  )
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).error, 'workspace-unavailable')
})

test('/workspace/project returns 503 when registry is unavailable', async () => {
  const res = await runRoute('/skills-nexus/workspace/project?workspace=C:/does/not/exist')
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).error, 'workspace-unavailable')
})

test('/workspace/project rejects missing, relative and unregistered workspaces', async () => {
  const missing = await runRoute('/skills-nexus/workspace/project', undefined, {
    workspaces: () => ({ list: () => [] }),
  })
  assert.equal(missing.status, 400)
  assert.equal(JSON.parse(missing.body).error, 'missing-field')

  const relative = await runRoute('/skills-nexus/workspace/project?workspace=relative/path', undefined, {
    workspaces: () => ({ list: () => [] }),
  })
  assert.equal(relative.status, 400)
  assert.equal(JSON.parse(relative.body).error, 'invalid-workspace')

  const unregistered = await runRoute(
    '/skills-nexus/workspace/project?workspace=' + encodeURIComponent('C:/not/registered'),
    undefined,
    { workspaces: () => ({ list: () => [] }) },
  )
  assert.equal(unregistered.status, 400)
  assert.equal(JSON.parse(unregistered.body).error, 'workspace-unregistered')
})

test('/workspace/project rejects non-loopback requests with 403', async () => {
  const res = await runRoute(
    '/skills-nexus/workspace/project?workspace=C:/does/not/exist',
    undefined,
    { workspaces: () => ({ list: () => [] }) },
    'GET',
    { remoteAddress: '10.0.0.7' },
  )
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).error, 'loopback only')
})

test('/workspace/project refuses a symlinked .dsh chain', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-wsroute-sym-'))
  try {
    const wsRoot = join(root, 'workspace')
    const fakeDsh = join(root, 'fake-dsh')
    await mkdir(wsRoot, { recursive: true })
    await mkdir(fakeDsh, { recursive: true })
    await symlink(fakeDsh, join(wsRoot, '.dsh'), 'dir')
    const res = await runRoute(
      '/skills-nexus/workspace/project?workspace=' + encodeURIComponent(wsRoot),
      undefined,
      { workspaces: () => registryFor(wsRoot) },
    )
    assert.equal(res.status, 409)
    assert.equal(JSON.parse(res.body).error, 'unsafe-root')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project returns the existing report shape without sources', async () => {
  const root = await makeTempProject()
  try {
    const res = await runRoute(
      '/skills-nexus/workspace/project?workspace=' + encodeURIComponent(root),
      undefined,
      { workspaces: () => registryFor(root) },
    )
    assert.equal(res.status, 200)
    const j = JSON.parse(res.body)
    assert.equal(j.hotReload, 'done')
    assert.equal(j.data.workspace, root)
    assert.equal(j.data.projectRoot, root)
    assert.equal(j.data.sources, undefined)
    assert.equal(j.data.sourceSkills, undefined)
    assert.equal(j.data.entries.length, 1)
    assert.equal(j.data.entries[0].name, 'alpha')
    assert.equal(j.data.folderSkills.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project discovers all fourteen platform sources with sources=all', async () => {
  const root = await makeTempProject()
  try {
    const res = await runRoute(
      '/skills-nexus/workspace/project?workspace=' + encodeURIComponent(root) + '&sources=all',
      undefined,
      { workspaces: () => registryFor(root) },
    )
    assert.equal(res.status, 200)
    const data = JSON.parse(res.body).data
    assert.equal(data.workspace, root)
    assert.equal(data.sources.length, 14)
    assert.deepEqual(
      data.sources.slice(0, 2).map((s: { id: string; state: string }) => [s.id, s.state]),
      [
        ['qoder', 'ready'],
        ['trae', 'missing'],
      ],
    )
    assert.deepEqual(
      data.sourceSkills.map((s: { source: string; name: string; state: string }) => [
        s.source,
        s.name,
        s.state,
      ]),
      [['qoder', 'qoder-skill', 'available']],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project normalizes source aliases and rejects bad selections', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const alias = await runRoute(
      '/skills-nexus/workspace/project?workspace=' + encodeURIComponent(root) + '&sources=qoder-cn',
      undefined,
      deps,
    )
    assert.equal(alias.status, 200)
    assert.deepEqual(
      JSON.parse(alias.body).data.sources.map((s: { id: string }) => s.id),
      ['qoder'],
    )
    for (const sources of ['', 'bogus', 'all,qoder', 'qoder,']) {
      const res = await runRoute(
        '/skills-nexus/workspace/project?workspace=' +
          encodeURIComponent(root) +
          '&sources=' +
          encodeURIComponent(sources),
        undefined,
        deps,
      )
      assert.equal(res.status, 400, JSON.stringify(sources))
      assert.equal(JSON.parse(res.body).error, 'invalid-source', JSON.stringify(sources))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/link previews and links a platform source as a job', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const preview = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'qoder-cn' },
      deps,
      'POST',
    )
    assert.equal(preview.status, 200)
    const previewBody = JSON.parse(preview.body)
    assert.equal(previewBody.hotReload, 'done')
    assert.equal(previewBody.data.projectRoot, root)
    assert.equal(previewBody.data.sourceId, 'qoder')
    assert.deepEqual(previewBody.data.sourceAliases, ['qoder-cn'])
    assert.equal(previewBody.data.results.length, 1)
    assert.equal(previewBody.data.results[0].name, 'qoder-skill')
    assert.equal(previewBody.data.results[0].status, 'link')
    const linkPath = join(root, '.dsh', 'skills', 'qoder-skill')
    assert.equal(await exists(linkPath), false)

    const accepted = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'qoder', confirm: true },
      deps,
      'POST',
    )
    assert.equal(accepted.status, 202)
    const job = await waitForJob(JSON.parse(accepted.body).data.jobId)
    assert.equal(job.status, 'done')
    assert.equal(job.kind, 'project-link')
    assert.equal(await exists(linkPath), true)
    assert.equal(
      await realpath(linkPath),
      await realpath(join(root, '.qoder', 'skills', 'qoder-skill')),
    )
    assert.equal(await exists(join(root, '.qoder', 'skills', 'qoder-skill', 'SKILL.md')), true)

    // The legacy route stays real-directories-only even while a link exists.
    const legacy = await runRoute(
      '/skills-nexus/workspace/skills?workspace=' + encodeURIComponent(root),
      undefined,
      deps,
    )
    assert.equal(legacy.status, 200)
    assert.deepEqual(
      JSON.parse(legacy.body).data.entries.map((entry: { name: string }) => entry.name),
      ['alpha'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/link validates workspace, source and linkable results', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const missingWorkspace = await runRoute(
      '/skills-nexus/workspace/project/link',
      { source: 'qoder' },
      deps,
      'POST',
    )
    assert.equal(missingWorkspace.status, 400)
    assert.equal(JSON.parse(missingWorkspace.body).error, 'missing-field')

    const missingSource = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root },
      deps,
      'POST',
    )
    assert.equal(missingSource.status, 400)
    assert.equal(JSON.parse(missingSource.body).error, 'missing-field')

    for (const source of ['all', 'bogus']) {
      const res = await runRoute(
        '/skills-nexus/workspace/project/link',
        { workspace: root, source },
        deps,
        'POST',
      )
      assert.equal(res.status, 400, source)
      assert.equal(JSON.parse(res.body).error, 'invalid-source', source)
    }

    const missingDir = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'trae' },
      deps,
      'POST',
    )
    assert.equal(missingDir.status, 400)
    assert.equal(JSON.parse(missingDir.body).error, 'no-source')

    const unregistered = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: join(root, 'not-registered'), source: 'qoder' },
      deps,
      'POST',
    )
    assert.equal(unregistered.status, 400)
    assert.equal(JSON.parse(unregistered.body).error, 'workspace-unregistered')

    const emptyRoot = await mkdtemp(join(tmpdir(), 'nexus-wsroute-empty-'))
    try {
      await mkdir(join(emptyRoot, '.git'), { recursive: true })
      await mkdir(join(emptyRoot, '.qoder', 'skills'), { recursive: true })
      const emptyDeps = { workspaces: () => registryFor(emptyRoot) }
      const emptyPreview = await runRoute(
        '/skills-nexus/workspace/project/link',
        { workspace: emptyRoot, source: 'qoder' },
        emptyDeps,
        'POST',
      )
      assert.equal(emptyPreview.status, 200)
      assert.deepEqual(JSON.parse(emptyPreview.body).data.results, [])
      const emptyConfirm = await runRoute(
        '/skills-nexus/workspace/project/link',
        { workspace: emptyRoot, source: 'qoder', confirm: true },
        emptyDeps,
        'POST',
      )
      assert.equal(emptyConfirm.status, 400)
      assert.equal(JSON.parse(emptyConfirm.body).error, 'no-linkable-skills')
    } finally {
      await rm(emptyRoot, { recursive: true, force: true })
    }

    const crossOrigin = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'qoder' },
      deps,
      'POST',
      { headers: { origin: 'http://evil.example' } },
    )
    assert.equal(crossOrigin.status, 403)
    assert.equal(JSON.parse(crossOrigin.body).error, 'untrusted origin')

    const nonLoopback = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'qoder' },
      deps,
      'POST',
      { remoteAddress: '10.0.0.7' },
    )
    assert.equal(nonLoopback.status, 403)
    assert.equal(JSON.parse(nonLoopback.body).error, 'loopback only')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/link refuses a security escape source', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'nexus-wsroute-unsafe-'))
  const root = join(base, 'project')
  try {
    await mkdir(join(root, '.git'), { recursive: true })
    await mkdir(join(root, '.qoder'), { recursive: true })
    const outside = join(base, 'outside-source')
    const bundle = join(outside, 'escape-skill')
    await mkdir(bundle, { recursive: true })
    await writeFile(
      join(bundle, 'SKILL.md'),
      '---\nname: escape-skill\ndescription: escape\n---\n',
    )
    try {
      await linkAt(join(root, '.qoder', 'skills'), outside)
    } catch (err) {
      t.skip(`cannot create a source link on this platform: ${String(err)}`)
      return
    }
    const res = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: root, source: 'qoder' },
      { workspaces: () => registryFor(root) },
      'POST',
    )
    assert.equal(res.status, 400)
    assert.equal(JSON.parse(res.body).error, 'unsafe-source')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('/workspace/project/link refuses a symlinked .dsh chain', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-wsroute-link-sym-'))
  try {
    const wsRoot = join(root, 'workspace')
    const fakeDsh = join(root, 'fake-dsh')
    await mkdir(wsRoot, { recursive: true })
    await mkdir(fakeDsh, { recursive: true })
    await symlink(fakeDsh, join(wsRoot, '.dsh'), 'dir')
    const res = await runRoute(
      '/skills-nexus/workspace/project/link',
      { workspace: wsRoot, source: 'qoder' },
      { workspaces: () => registryFor(wsRoot) },
      'POST',
    )
    assert.equal(res.status, 409)
    assert.equal(JSON.parse(res.body).error, 'unsafe-root')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/toggle moves platform links and real .dsh entries by kind', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const qoderSkill = join(root, '.qoder', 'skills', 'qoder-skill')
    const linkPath = join(root, '.dsh', 'skills', 'qoder-skill')
    const disabledLink = join(root, '.dsh', 'skills-disabled', 'qoder-skill')
    await linkAt(linkPath, qoderSkill)

    const disableLink = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'qoder-skill', enabled: false },
      deps,
      'POST',
    )
    assert.equal(disableLink.status, 200)
    const disabledLinkBody = JSON.parse(disableLink.body)
    assert.equal(disabledLinkBody.hotReload, 'pending')
    assert.deepEqual(disabledLinkBody.data, {
      workspace: root,
      name: 'qoder-skill',
      enabled: false,
      kind: 'link',
      status: 'disabled',
    })
    assert.equal(await exists(linkPath), false)
    assert.equal(await exists(disabledLink), true)
    assert.equal(await exists(join(qoderSkill, 'SKILL.md')), true)

    const enableLink = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'qoder-skill', enabled: true },
      deps,
      'POST',
    )
    assert.equal(enableLink.status, 200)
    assert.equal(JSON.parse(enableLink.body).data.kind, 'link')
    assert.equal(JSON.parse(enableLink.body).data.status, 'enabled')
    assert.equal(await exists(linkPath), true)
    assert.equal(await exists(disabledLink), false)

    const alphaPath = join(root, '.dsh', 'skills', 'alpha')
    const disabledAlpha = join(root, '.dsh', 'skills-disabled', 'alpha')
    const disableFiles = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'alpha', enabled: false },
      deps,
      'POST',
    )
    assert.equal(disableFiles.status, 200)
    assert.equal(JSON.parse(disableFiles.body).hotReload, 'pending')
    assert.deepEqual(JSON.parse(disableFiles.body).data, {
      workspace: root,
      name: 'alpha',
      enabled: false,
      kind: 'files',
      status: 'disabled',
    })
    assert.equal(await exists(alphaPath), false)
    assert.equal(await exists(disabledAlpha), true)

    const enableFiles = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'alpha', enabled: true },
      deps,
      'POST',
    )
    assert.equal(enableFiles.status, 200)
    assert.equal(JSON.parse(enableFiles.body).data.kind, 'files')
    assert.equal(JSON.parse(enableFiles.body).data.status, 'enabled')
    assert.equal(await exists(alphaPath), true)
    assert.equal(await exists(disabledAlpha), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/toggle validates names and maps missing and conflict errors', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    for (const name of ['.', '..', '../bad', 'a/b', 'a\\b']) {
      const res = await runRoute(
        '/skills-nexus/workspace/project/toggle',
        { workspace: root, name, enabled: false },
        deps,
        'POST',
      )
      assert.equal(res.status, 400, name)
      assert.equal(JSON.parse(res.body).error, 'invalid-name', name)
    }

    const missingName = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, enabled: false },
      deps,
      'POST',
    )
    assert.equal(missingName.status, 400)
    assert.equal(JSON.parse(missingName.body).error, 'missing-field')

    const missingEnabled = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'alpha' },
      deps,
      'POST',
    )
    assert.equal(missingEnabled.status, 400)
    assert.equal(JSON.parse(missingEnabled.body).error, 'missing-field')

    const missing = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'nope', enabled: false },
      deps,
      'POST',
    )
    assert.equal(missing.status, 404)
    assert.equal(JSON.parse(missing.body).error, 'not-found')

    const qoderSkill = join(root, '.qoder', 'skills', 'qoder-skill')
    await linkAt(join(root, '.dsh', 'skills', 'clash'), qoderSkill)
    await mkdir(join(root, '.dsh', 'skills-disabled', 'clash'), { recursive: true })
    const conflict = await runRoute(
      '/skills-nexus/workspace/project/toggle',
      { workspace: root, name: 'clash', enabled: false },
      deps,
      'POST',
    )
    assert.equal(conflict.status, 409)
    assert.equal(JSON.parse(conflict.body).error, 'collision')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project/remove requires confirmation and removes links only', async () => {
  const root = await makeTempProject()
  try {
    const deps = { workspaces: () => registryFor(root) }
    const qoderSkill = join(root, '.qoder', 'skills', 'qoder-skill')
    const linkPath = join(root, '.dsh', 'skills', 'qoder-skill')
    await linkAt(linkPath, qoderSkill)

    const noConfirm = await runRoute(
      '/skills-nexus/workspace/project/remove',
      { workspace: root, name: 'qoder-skill' },
      deps,
      'POST',
    )
    assert.equal(noConfirm.status, 409)
    assert.equal(JSON.parse(noConfirm.body).error, 'confirm-required')
    assert.equal(await exists(linkPath), true)

    const removed = await runRoute(
      '/skills-nexus/workspace/project/remove',
      { workspace: root, name: 'qoder-skill', confirm: true },
      deps,
      'POST',
    )
    assert.equal(removed.status, 200)
    const removedBody = JSON.parse(removed.body)
    assert.equal(removedBody.hotReload, 'pending')
    assert.deepEqual(removedBody.data, {
      workspace: root,
      name: 'qoder-skill',
      status: 'removed',
    })
    assert.equal(await exists(linkPath), false)
    assert.equal(await exists(join(qoderSkill, 'SKILL.md')), true)

    const realDir = await runRoute(
      '/skills-nexus/workspace/project/remove',
      { workspace: root, name: 'alpha', confirm: true },
      deps,
      'POST',
    )
    assert.equal(realDir.status, 409)
    assert.equal(JSON.parse(realDir.body).error, 'not-a-link')
    assert.equal(await exists(join(root, '.dsh', 'skills', 'alpha')), true)

    const missing = await runRoute(
      '/skills-nexus/workspace/project/remove',
      { workspace: root, name: 'nope', confirm: true },
      deps,
      'POST',
    )
    assert.equal(missing.status, 404)
    assert.equal(JSON.parse(missing.body).error, 'not-found')

    const invalid = await runRoute(
      '/skills-nexus/workspace/project/remove',
      { workspace: root, name: '../escape', confirm: true },
      deps,
      'POST',
    )
    assert.equal(invalid.status, 400)
    assert.equal(JSON.parse(invalid.body).error, 'invalid-name')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/workspace/project scans the projectRoot of a registered subdirectory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-wsroute-sub-'))
  try {
    await mkdir(join(root, '.git'), { recursive: true })
    const child = join(root, 'packages', 'app')
    await mkdir(child, { recursive: true })
    const qoderSkill = join(root, '.qoder', 'skills', 'root-skill')
    await mkdir(qoderSkill, { recursive: true })
    await writeFile(
      join(qoderSkill, 'SKILL.md'),
      '---\nname: root-skill\ndescription: root skill\n---\n',
    )
    const res = await runRoute(
      '/skills-nexus/workspace/project?workspace=' + encodeURIComponent(child) + '&sources=qoder',
      undefined,
      { workspaces: () => registryFor(child) },
    )
    assert.equal(res.status, 200)
    const data = JSON.parse(res.body).data
    assert.equal(data.workspace, child)
    assert.equal(data.projectRoot, root)
    assert.equal(data.sources[0].state, 'ready')
    assert.deepEqual(
      data.sourceSkills.map((s: { name: string }) => s.name),
      ['root-skill'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
