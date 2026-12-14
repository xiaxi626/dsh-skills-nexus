import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createNexusRoutes } from '../src/http/routes.js'
import type { NexusRouteDeps } from '../src/http/routes.js'
import type { RouteRequest, RouteResponse } from '../src/http/types.js'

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
