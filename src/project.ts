/**
 * Project-scope skills: links under `<projectRoot>/.dsh/skills/`.
 *
 * The DSH filesystem provider scans that directory at rank 100 — ahead of the
 * user-level root nexus otherwise maintains — so a link placed there shadows a
 * global skill of the same name without any registration step. This module is
 * therefore deliberately stateless: it scans, creates and removes links, and
 * keeps no record beyond the filesystem itself.
 *
 * The ownership rule that makes project scope safe:
 *
 *   - nexus only ever creates a link;
 *   - it only removes something it has proven to be a link (`isLinkAt`);
 *   - a real directory or file the user vendored into the project is reported
 *     and never touched.
 *
 * No manifest entry, clone or copy is involved, so none of the manifest lock,
 * migration or "stale projectRoot" failure modes apply.
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseFrontmatter } from './frontmatter.js'
import { sanitizeName } from './git.js'
import {
  hasCollision,
  isLinkAt,
  linkAt,
  readLinkEntryTarget,
  safeRealPath,
  unlinkAt,
} from './link.js'
import { withSkillFileLock } from './locks.js'
import { projectDisabledSkillsDir, projectSkillsDir, projectSourceSkillsDir } from './paths.js'
import { isValidSkillName, previewSkills } from './resolve.js'
import type { ParsedSkill } from './resolve.js'
import type { OpsIO } from './ops-io.js'

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/**
 * A clear refusal for a source directory nexus cannot link, or `undefined`.
 *
 * Windows junctions require a local absolute target: `symlink(..., 'junction')`
 * answers a UNC path (\servershare\…) with a raw `EPERM`, which reads like a
 * permissions problem rather than an unsupported target. The check is confined
 * to win32 because a leading `//` is an ordinary path elsewhere.
 */
export function projectSourceError(source: string): string | undefined {
  if (process.platform === 'win32' && /^[\\/]{2}[^\\/?]/.test(source)) {
    return (
      `Windows junctions cannot target a UNC path ("${source}"); ` +
      'map the share to a local drive and link that path instead'
    )
  }
  return undefined
}

/** Parsed metadata of a skill file, read-only. */
export interface ProjectSkillInfo {
  /** Catalog name: a valid frontmatter `name`, or a sanitized fallback. */
  name: string
  description: string
  skillFile: string
  resourceBase: string
  /** True when frontmatter carries a valid name and a non-empty description. */
  valid: boolean
  /** Frontmatter name that failed DSH's kebab-case rule, when one was present. */
  invalidName?: string
  /** Why this file is not a usable skill (missing name/description, unreadable). */
  error?: string
}

/** One entry found directly under `<projectRoot>/.dsh/skills/`. */
export interface ProjectSkillEntry {
  name: string
  /** Absolute path of the entry itself. */
  path: string
  /** `link` = a symlink/junction nexus can manage; `files` = user content. */
  kind: 'link' | 'files'
  /** Resolved (or recovered) link target; `null` for `files` and unrecoverable links. */
  target: string | null
  /** True when a link's target is missing or is not a directory. */
  dangling: boolean
  /** True for active entries; false for a link parked under `skills-disabled`. */
  enabled: boolean
  /** Read-only metadata parsed from the entry (or a link's target), when it is a skill. */
  skill: ProjectSkillInfo | null
}

/**
 * A skill **provided by the project folder itself** — the `SKILL.md` at the
 * root, one-level subdirectories, or flat `.md` files. This is the source side
 * of the project page: it is what `link --project` would link, and it is shown
 * even when the folder is not registered as a DSH workspace.
 */
export interface ProjectFolderSkill extends ProjectSkillInfo {
  /** True when an active link in `<root>/.dsh/skills` points at this resource base. */
  linked: boolean
  /** Name of the active or disabled link, or `null` when there is none. */
  linkName: string | null
  /** True when the only link for this resource base is parked as disabled. */
  disabled: boolean
}

/**
 * One platform whose project-level skills directory nexus discovers.
 *
 * The user-level `SOURCE_CONFIGS` in `external.ts` describes vendor home roots;
 * project-level layouts are a separate, deliberately small mapping because the
 * directory is relative to the project, not to the user's home. `aliases` let
 * the regional client names point at the same physical directory without
 * registering it twice.
 */
export interface ProjectSourceConfig {
  id: string
  label: string
  aliases: readonly string[]
  /** POSIX-style path relative to the project root. */
  relativeDir: string
}

/** Settled project-level platform sources: W1 then W2, in discovery order. */
export const PROJECT_SOURCE_CONFIGS: readonly ProjectSourceConfig[] = [
  {
    id: 'qoder',
    label: 'Qoder / Qoder CN',
    aliases: ['qoder-cn'],
    relativeDir: '.qoder/skills',
  },
  {
    id: 'trae',
    label: 'Trae / Trae CN',
    aliases: ['trae-cn'],
    relativeDir: '.trae/skills',
  },
  {
    id: 'shared',
    label: 'Shared (.agents)',
    aliases: [],
    relativeDir: '.agents/skills',
  },
  // W2: project-level layouts that differ from the user-level roots in
  // `external.ts` (notably copilot `.github/skills` and opencode
  // `.opencode/skills`). `codex` is deliberately absent: its project root is
  // `.agents/skills`, which belongs to `shared`. `workbuddy` stays out until
  // its project path is confirmed.
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    aliases: [],
    relativeDir: '.codebuddy/skills',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    aliases: [],
    relativeDir: '.claude/skills',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    aliases: [],
    relativeDir: '.github/skills',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    aliases: [],
    relativeDir: '.cursor/skills',
  },
  {
    id: 'opencode',
    label: 'opencode',
    aliases: [],
    relativeDir: '.opencode/skills',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    aliases: [],
    relativeDir: '.gemini/skills',
  },
  {
    id: 'zcode',
    label: 'ZCode',
    aliases: [],
    relativeDir: '.zcode/skills',
  },
  {
    id: 'augment',
    label: 'Augment',
    aliases: [],
    relativeDir: '.augment/skills',
  },
  // W3: the remaining independent project-level layouts. `codex` stays out
  // because `.agents/skills` is `shared`; `openclaw` is workspace-level
  // (`<workspace>/skills`) rather than project-level; `workbuddy` awaits a
  // confirmed project path.
  {
    id: 'kimi-code',
    label: 'Kimi Code',
    aliases: [],
    relativeDir: '.kimi-code/skills',
  },
  {
    id: 'pi',
    label: 'Pi',
    aliases: [],
    relativeDir: '.pi/skills',
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    aliases: [],
    relativeDir: '.windsurf/skills',
  },
]

/** Health of a platform source directory itself. */
export type ProjectSourceState =
  | 'ready'
  | 'missing'
  | 'not-a-directory'
  | 'unsafe'
  | 'duplicate'

export interface ProjectSourceInfo {
  id: string
  label: string
  aliases: string[]
  relativeDir: string
  dir: string
  /** True when the source path exists and is a directory. */
  present: boolean
  state: ProjectSourceState
  error?: string
  duplicateOf?: string
}

/** What discovery knows about one skill offered by a platform source. */
export type ProjectSourceSkillState =
  | 'available'
  | 'linked'
  | 'disabled'
  | 'collision'
  | 'invalid'
  | 'unsafe'
  | 'unsupported-flat'

export interface ProjectSourceSkill {
  source: string
  aliases: string[]
  /** Derived link name (or a display fallback when no name can be derived). */
  name: string
  /** Absolute resource base; `null` only for a result without a target. */
  target: string | null
  skillFile: string
  description: string
  valid: boolean
  /** False for `invalid`, `unsafe` and `unsupported-flat`. */
  linkable: boolean
  state: ProjectSourceSkillState
  error?: string
  linked: boolean
  disabled: boolean
  /** Name of the existing link when `linked`/`disabled`, else `null`. */
  linkName: string | null
  /** Other selected source IDs deriving the same link name. */
  conflictWith?: string[]
}

export interface ProjectSourceLocation {
  config: ProjectSourceConfig
  dir: string
  canonicalDir: string
}

export type ProjectSourceErrorCode =
  | 'unknown-source'
  | 'missing'
  | 'not-a-directory'
  | 'unsafe'
  | 'unsupported-source'

export interface ProjectSourceResolutionError {
  error: string
  code: ProjectSourceErrorCode
}

/** Result of moving a project link between active and disabled. */
export type ProjectToggleStatus =
  | 'enabled'
  | 'disabled'
  | 'already-enabled'
  | 'already-disabled'
  | 'not-found'
  | 'not-a-link'
  | 'collision'
  | 'failed'

/** The project page's one read-only report. */
export interface ProjectReport {
  projectRoot: string
  folderSkills: ProjectFolderSkill[]
  entries: ProjectSkillEntry[]
  /** Present only when platform-source discovery was requested. */
  sources?: ProjectSourceInfo[]
  sourceSkills?: ProjectSourceSkill[]
}

/**
 * What `planProjectLink` decided for one discovered skill:
 *
 *   - `link`      — nothing at the name yet, a link will be created;
 *   - `replace`   — a link (possibly dangling) already owns the name;
 *   - `unchanged` — a link already points at exactly this directory;
 *   - `collision` — a real directory/file owns the name, or two skills in the
 *                    same scan derive the same name;
 *   - `invalid`   — no DSH-valid name can be derived.
 */
export type ProjectLinkStatus = 'link' | 'replace' | 'unchanged' | 'collision' | 'invalid'

export interface ProjectLinkResult {
  name: string
  target: string | null
  status: ProjectLinkStatus
  /** Set when the entry cannot be (or failed to be) linked. */
  error?: string
}

export interface ProjectLinkPlan {
  root: string
  source: string
  results: ProjectLinkResult[]
  /** Set for a platform-source plan (`link --project --from`). */
  sourceId?: string
  sourceAliases?: string[]
}

/**
 * Result of moving a **real** (non-link) entry between the active and
 * disabled project roots. Deliberately a separate union from
 * `ProjectToggleStatus`: `not-files` means "this is a link, use the link
 * toggle", which is the exact opposite of the link function's `not-a-link`.
 */
export type ProjectFilesToggleStatus =
  | 'enabled'
  | 'disabled'
  | 'already-enabled'
  | 'already-disabled'
  | 'not-found'
  | 'not-files'
  | 'collision'
  | 'failed'

/** One real (non-link) entry under `<projectRoot>/.dsh/skills{,-disabled}`. */
export interface ProjectFileEntry {
  name: string
  /** Absolute path of the real directory or flat markdown file. */
  path: string
  /** True for entries under `.dsh/skills`, false for `.dsh/skills-disabled`. */
  enabled: boolean
  skill: ProjectSkillInfo | null
}

export interface ProjectLinkSummary {
  linked: number
  replaced: number
  unchanged: number
  failed: number
}

export type ProjectRemoveStatus = 'removed' | 'not-found' | 'not-a-link'

/** What kind of entry currently occupies a name in the project skills roots. */
export type ProjectEntryKind = 'link' | 'files'

/* ------------------------------------------------------------------ */
/* Listing                                                             */
/* ------------------------------------------------------------------ */

/** Absolute path of one entry in the project skills root. */
export function projectSkillPath(root: string, name: string): string {
  return join(projectSkillsDir(root), name)
}

/**
 * Scan `<projectRoot>/.dsh/skills/` (one level, like the provider) and
 * classify every entry by what is on disk.
 *
 * A link is `dangling` when its target cannot be resolved or is not a
 * directory. The target string is still reported whenever `readlink` can
 * recover it, so a link whose directory was deleted remains diagnosable rather
 * than anonymous. Missing/unreadable roots list as empty — a project with no
 * project skills is normal, not an error.
 */
export async function listProjectSkills(root: string): Promise<ProjectSkillEntry[]> {
  const scans = [
    { dir: projectSkillsDir(root), enabled: true },
    { dir: projectDisabledSkillsDir(root), enabled: false },
  ]
  const entries: ProjectSkillEntry[] = []
  const seen = new Set<string>()

  for (const { dir, enabled } of scans) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      // The active root wins if both roots somehow carry the same name.
      if (seen.has(name)) continue
      seen.add(name)
      const path = join(dir, name)
      if (!(await isLinkAt(path))) {
        const skill = await readSkillInfo(path)
        entries.push({ name, path, kind: 'files', target: null, dangling: false, enabled, skill })
        continue
      }
      const target = (await readLinkEntryTarget(path)) ?? null
      const dangling = await isDangling(target)
      const skill = target !== null && !dangling ? await readSkillInfo(target) : null
      entries.push({ name, path, kind: 'link', target, dangling, enabled, skill })
    }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return entries
}

/** True when a link target is unusable: absent, or not a directory. */
async function isDangling(target: string | null): Promise<boolean> {
  if (target === null) return true
  try {
    return !(await stat(target)).isDirectory()
  } catch {
    return true
  }
}

/**
 * Read one project entry by the exact path a link plan is about to use.
 *
 * `listProjectSkills` keys its result by the `readdir` name. Link names are
 * sanitized to lower case, so on a case-insensitive filesystem a derived name
 * can address an existing `MySkill` entry while the map only knows `MySkill`.
 * `linkAt` would then treat the name as free and replace that entry — deleting
 * an empty user directory or repointing a link owned by another source. This
 * probe lets the planner and the discovery report ask the filesystem for the
 * path they actually mean.
 */
async function projectEntryAt(
  root: string,
  name: string,
  enabled: boolean,
): Promise<ProjectSkillEntry | undefined> {
  const path = join(enabled ? projectSkillsDir(root) : projectDisabledSkillsDir(root), name)
  if (!(await existsAt(path))) return undefined
  if (!(await isLinkAt(path))) {
    return { name, path, kind: 'files', target: null, dangling: false, enabled, skill: null }
  }
  const target = (await readLinkEntryTarget(path)) ?? null
  return {
    name,
    path,
    kind: 'link',
    target,
    dangling: await isDangling(target),
    enabled,
    skill: null,
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function existsAt(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Read the skill metadata at `path` without writing anything.
 *
 * A directory is a bundle when it carries `SKILL.md`; a top-level `.md` file is
 * a flat skill. Anything else is not a skill and returns `null`, which lets the
 * caller keep listing it as user content instead of dropping it from view.
 */
async function readSkillInfo(path: string): Promise<ProjectSkillInfo | null> {
  let skillFile: string
  let resourceBase: string
  let bundle: boolean
  try {
    const st = await stat(path)
    if (st.isDirectory()) {
      bundle = true
      resourceBase = path
      skillFile = join(path, 'SKILL.md')
      if (!(await isFile(skillFile))) return null
    } else if (st.isFile() && path.toLowerCase().endsWith('.md')) {
      bundle = false
      skillFile = path
      resourceBase = dirname(path)
    } else {
      return null
    }
  } catch {
    return null
  }
  return readSkillFile(skillFile, resourceBase, bundle)
}

/** Parse one `SKILL.md` (or flat `.md`) into display metadata, never throwing. */
async function readSkillFile(
  skillFile: string,
  resourceBase: string,
  bundle: boolean,
): Promise<ProjectSkillInfo> {
  let raw: string
  try {
    raw = await readFile(skillFile, 'utf8')
  } catch {
    return {
      name: '',
      description: '',
      skillFile,
      resourceBase,
      valid: false,
      error: 'skill file is unreadable',
    }
  }

  const { frontmatter, description } = parseFrontmatter(raw)
  const fmName = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : ''
  const fallbackRaw = bundle ? basename(resourceBase) : basename(skillFile).replace(/\.md$/i, '')
  const name = isValidSkillName(fmName) ? fmName : sanitizeName(fallbackRaw)
  const valid = isValidSkillName(fmName) && description.length > 0
  const error = !isValidSkillName(fmName)
    ? fmName.length > 0
      ? `invalid frontmatter name "${fmName}"`
      : 'missing frontmatter name'
    : description.length === 0
      ? 'missing frontmatter description'
      : undefined

  return {
    name,
    description,
    skillFile,
    resourceBase,
    valid,
    ...(fmName.length > 0 && !isValidSkillName(fmName) ? { invalidName: fmName } : {}),
    ...(error === undefined ? {} : { error }),
  }
}

/** Turn one scanned folder skill into display metadata plus its link state. */
function folderSkillFromParsed(
  skill: ParsedSkill,
  activeLink: string | null,
  disabledLink: string | null,
): ProjectFolderSkill {
  const derived = deriveName(skill)
  const fallback = 'name' in derived ? derived.name : sanitizeName(basename(skill.resourceBase))
  const name = isValidSkillName(skill.name) ? skill.name : fallback
  const valid = isValidSkillName(skill.name) && skill.description.length > 0
  const error = !isValidSkillName(skill.name)
    ? skill.invalidName !== undefined
      ? `invalid frontmatter name "${skill.invalidName}"`
      : 'missing frontmatter name'
    : skill.description.length === 0
      ? 'missing frontmatter description'
      : undefined

  return {
    name,
    description: skill.description,
    skillFile: skill.skillFile,
    resourceBase: skill.resourceBase,
    valid,
    ...(skill.invalidName === undefined ? {} : { invalidName: skill.invalidName }),
    ...(error === undefined ? {} : { error }),
    linked: activeLink !== null,
    linkName: activeLink ?? disabledLink,
    disabled: activeLink === null && disabledLink !== null,
  }
}

/**
 * Scan the project folder's **own** skills (root `SKILL.md`, one-level
 * subdirectories, flat `.md` files) and mark which ones already have a link in
 * `<root>/.dsh/skills`. Read-only: this is the source side of the page, not a
 * managed project entry.
 */
export async function scanProjectFolder(
  root: string,
  entries?: ProjectSkillEntry[],
): Promise<ProjectFolderSkill[]> {
  const projectRoot = resolve(root)
  const listed = entries ?? (await listProjectSkills(projectRoot))
  const activeByTarget = new Map<string, string>()
  const disabledByTarget = new Map<string, string>()
  for (const entry of listed) {
    if (entry.kind !== 'link' || entry.target === null) continue
    const key = await safeRealPath(entry.target)
    if (entry.enabled) activeByTarget.set(key, entry.name)
    else disabledByTarget.set(key, entry.name)
  }

  const skills = await previewSkills(projectRoot)
  const out: ProjectFolderSkill[] = []
  for (const skill of skills) {
    const key = await safeRealPath(skill.resourceBase)
    out.push(
      folderSkillFromParsed(
        skill,
        activeByTarget.get(key) ?? null,
        disabledByTarget.get(key) ?? null,
      ),
    )
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

/** One read-only report for the project page: folder sources plus installed entries. */
export async function projectReport(
  root: string,
  options: { sources?: readonly ProjectSourceConfig[] } = {},
): Promise<ProjectReport> {
  const projectRoot = resolve(root)
  const entries = await listProjectSkills(projectRoot)
  const folderSkills = await scanProjectFolder(projectRoot, entries)
  const report: ProjectReport = { projectRoot, folderSkills, entries }
  if (options.sources !== undefined) {
    const discovery = await discoverProjectSourceSkills(projectRoot, options.sources, entries)
    report.sources = discovery.sources
    report.sourceSkills = discovery.sourceSkills
  }
  return report
}

/* ------------------------------------------------------------------ */
/* Platform project sources                                            */
/* ------------------------------------------------------------------ */

/**
 * Every accepted project-source ID, canonical first then aliases, in mapping
 * order. Kept separate so help text, completions and error messages all list
 * the same set the resolver accepts.
 */
export const PROJECT_SOURCE_IDS: readonly string[] = PROJECT_SOURCE_CONFIGS.flatMap(
  (config) => [config.id, ...config.aliases],
)

/**
 * Validate a `list --sources` selection.
 *
 * `all` expands to every mapping and must stand alone; any other value is a
 * canonical ID or an alias. The result keeps mapping order rather than input
 * order and removes duplicates, so two aliases of one physical directory never
 * produce a second discovery item.
 */
export function resolveProjectSourceSelection(
  raw: readonly string[],
): { configs: ProjectSourceConfig[] } | { error: string; valid: string[] } {
  const valid = [...PROJECT_SOURCE_IDS]
  if (raw.length === 0) {
    return { error: `no project source selected — choose one of: ${valid.join(', ')}`, valid }
  }
  const unknown = raw.filter((id) => id !== 'all' && !valid.includes(id))
  if (unknown.length > 0) {
    return {
      error: `unknown project source "${unknown[0]}" — supported project sources: ${valid.join(', ')}`,
      valid,
    }
  }
  if (raw.includes('all') && raw.length > 1) {
    return { error: '"all" must be the only project source selected', valid }
  }
  if (raw.length === 1 && raw[0] === 'all') {
    return { configs: [...PROJECT_SOURCE_CONFIGS] }
  }

  const selected = new Set(raw)
  const configs = PROJECT_SOURCE_CONFIGS.filter(
    (config) => selected.has(config.id) || config.aliases.some((alias) => selected.has(alias)),
  )
  return { configs: [...configs] }
}

/**
 * Resolve one project source for linking. Unlike selection this refuses `all`:
 * a link operation has one physical source directory. Every failure carries a
 * machine-readable code so the CLI and HTTP layer can keep their distinct exit
 * codes and error responses.
 */
export async function resolveProjectSource(
  projectRoot: string,
  id: string,
): Promise<ProjectSourceLocation | ProjectSourceResolutionError> {
  const valid = [...PROJECT_SOURCE_IDS]
  if (id === 'all') {
    return {
      error: '"all" is only valid for discovery — link one project source at a time',
      code: 'unknown-source',
    }
  }
  const config = PROJECT_SOURCE_CONFIGS.find(
    (candidate) => candidate.id === id || candidate.aliases.includes(id),
  )
  if (config === undefined) {
    return {
      error: `unknown project source "${id}" — supported project sources: ${valid.join(', ')}`,
      code: 'unknown-source',
    }
  }

  const root = resolve(projectRoot)
  const dir = projectSourceSkillsDir(root, config.relativeDir)
  const unsupported = projectSourceError(dir)
  if (unsupported !== undefined) {
    return { error: unsupported, code: 'unsupported-source' }
  }

  try {
    await lstat(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { error: `project source "${id}" has no directory at ${dir}`, code: 'missing' }
    }
    return {
      error: `cannot inspect project source "${id}" at ${dir}: ${describeError(err)}`,
      code: 'unsafe',
    }
  }

  let resolvedStat: Awaited<ReturnType<typeof stat>>
  try {
    resolvedStat = await stat(dir)
  } catch (err) {
    return {
      error: `project source "${id}" at ${dir} cannot be resolved: ${describeError(err)}`,
      code: 'unsafe',
    }
  }
  if (!resolvedStat.isDirectory()) {
    return { error: `project source "${id}" is not a directory: ${dir}`, code: 'not-a-directory' }
  }

  let canonicalDir: string
  try {
    canonicalDir = await realpath(dir)
  } catch (err) {
    return {
      error: `project source "${id}" at ${dir} cannot be resolved: ${describeError(err)}`,
      code: 'unsafe',
    }
  }
  const projectCanonical = await safeRealPath(root)
  if (!isPathWithin(projectCanonical, canonicalDir)) {
    return {
      error: `project source "${id}" resolves outside the project root (${canonicalDir})`,
      code: 'unsafe',
    }
  }

  return { config, dir, canonicalDir }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Path containment without string-prefix guessing: both sides are expected to
 * be canonical so Windows case folding, 8.3 names and parent links are already
 * normalized. A sibling whose name merely starts with `..` stays inside.
 */
function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

interface ProjectSourceDiscovery {
  sources: ProjectSourceInfo[]
  sourceSkills: ProjectSourceSkill[]
}

/**
 * Read-only discovery of every selected platform source.
 *
 * The source tree is never written: `lstat`/`realpath`/`readdir`/`readFile`
 * only. A source directory that is missing is a normal state, while a directory
 * that resolves outside the project (a hostile junction, say) is `unsafe` and
 * yields no skills. Duplicate physical directories are discovered once.
 */
async function discoverProjectSourceSkills(
  root: string,
  configs: readonly ProjectSourceConfig[],
  entries: ProjectSkillEntry[],
): Promise<ProjectSourceDiscovery> {
  const projectCanonical = await safeRealPath(root)
  const activeByName = new Map<string, ProjectSkillEntry>()
  const disabledByName = new Map<string, ProjectSkillEntry>()
  for (const entry of entries) {
    if (entry.enabled) activeByName.set(entry.name, entry)
    else disabledByName.set(entry.name, entry)
  }

  const sources: ProjectSourceInfo[] = []
  const sourceSkills: ProjectSourceSkill[] = []
  const firstByCanonical = new Map<string, string>()

  for (const config of configs) {
    const dir = projectSourceSkillsDir(root, config.relativeDir)
    const base = {
      id: config.id,
      label: config.label,
      aliases: [...config.aliases],
      relativeDir: config.relativeDir,
      dir,
    }

    // A UNC project root cannot be a junction target on Windows. The resolver
    // already refuses it for linking; discovery must not advertise `ready` and
    // list skills that can never be linked.
    const unsupported = projectSourceError(dir)
    if (unsupported !== undefined) {
      sources.push({ ...base, present: false, state: 'unsafe', error: unsupported })
      continue
    }

    try {
      await lstat(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        sources.push({ ...base, present: false, state: 'missing' })
      } else {
        sources.push({
          ...base,
          present: false,
          state: 'unsafe',
          error: `cannot inspect source directory: ${describeError(err)}`,
        })
      }
      continue
    }

    let resolvedStat: Awaited<ReturnType<typeof stat>>
    try {
      resolvedStat = await stat(dir)
    } catch (err) {
      // lstat saw something but it cannot be followed — a dangling junction is
      // unsafe, not missing: the project carries a broken marker.
      sources.push({
        ...base,
        present: false,
        state: 'unsafe',
        error: `source directory cannot be resolved: ${describeError(err)}`,
      })
      continue
    }
    if (!resolvedStat.isDirectory()) {
      sources.push({
        ...base,
        present: false,
        state: 'not-a-directory',
        error: 'source path exists but is not a directory',
      })
      continue
    }

    let canonicalDir: string
    try {
      canonicalDir = await realpath(dir)
    } catch (err) {
      sources.push({
        ...base,
        present: false,
        state: 'unsafe',
        error: `source directory cannot be resolved: ${describeError(err)}`,
      })
      continue
    }
    if (!isPathWithin(projectCanonical, canonicalDir)) {
      sources.push({
        ...base,
        present: true,
        state: 'unsafe',
        error: 'source directory resolves outside the project',
      })
      continue
    }

    const duplicateOf = firstByCanonical.get(canonicalDir)
    if (duplicateOf !== undefined) {
      sources.push({ ...base, present: true, state: 'duplicate', duplicateOf })
      continue
    }
    firstByCanonical.set(canonicalDir, config.id)
    sources.push({ ...base, present: true, state: 'ready' })

    const parsed = await previewSkills(dir, { includeRoot: false })
    const group: ProjectSourceSkill[] = []
    const claimed = new Map<string, string>()
    for (const skill of parsed) {
      const result = await sourceSkillFromParsed(
        root,
        config,
        dir,
        canonicalDir,
        skill,
        activeByName,
        disabledByName,
      )
      // Two bundles in one source can derive the same link name (the planner
      // rejects the second one); the report must not advertise both as
      // linkable. Invalid/unsafe/flat rows never claim a name, mirroring the
      // planner's order.
      if (
        result.state !== 'invalid' &&
        result.state !== 'unsafe' &&
        result.state !== 'unsupported-flat'
      ) {
        const previous = claimed.get(result.name)
        if (previous !== undefined) {
          result.state = 'collision'
          result.error = `another skill in this source already claims "${result.name}" (${previous})`
        } else {
          claimed.set(result.name, result.target ?? result.name)
        }
      }
      group.push(result)
    }
    group.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    sourceSkills.push(...group)
  }

  // Cross-source pre-check: only selected sources participate. A same-name pair
  // is reported on both sides; the plan itself still guards same-source twins.
  const byName = new Map<string, ProjectSourceSkill[]>()
  for (const skill of sourceSkills) {
    // Only rows that are still free participate. A linked/disabled/collision
    // row already has a verdict from `sourceSkillFromParsed`; overwriting it
    // would produce `linked: true, state: "collision"`.
    if (!skill.linkable || skill.state !== 'available') continue
    const list = byName.get(skill.name)
    if (list === undefined) byName.set(skill.name, [skill])
    else list.push(skill)
  }
  for (const [name, list] of byName) {
    const ids = [...new Set(list.map((skill) => skill.source))]
    if (ids.length < 2) continue
    for (const skill of list) {
      const others = ids.filter((id) => id !== skill.source)
      skill.state = 'collision'
      skill.error = `link name "${name}" is also provided by ${others.join(', ')}`
      skill.conflictWith = others
    }
  }

  return { sources, sourceSkills }
}

/** Turn one parsed container skill into its source/link state. */
async function sourceSkillFromParsed(
  root: string,
  config: ProjectSourceConfig,
  dir: string,
  canonicalDir: string,
  skill: ParsedSkill,
  activeByName: ReadonlyMap<string, ProjectSkillEntry>,
  disabledByName: ReadonlyMap<string, ProjectSkillEntry>,
): Promise<ProjectSourceSkill> {
  const derived = deriveName(skill)
  const name = 'name' in derived ? derived.name : displaySourceSkillName(skill)
  const result: ProjectSourceSkill = {
    source: config.id,
    aliases: [...config.aliases],
    name,
    target: skill.resourceBase,
    skillFile: skill.skillFile,
    description: skill.description,
    valid: isValidSkillName(skill.name) && skill.description.length > 0,
    linkable: true,
    state: 'available',
    linked: false,
    disabled: false,
    linkName: null,
  }

  const skillFileCanonical = await safeRealPath(skill.skillFile)
  const resourceCanonical = await safeRealPath(skill.resourceBase)
  if (!isPathWithin(canonicalDir, skillFileCanonical) || !isPathWithin(canonicalDir, resourceCanonical)) {
    result.state = 'unsafe'
    result.linkable = false
    result.error = 'skill path resolves outside the source directory'
    return result
  }

  if (skill.resourceBase === dir) {
    result.state = 'unsupported-flat'
    result.linkable = false
    result.error = 'flat markdown skills cannot be linked as directories'
    return result
  }

  if ('error' in derived) {
    result.state = 'invalid'
    result.linkable = false
    result.error = derived.error
    return result
  }

  const active =
    activeByName.get(name) ?? (await projectEntryAt(root, name, true))
  if (active !== undefined) {
    const activeCanonical =
      active.kind === 'link' && active.target !== null
        ? await safeRealPath(active.target)
        : ''
    const exact = activeCanonical === resourceCanonical
    if (exact) {
      result.state = 'linked'
      result.linked = true
      result.linkName = active.name
    } else {
      result.state = 'collision'
      const insideSource =
        activeCanonical.length > 0 && isPathWithin(canonicalDir, activeCanonical)
      result.error =
        active.kind === 'link'
          ? insideSource
            ? `"${active.name}" is linked to another bundle in this source; linking this source will repoint it`
            : `"${active.name}" is already linked to ${active.target ?? 'an unresolvable target'}`
          : `user content already exists at .dsh/skills/${active.name}`
    }
    return result
  }

  const disabled =
    disabledByName.get(name) ?? (await projectEntryAt(root, name, false))
  if (disabled !== undefined) {
    const exact =
      disabled.kind === 'link' &&
      disabled.target !== null &&
      (await safeRealPath(disabled.target)) === resourceCanonical
    if (exact) {
      result.state = 'disabled'
      result.disabled = true
      result.linkName = disabled.name
    } else {
      result.state = 'collision'
      result.error = `a disabled entry named "${disabled.name}" already exists — enable or remove it first`
    }
  }
  return result
}

/** Display name for a source skill that yields no linkable name. */
function displaySourceSkillName(skill: ParsedSkill): string {
  const raw =
    basename(skill.skillFile).toLowerCase() === 'skill.md'
      ? basename(skill.resourceBase)
      : basename(skill.skillFile).replace(/\.md$/i, '')
  return skill.invalidName ?? sanitizeName(raw)
}

/* ------------------------------------------------------------------ */
/* Linking                                                             */
/* ------------------------------------------------------------------ */

/**
 * Derive the link name for one discovered skill.
 *
 * The link **entry name** is a filesystem key; DSH's catalog name comes from
 * the frontmatter `name`, which may differ. Nexus prefers the directory name
 * so a link stays stable when frontmatter is normalized later, and falls back
 * to the frontmatter name when the directory has nothing usable. Layouts map as:
 *
 *   - `<root>/SKILL.md`      → the root directory's name;
 *   - `<root>/<dir>/SKILL.md` → `<dir>`;
 *   - `<root>/<file>.md`      → the file stem.
 *
 * Only when that directory name has nothing a DSH name can be built from (a
 * fully non-ASCII directory, say) does the frontmatter name become the fallback
 * — `sanitizeName` would otherwise collapse every such directory to `skill`
 * and make them collide.
 */
function deriveName(skill: ParsedSkill): { name: string } | { error: string } {
  const file = basename(skill.skillFile)
  const raw =
    file.toLowerCase() === 'skill.md'
      ? basename(skill.resourceBase)
      : file.replace(/\.md$/i, '')

  if (/[a-z0-9]/.test(raw.toLowerCase())) return { name: sanitizeName(raw) }
  if (skill.name.length > 0) return { name: sanitizeName(skill.name) }
  return {
    error:
      `cannot derive a DSH skill name from "${raw}" — ` +
      'rename the directory or give the skill a valid frontmatter name',
  }
}

/**
 * Build a link plan without touching the filesystem.
 *
 * The first skill that claims a name wins; a second one deriving the same name
 * in the same scan is reported as a collision instead of silently overwriting
 * the first (the two skills have different targets, so no order-independent
 * answer exists). An existing link is `replace` unless it already points at
 * the same directory; user content is always `collision`.
 */
export async function planProjectLink(root: string, sourceDir: string): Promise<ProjectLinkPlan> {
  const projectRoot = resolve(root)
  const source = resolve(sourceDir)
  const unsupported = projectSourceError(source)
  if (unsupported !== undefined) {
    // Reported as a plan result rather than thrown: the CLI and the HTTP route
    // both render results, so one shape carries "cannot link this directory".
    return {
      root: projectRoot,
      source,
      results: [
        {
          name: sanitizeName(basename(source)),
          target: source,
          status: 'invalid',
          error: unsupported,
        },
      ],
    }
  }
  const dir = projectSkillsDir(projectRoot)
  const skills = await previewSkills(source)

  const results: ProjectLinkResult[] = []
  const claimed = new Map<string, string>()

  for (const skill of skills) {
    const derived = deriveName(skill)
    if ('error' in derived) {
      results.push({ name: basename(skill.resourceBase), target: skill.resourceBase, status: 'invalid', error: derived.error })
      continue
    }

    const name = derived.name
    const target = skill.resourceBase
    const previous = claimed.get(name)
    if (previous !== undefined) {
      results.push({
        name,
        target,
        status: 'collision',
        error: `another skill in this scan already claims "${name}" (${previous})`,
      })
      continue
    }
    claimed.set(name, target)

    const linkPath = join(dir, name)
    if (await hasCollision(name, dir)) {
      results.push({
        name,
        target,
        status: 'collision',
        error: `a real directory or file already exists at ${linkPath} — refusing to replace user content`,
      })
      continue
    }
    if (await isLinkAt(linkPath)) {
      const current = await readLinkEntryTarget(linkPath)
      const unchanged =
        current !== undefined &&
        (await safeRealPath(current)) === (await safeRealPath(target))
      results.push({ name, target, status: unchanged ? 'unchanged' : 'replace' })
      continue
    }
    results.push({ name, target, status: 'link' })
  }

  return { root: projectRoot, source, results }
}

/**
 * Build a link plan for one platform project source.
 *
 * Source mode is deliberately stricter than directory mode: an existing link
 * is only replaceable when its canonical target stays inside this source
 * directory. A live or dangling link that points anywhere else is a collision,
 * as is a real entry or a same-named disabled entry — the user's other sources
 * must never be repointed by linking this one. `planProjectLink`'s directory
 * mode keeps its historical `replace` behaviour untouched.
 *
 * Flat markdown is reported `invalid` rather than linked to the source
 * directory, because a flat skill has no directory of its own to junction.
 */
export async function planProjectSourceLink(
  root: string,
  location: ProjectSourceLocation,
): Promise<ProjectLinkPlan> {
  const projectRoot = resolve(root)
  const dir = projectSkillsDir(projectRoot)
  const entries = await listProjectSkills(projectRoot)
  const activeByName = new Map<string, ProjectSkillEntry>()
  const disabledByName = new Map<string, ProjectSkillEntry>()
  for (const entry of entries) {
    if (entry.enabled) activeByName.set(entry.name, entry)
    else disabledByName.set(entry.name, entry)
  }

  const skills = await previewSkills(location.dir, { includeRoot: false })
  const results: ProjectLinkResult[] = []
  const claimed = new Map<string, string>()

  for (const skill of skills) {
    const derived = deriveName(skill)
    if ('error' in derived) {
      results.push({
        name: basename(skill.resourceBase),
        target: skill.resourceBase,
        status: 'invalid',
        error: derived.error,
      })
      continue
    }

    const name = derived.name
    const target = skill.resourceBase
    if (target === location.dir) {
      results.push({
        name,
        target,
        status: 'invalid',
        error: 'flat markdown skills cannot be linked as directories',
      })
      continue
    }

    const resourceCanonical = await safeRealPath(target)
    const skillFileCanonical = await safeRealPath(skill.skillFile)
    if (
      !isPathWithin(location.canonicalDir, resourceCanonical) ||
      !isPathWithin(location.canonicalDir, skillFileCanonical)
    ) {
      results.push({
        name,
        target,
        status: 'invalid',
        error: 'skill path resolves outside the source directory',
      })
      continue
    }

    const previous = claimed.get(name)
    if (previous !== undefined) {
      results.push({
        name,
        target,
        status: 'collision',
        error: `another skill in this source already claims "${name}" (${previous})`,
      })
      continue
    }
    claimed.set(name, target)

    const disabled =
      disabledByName.get(name) ?? (await projectEntryAt(projectRoot, name, false))
    if (disabled !== undefined) {
      results.push({
        name,
        target,
        status: 'collision',
        error: `a disabled entry named "${disabled.name}" already exists — enable or remove it first`,
      })
      continue
    }

    const active =
      activeByName.get(name) ?? (await projectEntryAt(projectRoot, name, true))
    if (active === undefined) {
      results.push({ name, target, status: 'link' })
      continue
    }
    if (active.kind !== 'link') {
      results.push({
        name,
        target,
        status: 'collision',
        error: `user content already exists at ${join(dir, name)} — refusing to replace it`,
      })
      continue
    }
    if (active.target === null) {
      results.push({
        name,
        target,
        status: 'collision',
        error: `"${active.name}" is a link whose target cannot be recovered — remove it first`,
      })
      continue
    }

    const currentCanonical = await safeRealPath(active.target)
    if (currentCanonical === resourceCanonical) {
      results.push({ name, target, status: 'unchanged' })
    } else if (isPathWithin(location.canonicalDir, currentCanonical)) {
      results.push({ name, target, status: 'replace' })
    } else {
      results.push({
        name,
        target,
        status: 'collision',
        error: `"${active.name}" is already linked outside this source (${active.target}) — remove it first`,
      })
    }
  }

  return {
    root: projectRoot,
    source: location.dir,
    results,
    sourceId: location.config.id,
    sourceAliases: [...location.config.aliases],
  }
}

/**
 * Execute a plan: create one link per `link`/`replace` result.
 *
 * Each name is written under its own cross-process lock so a CLI invocation and
 * a panel request for the same project + skill cannot interleave. The lock key
 * mixes a hash of the canonical project root with the skill name, because two
 * projects may legitimately link the same skill name at the same time. A
 * failure is recorded on its result instead of aborting the batch — the caller
 * reports per-item outcomes and derives the exit code from them.
 */
export async function applyProjectLink(plan: ProjectLinkPlan, io: OpsIO): Promise<ProjectLinkPlan> {
  const dir = projectSkillsDir(plan.root)
  const rootTag = await projectLockTag(plan.root)

  for (const result of plan.results) {
    if (result.status !== 'link' && result.status !== 'replace') continue
    if (result.target === null) {
      result.error = 'no target directory'
      continue
    }
    io.progress('linking', `${result.name} → ${result.target}`)
    try {
      await withSkillFileLock(`${rootTag}-${result.name}`, () =>
        linkAt(join(dir, result.name), result.target!),
      )
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err)
    }
  }

  return plan
}

/** Count a plan's outcomes (a result that carries an error counts as failed). */
export function summarizeProjectLink(plan: ProjectLinkPlan): ProjectLinkSummary {
  const summary: ProjectLinkSummary = { linked: 0, replaced: 0, unchanged: 0, failed: 0 }
  for (const result of plan.results) {
    if (result.error !== undefined) summary.failed++
    else if (result.status === 'link') summary.linked++
    else if (result.status === 'replace') summary.replaced++
    else if (result.status === 'unchanged') summary.unchanged++
    else summary.failed++
  }
  return summary
}

/** Canonical-root tag that keeps two projects' locks independent. */
async function projectLockTag(root: string): Promise<string> {
  return createHash('sha1').update(await safeRealPath(root)).digest('hex').slice(0, 12)
}

/* ------------------------------------------------------------------ */
/* Removing                                                            */
/* ------------------------------------------------------------------ */

/**
 * True when `name` can only address one direct child of the project skills
 * root. Rejects separators and dot segments before any path is joined, so a
 * request can never walk out of the root.
 */
function isDirectChildName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\')
}

/**
 * Classify the entry named `name` across the active and disabled project roots.
 *
 * The active root wins when both carry the same name, mirroring
 * `listProjectSkills`. A proven link reports `link`; anything else that exists
 * at the path is user content (`files`). Absent names and non-direct child names
 * report `undefined`.
 */
export async function projectEntryKind(
  root: string,
  name: string,
): Promise<ProjectEntryKind | undefined> {
  if (!isDirectChildName(name)) return undefined
  const projectRoot = resolve(root)
  const active = projectSkillPath(projectRoot, name)
  if (await existsAt(active)) return (await isLinkAt(active)) ? 'link' : 'files'
  const disabled = join(projectDisabledSkillsDir(projectRoot), name)
  if (await existsAt(disabled)) return (await isLinkAt(disabled)) ? 'link' : 'files'
  return undefined
}

/**
 * Enable or disable one project link without touching its target.
 *
 * Disabling **moves the link** from `<root>/.dsh/skills/<name>` to the sibling
 * `<root>/.dsh/skills-disabled/<name>`, which the provider does not scan; the
 * link itself still carries the target, so enabling is a move back and no
 * remembered path or state file is needed. A real directory or file at either
 * location is never moved: `not-a-link` / `collision` is returned instead.
 */
export async function setProjectLinkEnabled(
  root: string,
  name: string,
  enabled: boolean,
): Promise<ProjectToggleStatus> {
  if (!isDirectChildName(name)) return 'not-found'
  const projectRoot = resolve(root)
  const active = projectSkillPath(projectRoot, name)
  const disabled = join(projectDisabledSkillsDir(projectRoot), name)

  // Preflight the refusals that need no mutation before creating a lock file:
  // a missing name, a real directory/file, or a collision should read as such
  // even when the lock root itself is not writable. The lock path re-checks
  // everything so a race cannot turn this into a move of user content.
  const activeNow = await existsAt(active)
  const disabledNow = await existsAt(disabled)
  if (enabled) {
    if (activeNow && !(await isLinkAt(active))) return 'collision'
    if (!activeNow && !disabledNow) return 'not-found'
    if (activeNow) return 'already-enabled'
    if (!(await isLinkAt(disabled))) return 'not-a-link'
  } else {
    if (!activeNow && !disabledNow) return 'not-found'
    if (activeNow && !(await isLinkAt(active))) return 'not-a-link'
    if (!activeNow) {
      return (await isLinkAt(disabled)) ? 'already-disabled' : 'not-a-link'
    }
    if (disabledNow) return 'collision'
  }

  const rootTag = await projectLockTag(projectRoot)

  return withSkillFileLock(`${rootTag}-${name}`, async () => {
    const activeExists = await existsAt(active)
    const disabledExists = await existsAt(disabled)

    if (enabled) {
      if (activeExists) return (await isLinkAt(active)) ? 'already-enabled' : 'collision'
      if (!disabledExists) return 'not-found'
      if (!(await isLinkAt(disabled))) return 'not-a-link'
      await mkdir(dirname(active), { recursive: true })
      await rename(disabled, active)
      return 'enabled'
    }

    if (!activeExists) return disabledExists ? 'already-disabled' : 'not-found'
    if (!(await isLinkAt(active))) return 'not-a-link'
    if (disabledExists) return 'collision'
    await mkdir(projectDisabledSkillsDir(projectRoot), { recursive: true })
    await rename(active, disabled)
    return 'disabled'
  })
}

/**
 * Enable or disable one **real** project entry by moving it between
 * `<root>/.dsh/skills/<name>` and `<root>/.dsh/skills-disabled/<name>`.
 *
 * The disabled entry stays inside the project: `.dsh/skills-disabled` is the
 * project's persisted disable state, so unregistering the workspace removes no
 * files, and re-registering the same folder restores the user's choices.
 * nexus never deletes user content here.
 *
 * This is the file counterpart of `setProjectLinkEnabled`: the link function
 * refuses `files`, this one refuses links (`not-files`). Both use the same
 * lock key so a link and a file with the same name can never be moved over
 * each other. Both preflight outside the lock and re-check inside it, because
 * a concurrent change between the two must not turn into a move of the wrong
 * kind of entry.
 */
export async function setProjectFilesEnabled(
  root: string,
  name: string,
  enabled: boolean,
): Promise<ProjectFilesToggleStatus> {
  if (!isDirectChildName(name)) return 'not-found'
  const projectRoot = resolve(root)
  const active = projectSkillPath(projectRoot, name)
  const disabled = join(projectDisabledSkillsDir(projectRoot), name)

  const activeNow = await existsAt(active)
  const disabledNow = await existsAt(disabled)
  if (enabled) {
    if (activeNow) return (await isLinkAt(active)) ? 'not-files' : 'already-enabled'
    if (!disabledNow) return 'not-found'
    if (await isLinkAt(disabled)) return 'not-files'
  } else {
    if (!activeNow && !disabledNow) return 'not-found'
    if (activeNow) {
      if (await isLinkAt(active)) return 'not-files'
      if (disabledNow) return 'collision'
    } else {
      return (await isLinkAt(disabled)) ? 'not-files' : 'already-disabled'
    }
  }

  const rootTag = await projectLockTag(projectRoot)
  return withSkillFileLock(`${rootTag}-${name}`, async () => {
    const activeExists = await existsAt(active)
    const disabledExists = await existsAt(disabled)

    if (enabled) {
      if (activeExists) return (await isLinkAt(active)) ? 'not-files' : 'already-enabled'
      if (!disabledExists) return 'not-found'
      if (await isLinkAt(disabled)) return 'not-files'
      await mkdir(dirname(active), { recursive: true })
      await rename(disabled, active)
      return 'enabled'
    }

    if (!activeExists) return disabledExists ? 'already-disabled' : 'not-found'
    if (await isLinkAt(active)) return 'not-files'
    if (disabledExists) return 'collision'
    await mkdir(projectDisabledSkillsDir(projectRoot), { recursive: true })
    await rename(active, disabled)
    return 'disabled'
  })
}

/**
 * List real entries in both project roots **without name deduplication**.
 *
 * `listProjectSkills()` keeps a `seen` set so the active root wins on a name
 * clash. That rule is correct for links but wrong here: a disabled real entry
 * must stay visible even when the active root holds a same-named entry,
 * otherwise the user can never re-enable it.
 */
export async function listProjectFiles(root: string): Promise<ProjectFileEntry[]> {
  const scans = [
    { dir: projectSkillsDir(root), enabled: true },
    { dir: projectDisabledSkillsDir(root), enabled: false },
  ]
  const entries: ProjectFileEntry[] = []
  for (const { dir, enabled } of scans) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(dir, name)
      if (await isLinkAt(path)) continue
      entries.push({ name, path, enabled, skill: await readSkillInfo(path) })
    }
  }
  entries.sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1
    return a.enabled === b.enabled ? 0 : a.enabled ? -1 : 1
  })
  return entries
}

/**
 * Remove the link called `name` from the project skills root.
 *
 * Only a proven link is removed. A real directory or file returns `not-a-link`
 * and is left byte-for-byte untouched — the whole safety argument of project
 * scope, so `unlinkAt`'s refusal is surfaced rather than worked around. A
 * disabled link is removable from its parked location too.
 */
export async function removeProjectLink(root: string, name: string): Promise<ProjectRemoveStatus> {
  if (!isDirectChildName(name)) return 'not-found'
  const candidates = [
    projectSkillPath(root, name),
    join(projectDisabledSkillsDir(root), name),
  ]

  for (const linkPath of candidates) {
    try {
      await lstat(linkPath)
    } catch {
      continue
    }
    if (!(await isLinkAt(linkPath))) return 'not-a-link'

    const rootTag = await projectLockTag(root)
    const removed = await withSkillFileLock(`${rootTag}-${name}`, () => unlinkAt(linkPath))
    return removed ? 'removed' : 'not-a-link'
  }
  return 'not-found'
}

/* ------------------------------------------------------------------ */
/* Doctor                                                              */
/* ------------------------------------------------------------------ */

/** Every dangling link in the project skills root (doctor's project check). */
export async function projectDanglingLinks(
  root: string,
): Promise<Array<{ name: string; target: string | null }>> {
  const entries = await listProjectSkills(root)
  return entries
    .filter((entry) => entry.enabled && entry.kind === 'link' && entry.dangling)
    .map((entry) => ({ name: entry.name, target: entry.target }))
}
