import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import type { Dirent } from 'node:fs'
import { removeTree } from './fs-helpers.js'

/**
 * Read-only discovery of platform project-level skill directories.
 *
 * The fixtures are real directories, links and files because every state the
 * report exposes is a filesystem fact: a missing source is `lstat` ENOENT, an
 * escaping junction is `realpath`, and `linked`/`disabled` come from the same
 * `.dsh` links the rest of project scope manages. The source tree is hashed
 * before and after discovery to prove the core never writes there.
 *
 * `paths.ts` reads DSH_HOME at import time, so the env var is set before the
 * dynamic imports (the `test/project.test.ts` pattern).
 */

let base: string
let project: typeof import('../src/project.js')
let link: typeof import('../src/link.js')
let paths: typeof import('../src/paths.js')
let external: typeof import('../src/external.js')

before(async () => {
  base = await mkdtemp(join(tmpdir(), 'nexus-project-sources-'))
  process.env.DSH_HOME = join(base, 'home')
  delete process.env.DSH_SKILLS_NEXUS_HOME
  project = await import('../src/project.js')
  link = await import('../src/link.js')
  paths = await import('../src/paths.js')
  external = await import('../src/external.js')
})

after(async () => {
  await removeTree(base)
  delete process.env.DSH_HOME
})

const JUNCTION = process.platform === 'win32' ? 'junction' : 'dir'

async function makeProject(name: string): Promise<string> {
  const dir = join(base, 'projects', name)
  await mkdir(join(dir, '.git'), { recursive: true })
  return dir
}

async function makeSourceDir(root: string, relativeDir = '.qoder/skills'): Promise<string> {
  const dir = projectSourceDir(root, relativeDir)
  await mkdir(dir, { recursive: true })
  return dir
}

function projectSourceDir(root: string, relativeDir: string): string {
  return paths.projectSourceSkillsDir(root, relativeDir)
}

async function writeSkill(dir: string, name: string, description = `${name} skill`): Promise<string> {
  const skillDir = join(dir, name)
  await mkdir(skillDir, { recursive: true })
  await writeFile(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    'utf8',
  )
  return skillDir
}

async function linkProjectSkill(root: string, name: string, target: string, enabled = true): Promise<void> {
  const linkPath = enabled
    ? project.projectSkillPath(root, name)
    : join(paths.projectDisabledSkillsDir(root), name)
  await link.linkAt(linkPath, target)
}

function configsOf(raw: readonly string[]): import('../src/project.js').ProjectSourceConfig[] {
  const selection = project.resolveProjectSourceSelection(raw)
  assert.ok('configs' in selection, `expected a selection, got ${JSON.stringify(selection)}`)
  return selection.configs
}

function selectionError(raw: readonly string[]): { error: string; valid: string[] } {
  const selection = project.resolveProjectSourceSelection(raw)
  assert.ok('error' in selection, `expected an error, got ${JSON.stringify(selection)}`)
  return selection
}

async function sourceReport(
  root: string,
  raw: readonly string[] = ['qoder'],
): Promise<import('../src/project.js').ProjectReport> {
  return project.projectReport(root, { sources: configsOf(raw) })
}

/** OpsIO for a plan execution whose per-item messages the test does not read. */
const silentIO = {
  interactive: false,
  confirm: async () => false,
  progress: () => {},
  emit: () => {},
  error: () => {},
}

function skillNamed(
  report: import('../src/project.js').ProjectReport,
  name: string,
  source = 'qoder',
): import('../src/project.js').ProjectSourceSkill {
  const found = report.sourceSkills?.find((skill) => skill.source === source && skill.name === name)
  assert.ok(found, `expected a ${source} skill named ${name}: ${JSON.stringify(report.sourceSkills)}`)
  return found
}

/* ------------------------------------------------------------------ */
/* Mapping and selection                                               */
/* ------------------------------------------------------------------ */

test('W1/W2/W3 mapping is sixteen IDs over fourteen physical directories', () => {
  assert.deepEqual(
    [...project.PROJECT_SOURCE_IDS],
    [
      'qoder',
      'qoder-cn',
      'trae',
      'trae-cn',
      'shared',
      'codebuddy',
      'claude-code',
      'copilot',
      'cursor',
      'opencode',
      'gemini',
      'zcode',
      'augment',
      'kimi-code',
      'pi',
      'windsurf',
    ],
  )
  assert.deepEqual(
    project.PROJECT_SOURCE_CONFIGS.map((config) => config.relativeDir),
    [
      '.qoder/skills',
      '.trae/skills',
      '.agents/skills',
      '.codebuddy/skills',
      '.claude/skills',
      '.github/skills',
      '.cursor/skills',
      '.opencode/skills',
      '.gemini/skills',
      '.zcode/skills',
      '.augment/skills',
      '.kimi-code/skills',
      '.pi/skills',
      '.windsurf/skills',
    ],
  )
})

test('every project source ID is also a user-level source', () => {
  for (const id of project.PROJECT_SOURCE_IDS) {
    assert.ok(external.SUPPORTED_SOURCES.includes(id), `${id} must exist in SUPPORTED_SOURCES`)
  }
})

test('mapping IDs, aliases and physical directories are unique', () => {
  const ids = project.PROJECT_SOURCE_CONFIGS.flatMap((config) => [config.id, ...config.aliases])
  assert.equal(new Set(ids).size, ids.length)
  const dirs = project.PROJECT_SOURCE_CONFIGS.map((config) => config.relativeDir)
  assert.equal(new Set(dirs).size, dirs.length)
})

test('relative source directories stay inside the project root', () => {
  const root = join(base, 'mapping-project')
  for (const config of project.PROJECT_SOURCE_CONFIGS) {
    const dir = projectSourceDir(root, config.relativeDir)
    const rel = relative(root, dir)
    assert.ok(rel.length > 0 && !rel.startsWith(`..${sep}`), `${dir} must stay inside ${root}`)
  }
  for (const bad of ['', '/absolute', 'a//b', 'a/../b', 'a/./b', '..']) {
    assert.throws(() => projectSourceDir(root, bad), /relative path|dot segments/)
  }
  assert.throws(() => projectSourceDir(root, 'a\\..\\..\\b'), /POSIX separators/)
})

test('selection accepts aliases, dedupes and keeps mapping order', () => {
  assert.deepEqual(
    configsOf(['all']).map((config) => config.id),
    [
      'qoder',
      'trae',
      'shared',
      'codebuddy',
      'claude-code',
      'copilot',
      'cursor',
      'opencode',
      'gemini',
      'zcode',
      'augment',
      'kimi-code',
      'pi',
      'windsurf',
    ],
  )
  assert.deepEqual(
    configsOf(['shared', 'qoder-cn', 'qoder', 'qoder']).map((config) => config.id),
    ['qoder', 'shared'],
  )
  assert.equal(configsOf(['qoder-cn'])[0]!.id, 'qoder')
})

test('selection rejects unknown, empty, and mixed all', () => {
  // `codex` shares `.agents/skills` with `shared`, `openclaw` is
  // workspace-level, and `workbuddy` has no confirmed project path yet.
  for (const id of ['codex', 'workbuddy', 'openclaw']) {
    const unknown = selectionError([id])
    assert.match(unknown.error, new RegExp(`unknown project source "${id}"`))
    assert.deepEqual(unknown.valid, [...project.PROJECT_SOURCE_IDS])
  }
  assert.match(selectionError([]).error, /no project source/)
  assert.match(selectionError(['all', 'qoder']).error, /must be the only/)
})

test('every W2/W3 source discovers its own project directory and one bundle', async () => {
  const mapped = [
    ['codebuddy', '.codebuddy/skills'],
    ['claude-code', '.claude/skills'],
    ['copilot', '.github/skills'],
    ['cursor', '.cursor/skills'],
    ['opencode', '.opencode/skills'],
    ['gemini', '.gemini/skills'],
    ['zcode', '.zcode/skills'],
    ['augment', '.augment/skills'],
    ['kimi-code', '.kimi-code/skills'],
    ['pi', '.pi/skills'],
    ['windsurf', '.windsurf/skills'],
  ] as const

  for (const [id, relativeDir] of mapped) {
    const root = await makeProject(`mapped-${id}`)
    const missing = await sourceReport(root, [id])
    assert.equal(missing.sources?.[0]?.state, 'missing', id)
    assert.equal(missing.sources?.[0]?.relativeDir, relativeDir, id)

    const source = await makeSourceDir(root, relativeDir)
    await writeSkill(source, `${id}-skill`)
    const report = await sourceReport(root, [id])
    assert.equal(report.sources?.[0]?.state, 'ready', id)
    assert.equal(report.sources?.[0]?.dir, source, id)
    const skill = skillNamed(report, `${id}-skill`, id)
    assert.equal(skill.state, 'available', id)
    assert.equal(skill.linkable, true, id)
  }
})

test('project-level paths do not reuse the user-level roots', () => {
  const configOf = (id: string): import('../src/project.js').ProjectSourceConfig => {
    const config = project.PROJECT_SOURCE_CONFIGS.find((candidate) => candidate.id === id)
    assert.ok(config, `${id} must be mapped`)
    return config
  }
  const root = join(base, 'layout-project')
  // Copilot and opencode are the two clearest divergences: `.github` and
  // `.opencode` at project level, `~/.copilot` and `~/.config/opencode` at
  // user level. The resolver only ever joins under the project root.
  assert.equal(configOf('copilot').relativeDir, '.github/skills')
  assert.equal(configOf('opencode').relativeDir, '.opencode/skills')
  assert.equal(configOf('kimi-code').relativeDir, '.kimi-code/skills')
  assert.equal(configOf('pi').relativeDir, '.pi/skills')
  assert.equal(configOf('windsurf').relativeDir, '.windsurf/skills')
  assert.equal(projectSourceDir(root, configOf('copilot').relativeDir), join(root, '.github', 'skills'))
  assert.equal(projectSourceDir(root, configOf('opencode').relativeDir), join(root, '.opencode', 'skills'))
  assert.equal(
    projectSourceDir(root, configOf('kimi-code').relativeDir),
    join(root, '.kimi-code', 'skills'),
  )
  assert.equal(projectSourceDir(root, configOf('pi').relativeDir), join(root, '.pi', 'skills'))
  assert.equal(
    projectSourceDir(root, configOf('windsurf').relativeDir),
    join(root, '.windsurf', 'skills'),
  )
})

/* ------------------------------------------------------------------ */
/* Source directory states                                             */
/* ------------------------------------------------------------------ */

test('missing source directories report missing without throwing', async () => {
  const root = await makeProject('missing-sources')
  const report = await sourceReport(root, ['all'])
  assert.equal(report.sources?.length, project.PROJECT_SOURCE_CONFIGS.length)
  assert.equal(report.sources?.every((source) => source.state === 'missing'), true)
  assert.deepEqual(report.sourceSkills, [])
  assert.equal(report.sources?.every((source) => source.present === false), true)
})

test('a source path that is a file reports not-a-directory', async () => {
  const root = await makeProject('source-file')
  await mkdir(join(root, '.qoder'), { recursive: true })
  await writeFile(join(root, '.qoder', 'skills'), 'not a directory', 'utf8')

  const report = await sourceReport(root)
  assert.equal(report.sources?.[0]?.state, 'not-a-directory')
  assert.equal(report.sources?.[0]?.present, false)
  assert.deepEqual(report.sourceSkills, [])
})

test('physical duplicates are discovered once', async () => {
  const root = await makeProject('duplicate-sources')
  const trae = await makeSourceDir(root, '.trae/skills')
  await writeSkill(trae, 'shared-name')
  await mkdir(join(root, '.qoder'), { recursive: true })
  await symlink(trae, projectSourceDir(root, '.qoder/skills'), JUNCTION)

  const report = await sourceReport(root, ['all'])
  assert.equal(report.sources?.[0]?.state, 'ready')
  assert.equal(report.sources?.[1]?.state, 'duplicate')
  assert.equal(report.sources?.[1]?.duplicateOf, 'qoder')
  assert.deepEqual(report.sourceSkills?.map((skill) => skill.name), ['shared-name'])
})

test('a source root resolving outside the project is unsafe', async () => {
  const root = await makeProject('escaping-source')
  const outside = join(base, 'outside-sources', 'escaping-source')
  await writeSkill(outside, 'outside-skill')
  await mkdir(join(root, '.qoder'), { recursive: true })
  await symlink(outside, projectSourceDir(root, '.qoder/skills'), JUNCTION)

  const report = await sourceReport(root)
  assert.equal(report.sources?.[0]?.state, 'unsafe')
  assert.match(report.sources?.[0]?.error ?? '', /outside the project/)
  assert.deepEqual(report.sourceSkills, [])
})

test(
  'a skill file resolving outside its source is unsafe',
  { skip: process.platform === 'win32' },
  async () => {
    const root = await makeProject('escaping-skill')
    const source = await makeSourceDir(root)
    const bundle = join(source, 'escaped')
    await mkdir(bundle, { recursive: true })
    const outside = join(base, 'outside-skill', 'escaping-skill')
    await mkdir(outside, { recursive: true })
    const outsideFile = join(outside, 'SKILL.md')
    await writeFile(
      outsideFile,
      '---\nname: escaped\ndescription: escaped skill\n---\n',
      'utf8',
    )
    // A real bundle directory whose SKILL.md points out of the source root:
    // the directory passes the one-level scan, the canonical file does not.
    await symlink(outsideFile, join(bundle, 'SKILL.md'), 'file')

    const report = await sourceReport(root)
    assert.equal(report.sources?.[0]?.state, 'ready')
    const escaped = skillNamed(report, 'escaped')
    assert.equal(escaped.state, 'unsafe')
    assert.equal(escaped.linkable, false)
    assert.match(escaped.error ?? '', /outside the source/)
  },
)

test('resolveProjectSource reports precise failure codes', async () => {
  const root = await makeProject('resolve-source')
  const missing = await project.resolveProjectSource(root, 'qoder')
  assert.ok('code' in missing)
  assert.equal(missing.code, 'missing')

  await mkdir(join(root, '.qoder'), { recursive: true })
  await writeFile(join(root, '.qoder', 'skills'), 'file', 'utf8')
  const notDir = await project.resolveProjectSource(root, 'qoder')
  assert.ok('code' in notDir)
  assert.equal(notDir.code, 'not-a-directory')

  const unknown = await project.resolveProjectSource(root, 'codex')
  assert.ok('code' in unknown)
  assert.equal(unknown.code, 'unknown-source')
  const all = await project.resolveProjectSource(root, 'all')
  assert.ok('code' in all)
  assert.equal(all.code, 'unknown-source')
})

test('resolveProjectSource returns the canonical config for aliases', async () => {
  const root = await makeProject('resolve-alias')
  const dir = await makeSourceDir(root)
  const location = await project.resolveProjectSource(root, 'qoder-cn')
  assert.ok('config' in location)
  assert.equal(location.config.id, 'qoder')
  assert.equal(location.dir, dir)
  assert.equal(location.canonicalDir, await realpath(dir))
})

/* ------------------------------------------------------------------ */
/* Skill discovery                                                     */
/* ------------------------------------------------------------------ */

test('a source root SKILL.md does not shadow subdirectory skills', async () => {
  const root = await makeProject('root-marker')
  const source = await makeSourceDir(root)
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: container\ndescription: container marker\n---\n',
    'utf8',
  )
  await writeSkill(source, 'inner-skill')

  const report = await sourceReport(root)
  assert.deepEqual(report.sourceSkills?.map((skill) => skill.name), ['inner-skill'])
  assert.equal(skillNamed(report, 'inner-skill').state, 'available')
  assert.equal(skillNamed(report, 'inner-skill').linkable, true)
})

test('flat markdown is discovered but cannot be linked as a directory', async () => {
  const root = await makeProject('flat-source')
  const source = await makeSourceDir(root)
  await writeFile(
    join(source, 'flat-skill.md'),
    '---\nname: flat-skill\ndescription: flat skill\n---\n',
    'utf8',
  )

  const report = await sourceReport(root)
  const flat = skillNamed(report, 'flat-skill')
  assert.equal(flat.state, 'unsupported-flat')
  assert.equal(flat.linkable, false)
  assert.equal(flat.target, source)
  assert.match(flat.error ?? '', /flat markdown/)
})

test('an underivable name is invalid and unlinkable', async () => {
  const root = await makeProject('invalid-source')
  const source = await makeSourceDir(root)
  const dir = join(source, '技能')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\ndescription: no name\n---\n', 'utf8')

  const report = await sourceReport(root)
  const invalid = report.sourceSkills?.[0]
  assert.equal(invalid?.state, 'invalid')
  assert.equal(invalid?.linkable, false)
  assert.match(invalid?.error ?? '', /cannot derive a DSH skill name/)
})

test('linked, disabled, foreign-link and real-content states map to .dsh entries', async () => {
  const root = await makeProject('skill-states')
  const source = await makeSourceDir(root)
  const linkedTarget = await writeSkill(source, 'linked-skill')
  const disabledTarget = await writeSkill(source, 'disabled-skill')
  await writeSkill(source, 'foreign-skill')
  await writeSkill(source, 'real-content')
  await writeSkill(source, 'available-skill')

  await linkProjectSkill(root, 'linked-skill', linkedTarget)
  await linkProjectSkill(root, 'disabled-skill', disabledTarget, false)
  await linkProjectSkill(root, 'foreign-skill', await writeSkill(join(base, 'other-sources'), 'foreign'))
  await writeSkill(project.projectSkillPath(root, 'real-content'), 'real-content')

  const report = await sourceReport(root)
  const linked = skillNamed(report, 'linked-skill')
  assert.equal(linked.state, 'linked')
  assert.equal(linked.linked, true)
  assert.equal(linked.linkName, 'linked-skill')

  const disabled = skillNamed(report, 'disabled-skill')
  assert.equal(disabled.state, 'disabled')
  assert.equal(disabled.disabled, true)
  assert.equal(disabled.linkName, 'disabled-skill')

  const foreign = skillNamed(report, 'foreign-skill')
  assert.equal(foreign.state, 'collision')
  assert.match(foreign.error ?? '', /already linked to/)

  const real = skillNamed(report, 'real-content')
  assert.equal(real.state, 'collision')
  assert.match(real.error ?? '', /user content/)

  assert.equal(skillNamed(report, 'available-skill').state, 'available')
})

test('cross-source same-name skills collide only when both sources are selected', async () => {
  const root = await makeProject('cross-source')
  const qoder = await makeSourceDir(root)
  const trae = await makeSourceDir(root, '.trae/skills')
  await writeSkill(qoder, 'same-name')
  await writeSkill(trae, 'same-name')
  await writeSkill(trae, 'trae-only')

  const both = await sourceReport(root, ['all'])
  const qoderSkill = skillNamed(both, 'same-name', 'qoder')
  const traeSkill = skillNamed(both, 'same-name', 'trae')
  assert.equal(qoderSkill.state, 'collision')
  assert.equal(traeSkill.state, 'collision')
  assert.deepEqual(qoderSkill.conflictWith, ['trae'])
  assert.deepEqual(traeSkill.conflictWith, ['qoder'])
  assert.equal(qoderSkill.linkable, true)
  assert.equal(skillNamed(both, 'trae-only', 'trae').state, 'available')

  const onlyQoder = await sourceReport(root, ['qoder'])
  assert.equal(skillNamed(onlyQoder, 'same-name', 'qoder').state, 'available')
})

test('discovery leaves the source tree byte-for-byte unchanged', async () => {
  const root = await makeProject('read-only-source')
  const source = await makeSourceDir(root)
  await writeSkill(source, 'bundle-skill')
  await writeFile(
    join(source, 'flat-skill.md'),
    '---\nname: flat-skill\ndescription: flat skill\n---\n',
    'utf8',
  )
  await writeFile(join(source, 'README.md'), '# docs\n', 'utf8')

  const beforeHash = await snapshotTree(source)
  const report = await sourceReport(root)
  assert.ok((report.sourceSkills?.length ?? 0) >= 2)
  assert.equal(await snapshotTree(source), beforeHash)
})

/* ------------------------------------------------------------------ */
/* Source link planning                                                */
/* ------------------------------------------------------------------ */

test('source link plan links available skills and keeps the source identity', async () => {
  const root = await makeProject('source-plan')
  const source = await makeSourceDir(root)
  const alpha = await writeSkill(source, 'alpha')
  const beta = await writeSkill(source, 'beta')
  const location = await project.resolveProjectSource(root, 'qoder-cn')
  assert.ok('config' in location)

  const plan = await project.planProjectSourceLink(root, location)
  assert.equal(plan.sourceId, 'qoder')
  assert.deepEqual(plan.sourceAliases, ['qoder-cn'])
  assert.deepEqual(
    plan.results.map((result) => [result.name, result.status, result.target]),
    [
      ['alpha', 'link', alpha],
      ['beta', 'link', beta],
    ],
  )
})

test('source link plan is unchanged for the same target and replaces a link inside the source', async () => {
  const root = await makeProject('source-plan-replace')
  const source = await makeSourceDir(root)
  const alpha = await writeSkill(source, 'alpha')
  const beta = await writeSkill(source, 'beta')
  const staleBeta = await writeSkill(source, 'stale-beta')
  await linkProjectSkill(root, 'alpha', alpha)
  await linkProjectSkill(root, 'beta', staleBeta)

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  const status = new Map(plan.results.map((result) => [result.name, result]))
  assert.equal(status.get('alpha')?.status, 'unchanged')
  assert.equal(status.get('beta')?.status, 'replace')
  assert.equal(status.get('beta')?.target, beta)
})

test('source link plan refuses foreign links, real content and disabled entries', async () => {
  const root = await makeProject('source-plan-collisions')
  const source = await makeSourceDir(root)
  await writeSkill(source, 'foreign-skill')
  await writeSkill(source, 'real-content')
  const disabledTarget = await writeSkill(source, 'disabled-skill')
  await writeSkill(source, 'available-skill')

  const outside = await writeSkill(join(base, 'foreign-sources'), 'foreign')
  await linkProjectSkill(root, 'foreign-skill', outside)
  await writeSkill(project.projectSkillPath(root, 'real-content'), 'real-content')
  await linkProjectSkill(root, 'disabled-skill', disabledTarget, false)

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  const status = new Map(plan.results.map((result) => [result.name, result]))

  assert.equal(status.get('foreign-skill')?.status, 'collision')
  assert.match(status.get('foreign-skill')?.error ?? '', /outside this source/)
  assert.equal(status.get('real-content')?.status, 'collision')
  assert.match(status.get('real-content')?.error ?? '', /user content/)
  assert.equal(status.get('disabled-skill')?.status, 'collision')
  assert.match(status.get('disabled-skill')?.error ?? '', /disabled entry/)
  assert.equal(status.get('available-skill')?.status, 'link')

  // Planning is read-only: the foreign link still points where it did.
  assert.equal(await realpath(project.projectSkillPath(root, 'foreign-skill')), await realpath(outside))
})

test('source mode refuses case-folded user content instead of replacing it', async (t) => {
  const root = await makeProject('source-case-real')
  const source = await makeSourceDir(root)
  await writeSkill(source, 'case-skill')
  const folded = project.projectSkillPath(root, 'CaseSkill')
  await mkdir(folded, { recursive: true })
  try {
    await lstat(project.projectSkillPath(root, 'case-skill'))
  } catch {
    t.skip('this filesystem is case-sensitive')
    return
  }

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  const result = plan.results.find((entry) => entry.name === 'case-skill')
  assert.equal(result?.status, 'collision')
  assert.match(result?.error ?? '', /user content/)

  // The collision is not merely cosmetic: executing the plan must not reach
  // `linkAt` for this name, which would delete the empty user directory.
  await project.applyProjectLink(plan, silentIO)
  assert.equal((await lstat(folded)).isDirectory(), true)
  assert.equal((await lstat(project.projectSkillPath(root, 'case-skill'))).isDirectory(), true)

  const report = await sourceReport(root)
  assert.equal(skillNamed(report, 'case-skill').state, 'collision')
})

test('source mode never repoints a case-folded link owned by another source', async (t) => {
  const root = await makeProject('source-case-link')
  const source = await makeSourceDir(root)
  await writeSkill(source, 'case-link')
  const outside = await writeSkill(join(base, 'foreign-case'), 'foreign-case')
  await linkProjectSkill(root, 'CaseLink', outside)
  try {
    await lstat(project.projectSkillPath(root, 'case-link'))
  } catch {
    t.skip('this filesystem is case-sensitive')
    return
  }

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  const result = plan.results.find((entry) => entry.name === 'case-link')
  assert.equal(result?.status, 'collision')
  assert.match(result?.error ?? '', /outside this source/)

  await project.applyProjectLink(plan, silentIO)
  assert.equal(
    await realpath(project.projectSkillPath(root, 'CaseLink')),
    await realpath(outside),
  )

  const report = await sourceReport(root)
  assert.equal(skillNamed(report, 'case-link').state, 'collision')
})

test('cross-source same-name keeps a linked row linked instead of collision', async () => {
  const root = await makeProject('source-cross-linked')
  const qoder = await makeSourceDir(root, '.qoder/skills')
  const qoderSkill = await writeSkill(qoder, 'linked-twin')
  const trae = await makeSourceDir(root, '.trae/skills')
  await writeSkill(trae, 'linked-twin')
  await linkProjectSkill(root, 'linked-twin', qoderSkill)

  const report = await sourceReport(root, ['all'])
  const qoderRow = skillNamed(report, 'linked-twin', 'qoder')
  const traeRow = skillNamed(report, 'linked-twin', 'trae')
  assert.equal(qoderRow.state, 'linked')
  assert.equal(qoderRow.linked, true)
  assert.equal(qoderRow.error, undefined)
  assert.equal(traeRow.state, 'collision')
})

test('source link plan reports flat markdown and duplicate names as unlinkable', async () => {
  const root = await makeProject('source-plan-invalid')
  const source = await makeSourceDir(root)
  await writeFile(
    join(source, 'flat-skill.md'),
    '---\nname: flat-skill\ndescription: flat skill\n---\n',
    'utf8',
  )
  for (const dirName of ['技能一', '技能二']) {
    const dir = join(source, dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'SKILL.md'),
      '---\nname: duplicate-name\ndescription: duplicate\n---\n',
      'utf8',
    )
  }

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  const flat = plan.results.find((result) => result.name === 'flat-skill')
  assert.equal(flat?.status, 'invalid')
  assert.match(flat?.error ?? '', /flat markdown/)
  const planned = plan.results.filter((result) => result.name === 'duplicate-name')
  assert.equal(planned.length, 2)
  assert.equal(planned[0]?.status, 'link')
  assert.equal(planned[1]?.status, 'collision')
  assert.match(planned[1]?.error ?? '', /already claims/)

  const report = await sourceReport(root)
  const duplicate = report.sourceSkills?.filter((skill) => skill.name === 'duplicate-name')
  assert.deepEqual(duplicate?.map((skill) => skill.state).sort(), ['available', 'collision'])
  assert.match(
    duplicate?.find((skill) => skill.state === 'collision')?.error ?? '',
    /already claims/,
  )
})

test('source link plan ignores a root SKILL.md in the source directory', async () => {
  const root = await makeProject('source-plan-root-marker')
  const source = await makeSourceDir(root)
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: container\ndescription: container marker\n---\n',
    'utf8',
  )
  await writeSkill(source, 'inner-skill')

  const location = await project.resolveProjectSource(root, 'qoder')
  assert.ok('config' in location)
  const plan = await project.planProjectSourceLink(root, location)
  assert.deepEqual(
    plan.results.map((result) => [result.name, result.status]),
    [['inner-skill', 'link']],
  )
})

/* ------------------------------------------------------------------ */
/* Project entry kind                                                  */
/* ------------------------------------------------------------------ */

test('projectEntryKind classifies active, disabled, link, files and missing entries', async () => {
  const root = await makeProject('entry-kind')
  const source = await makeSourceDir(root)
  const target = await writeSkill(source, 'target')

  assert.equal(await project.projectEntryKind(root, 'missing'), undefined)
  assert.equal(await project.projectEntryKind(root, '../escape'), undefined)

  await writeSkill(project.projectSkillPath(root, 'active-files'), 'active-files')
  assert.equal(await project.projectEntryKind(root, 'active-files'), 'files')

  await writeSkill(join(paths.projectDisabledSkillsDir(root), 'disabled-files'), 'disabled-files')
  assert.equal(await project.projectEntryKind(root, 'disabled-files'), 'files')

  await linkProjectSkill(root, 'active-link', target)
  assert.equal(await project.projectEntryKind(root, 'active-link'), 'link')

  await linkProjectSkill(root, 'disabled-link', target, false)
  assert.equal(await project.projectEntryKind(root, 'disabled-link'), 'link')
})

test('projectEntryKind lets the active root win a mixed active/disabled conflict', async () => {
  const root = await makeProject('entry-kind-mixed')
  const source = await makeSourceDir(root)
  const target = await writeSkill(source, 'target')

  await writeSkill(project.projectSkillPath(root, 'files-win'), 'files-win')
  await linkProjectSkill(root, 'files-win', target, false)
  assert.equal(await project.projectEntryKind(root, 'files-win'), 'files')

  await linkProjectSkill(root, 'link-win', target)
  await writeSkill(join(paths.projectDisabledSkillsDir(root), 'link-win'), 'link-win')
  assert.equal(await project.projectEntryKind(root, 'link-win'), 'link')
})

/** Stable hash of a directory tree: names, entry kinds and file bytes. */
async function snapshotTree(dir: string): Promise<string> {
  const lines: string[] = []
  async function walk(current: string, prefix: string): Promise<void> {
    let entries: Dirent[] = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const path = join(current, entry.name)
      const name = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      const stat = await lstat(path)
      if (stat.isSymbolicLink()) {
        lines.push(`${name} link:${await readlink(path)}`)
      } else if (stat.isDirectory()) {
        lines.push(`${name}/`)
        await walk(path, name)
      } else {
        lines.push(`${name}:${createHash('sha1').update(await readFile(path)).digest('hex')}`)
      }
    }
  }
  await walk(dir, '')
  return lines.join('\n')
}
