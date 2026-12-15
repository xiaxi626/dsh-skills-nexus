/**
 * The 12 `/skills-nexus/*` routes (§7.1) as plain route specs over an
 * injected request/response surface — tests drive them without a server, and
 * `src/index.ts` owns the single `webServer.register` adaption (§7.4).
 *
 * One response dialect for every route (统一约定): success is
 * `{ data, hotReload }`; failures are `4xx/5xx { error, data? }`. Method
 * mismatches answer `405 + allow`. The mutation/network routes check same
 * origin (§12.1); `remove` additionally requires loopback.
 *
 * Long operations (add / update / switch-version) are accepted as
 * jobs (§7.5): locks are taken at acceptance (受理即锁 — per-skill in-process
 * flight, then the cross-process file lock), the handler answers
 * `202 { data: { jobId } }`, and the work runs in the background. remove /
 * toggle are second-scale local operations and stay synchronous (§7.5).
 *
 * `add` installs through the one shared git core (`src/install.ts`, §10.1):
 * the panel's former `installGitCore` mirror is gone, and its five `400` codes
 * are rebuilt from the core's `GitInstallResult.code`. `add-zip` stays gone
 * (§8 phase 3): zip is no longer an installation method, and the package
 * channel hasn't reached the panel yet (§10.3) — that row is where `import`
 * will live.
 *
 * The route cores call the same shared primitives as the CLI commands but
 * route all messaging through the job's OpsIO — the CLI commands keep their
 * argv/stdout/stderr presentation untouched (full CLI stderr→OpsIO 收编 is a
 * later phase).
 */

import { stat, mkdir, rm, writeFile, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ExportError, exportSkills } from '../export.js'
import { HttpError, PLUGIN_ID } from './types.js'
import type { RouteRequest, RouteResponse, RouteSpec } from './types.js'
import { setProjectFilesEnabled, listProjectFiles, type ProjectFilesToggleStatus } from '../project.js'
import {
  listWorkspaces,
  resolveWorkspaceTarget,
  type WorkspaceRegistryLike,
  type WorkspaceRow,
} from '../workspaces.js'
import {
  JSON_HEADERS,
  boolField,
  header,
  isLoopback,
  queryOf,
  readBody,
  readJson,
  requireMethod,
  requireMutationSafe,
  sendData,
  sendError,
  strField,
} from './util.js'
import {
  getDefaultBranch,
  normalizeSubdir,
  parseGitSpec,
  repoSlug,
  sanitizeName,
} from '../git.js'
import { NEXUS_HOME } from '../paths.js'
import { entrySkillDir } from '../external.js'
import { findEntry, hasGitSource, isExternalEntry, listEntries, readManifest } from '../manifest.js'
import type { ListedEntry } from '../manifest.js'
import { entryLinks, expectedLinks, hasCollision, linkSkill, unlinkSkill, mapBounded, LINK_SCAN_CONCURRENCY } from '../link.js'
import { toggleEntrySkill, SkillToggleError } from '../toggle-skill.js'
import type { SkillToggleResult } from '../toggle-skill.js'
import { removeSkill } from '../remove.js'
import { previewSkills } from '../resolve.js'
import { updateEntry } from '../update.js'
import { checkUpdates as healthCheckUpdates } from '../health.js'
import {
  NotAGitCloneError,
  RefNotFoundError,
  SkillNotFoundError,
  switchVersion as coreSwitchVersion,
} from '../switch-version.js'
import {
  acquireSkillFileLock,
  SkillBusyError,
  SkillLockedError,
  tryClaimSkillFlight,
  withCacheLock,
  withSkillFileLock,
  withSkillFlight,
} from '../locks.js'
import type { SkillFileLock } from '../locks.js'
import { runChecks } from '../cli/commands/doctor.js'
import { installFromGit } from '../install.js'
import { ImportError } from '../import.js'
import { importPackage } from '../import.js'
import type { ImportErrorCode, ImportOptions, ImportPlan, ImportResult } from '../import.js'
import { AdoptError, adoptSkill, assertAdoptable } from '../adopt.js'
import type { AdoptErrorCode } from '../adopt.js'
import { LinkError, planLinkLocal, linkLocal } from '../external.js'
import type { LinkErrorCode, LinkOptions } from '../external.js'
import {
  PROJECT_SOURCE_IDS,
  applyProjectLink,
  planProjectLink,
  planProjectSourceLink,
  projectEntryKind,
  projectReport,
  projectSourceError,
  removeProjectLink,
  resolveProjectSource,
  resolveProjectSourceSelection,
  setProjectLinkEnabled,
  summarizeProjectLink,
} from '../project.js'
import type {
  ProjectLinkPlan,
  ProjectSourceConfig,
  ProjectSourceResolutionError,
} from '../project.js'
import { createJob, getJob, requestCancel, runJob } from './jobs.js'
import type { JobKind } from './jobs.js'
import { quietIO } from './io.js'
import type { OpsIO } from '../ops-io.js'
import type { SkillEntry } from '../types.js'

/* ------------------------------------------------------------------ */
/* Envelope plumbing                                                   */
/* ------------------------------------------------------------------ */

type Handler = (req: RouteRequest, res: RouteResponse) => Promise<void>

/** Every handler runs inside this wrapper: any throw becomes the §7.1 error envelope. */
function wrap(fn: Handler): Handler {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      fail(res, err)
    }
  }
}

function fail(res: RouteResponse, err: unknown): void {
  if (err instanceof HttpError) {
    sendError(res, err.status, err.error, err.data)
    return
  }
  // §7.3 lock layers map to their two 409 dialects.
  if (err instanceof SkillBusyError) {
    sendError(res, 409, 'busy', { name: err.skill })
    return
  }
  if (err instanceof SkillLockedError) {
    sendError(res, 409, 'locked', { name: err.skill, lock: err.lock })
    return
  }
  if (err instanceof SkillNotFoundError) {
    sendError(res, 404, 'not-found')
    return
  }
  if (err instanceof RefNotFoundError) {
    sendError(res, 400, 'ref-not-found')
    return
  }
  if (err instanceof NotAGitCloneError) {
    sendError(res, 400, 'not-a-git-clone', { name: err.skillName })
    return
  }
  // §10.4: the remaining cores carry their own code, and each one has a status.
  if (err instanceof ImportError) {
    sendError(res, importStatus(err.code), err.code, { message: err.message })
    return
  }
  if (err instanceof AdoptError) {
    sendError(res, adoptStatus(err.code), err.code, { message: err.message })
    return
  }
  if (err instanceof LinkError) {
    sendError(res, linkStatus(err.code), err.code, { message: err.message })
    return
  }
  process.stderr.write(`[${PLUGIN_ID}] route error: ${err instanceof Error ? err.stack : String(err)}\n`)
  sendError(res, 500, 'internal-error')
}

/**
 * §7.3 layers 1+2 for the synchronous routes: in-process flight (busy) then
 * the cross-process file lock (locked). Both map to 409 via `fail`.
 */
async function lockedFor<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return withSkillFlight(name, () => withSkillFileLock(name, fn))
}

/**
 * §10.4 status for an `ImportError`. A name that is already taken is a
 * *conflict* (409) — the same dialect `add` answers for a duplicate — and a
 * bad or unreadable package is the caller's input (400). `install-refused`
 * comes from the git channel declining an entry (a wrapped-skill confirmation
 * the panel cannot answer, or a repo with no skills): 409, because the request
 * needs something the client did not supply.
 */
function importStatus(code: ImportErrorCode): number {
  switch (code) {
    case 'already-registered':
    case 'collision':
    case 'install-refused':
      return 409
    default:
      return 400
  }
}

/**
 * §10.4 status for an `AdoptError`. Missing entry → 404; a state that refuses
 * the operation until the caller changes the request (`--force`, a different
 * name) → 409; everything else is either the request's own input (url, subdir)
 * or the remote's answer → 400.
 */
function adoptStatus(code: AdoptErrorCode): number {
  switch (code) {
    case 'skill-not-found':
      return 404
    case 'already-has-source':
    case 'external-entry':
    case 'skill-mismatch':
    case 'collision':
      return 409
    default:
      return 400
  }
}

/**
 * §10.4 status for a `LinkError`. Name collisions and already-existing entries
 * are conflicts (409); the rest are caller input or resolution failures (400).
 */
function linkStatus(code: LinkErrorCode): number {
  switch (code) {
    case 'already-exists':
    case 'name-collision':
      return 409
    default:
      return 400
  }
}

/**
 * §7.5 受理即锁: claim the flight synchronously (a 409 must be decided before
 * the 202), take the file lock, register the job and answer `202` — the op
 * then runs in the background holding both until `release`.
 */
async function accept(
  res: RouteResponse,
  kind: JobKind,
  name: string,
  op: (io: OpsIO) => Promise<void>,
): Promise<void> {
  const releaseFlight = tryClaimSkillFlight(name)
  if (releaseFlight === undefined) throw new SkillBusyError(name)

  let lock: SkillFileLock
  try {
    lock = await acquireSkillFileLock(name)
  } catch (err) {
    releaseFlight()
    throw err
  }

  const job = createJob(kind, name)
  runJob(
    job,
    async () => {
      await lock.release()
      releaseFlight()
    },
    op,
  )
  sendData(res, { jobId: job.id }, undefined, 202)
}

function short(sha: string): string {
  return sha.slice(0, 7)
}

/* ------------------------------------------------------------------ */
/* Group state derivation                                              */
/* ------------------------------------------------------------------ */

/**
 * A derived group state: for each distinct L1 group prefix found in
 * `groupPath`, report whether all/none/some of its members are enabled.
 * The panel uses this for the group-level Switch.
 */
export interface GroupState {
  /** The group path (e.g. `['trae-cn']` for L1, `['trae-cn','skills']` for L2). */
  path: string[]
  /** 'on' = all enabled, 'off' = none enabled, 'mixed' = some enabled. */
  state: 'on' | 'off' | 'mixed'
  /** Number of entries in this group. */
  count: number
}

/**
 * Derive group states from the listed entries. Groups are identified by
 * the `groupPath` field; entries without it are not grouped.
 */
export function deriveGroupStates(listed: ListedEntry[]): GroupState[] {
  // Collect all distinct group paths (at every level).
  const groupMap = new Map<string, { path: string[]; enabled: number; total: number }>()
  for (const l of listed) {
    if (l.entry.groupPath === undefined) continue
    // Register every prefix level (L1, L2, L3, ...).
    for (let depth = 1; depth <= l.entry.groupPath.length; depth++) {
      const prefix = l.entry.groupPath.slice(0, depth)
      const key = prefix.join('/')
      const existing = groupMap.get(key)
      if (existing !== undefined) {
        existing.total++
        if (l.enabled) existing.enabled++
      } else {
        groupMap.set(key, { path: prefix, enabled: l.enabled ? 1 : 0, total: 1 })
      }
    }
  }
  // Derive the state from the counts.
  const states: GroupState[] = []
  for (const { path, enabled, total } of groupMap.values()) {
    const state: GroupState['state'] =
      enabled === 0 ? 'off' : enabled === total ? 'on' : 'mixed'
    states.push({ path, state, count: total })
  }
  // Sort by path depth then alphabetically for stable output.
  states.sort((a, b) => {
    if (a.path.length !== b.path.length) return a.path.length - b.path.length
    return a.path.join('.').localeCompare(b.path.join('.'))
  })
  return states
}

/* ------------------------------------------------------------------ */
/* GET routes (read-only, §7.1 约定 5)                                 */
/* ------------------------------------------------------------------ */

/** Permanent Phase 0 probe — payload unchanged. */
async function ping(_req: RouteRequest, res: RouteResponse): Promise<void> {
  res.writeHead(200, JSON_HEADERS)
  res.end(
    JSON.stringify({
      data: { name: PLUGIN_ID, status: 'ok', now: new Date().toISOString() },
      hotReload: 'done',
    }),
  )
}

/**
 * §7.2: entries with enabled 反推, per-link state and the runtime update cache.
 *
 * Decoration work (target `stat` + frontmatter-name preview) is scheduled
 * through the shared bounded pool (`mapBounded` at `LINK_SCAN_CONCURRENCY`)
 * at both nesting levels — outer over entries, inner over an entry's links —
 * so one list request keeps at most `LINK_SCAN_CONCURRENCY` link-decorations
 * in flight per entry lane rather than firing the whole root concurrently at
 * the filesystem. `mapBounded` assembles results by input index (see the
 * `scanEntryLinks` rule 5 commentary and `test/link-scan.test.ts`), so the
 * swap from an unbounded `Promise.all` preserves *both* the entry order
 * (manifest order, from `listEntries`) and the per-entry link order (the
 * readdir-derived bucket order the P1 scan produced). Failure semantics are
 * untouched: each worker still swallows its own `stat`/`previewSkills` errors
 * and falls back to `enabled: false` / the link name, so a single bad link
 * cannot abort the request.
 */
async function listRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'GET')) return
  const listed = await listEntries()
  const entries = await mapBounded(listed, LINK_SCAN_CONCURRENCY, async (l) => ({
    name: l.entry.name,
    url: l.entry.url,
    ref: l.entry.ref,
    subdir: l.entry.subdir ?? null,
    commit: l.entry.commit ?? null,
    ...(l.entry.locked === true ? { locked: true } : {}),
    // The update/switch buttons are gated on the same predicate the routes
    // themselves use (`400 not-a-git-clone`), so the panel cannot disagree
    // with the server about what is updatable.
    hasGitSource: hasGitSource(l.entry),
    // Whether nexus owns the directory this entry exposes. An `external`
    // entry only *links* a directory the user owns: `remove` deletes the
    // links and the manifest entry but never that directory, and `adopt`
    // refuses it. The panel cannot tell "no source yet" from "not ours to
    // re-source" without this, and the two need different wording and
    // different actions — so it is a response field, not a client guess.
    ownership: isExternalEntry(l.entry) ? ('external' as const) : ('managed' as const),
    enabled: l.enabled,
    links: await mapBounded(l.links, LINK_SCAN_CONCURRENCY, async (link) => {
      let enabled = true
      try {
        enabled = (await stat(link.target)).isDirectory()
      } catch {
        enabled = false
      }
      return {
        linkName: link.name,
        skillName: await linkSkillName(link.target, link.name),
        enabled,
      }
    }),
    update: l.update,
    // External entries from the link channel carry a hierarchical group
    // path; managed entries do not. The panel uses this for grouped
    // rendering and for the group-level Switch derivation.
    ...(l.entry.groupPath !== undefined ? { groupPath: l.entry.groupPath } : {}),
    ...(l.entry.externalDir !== undefined ? { externalDir: l.entry.externalDir } : {}),
  }))
  // Derive group states from the entries: for each distinct L1 group prefix
  // found in `groupPath`, report whether all/on/off/mixed its members are.
  const groupStates = deriveGroupStates(listed)
  sendData(res, { entries, groupStates }, 'done')
}

/** Frontmatter name of the skill behind a link; falls back to the link name. */
async function linkSkillName(target: string, fallback: string): Promise<string> {
  try {
    const skills = await previewSkills(target)
    return skills[0]?.name || fallback
  } catch {
    return fallback
  }
}

/** Stable report v1, unchanged — the same JSON `doctor --json` emits. */
async function doctorRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'GET')) return
  const report = await runChecks(false, quietIO)
  sendData(res, report, 'done')
}

/** §7.5: `?id=` job status for polling. Read-only → GET. */
async function jobStatus(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'GET')) return
  const id = queryOf(req).get('id')
  if (id === null || id === '') throw new HttpError(400, 'missing-field', { field: 'id' })
  const job = getJob(id)
  if (job === undefined) throw new HttpError(404, 'not-found', { id })
  sendData(res, { job }, 'done')
}

/* ------------------------------------------------------------------ */
/* POST routes — mutations and network                                 */
/* ------------------------------------------------------------------ */

/** POST /add — `{ url, ref?, subdir?, confirm? }` → job (§7.5). */
async function add(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)

  const spec = strField(body, 'url')
  if (spec === undefined) throw new HttpError(400, 'missing-field', { field: 'url' })
  const ref = strField(body, 'ref')
  const subdir = strField(body, 'subdir')
  const yes = boolField(body, 'confirm') === true

  // Preflight (no writes): the entry name is derived exactly like the CLI does,
  // and the remote's default branch is detected when the caller pinned no ref —
  // the same read-only step `addOne` runs, so the panel never assumes `main`.
  // Like every other preflight failure this one is decided *before* the 202
  // (the CLI answers it with exit 1 for the same reason); the CLI's
  // "Detecting default branch" line is deliberately not reproduced — the job
  // record does not exist yet and the resolved ref shows up in the job's
  // `Cloning <url> (ref: <ref>)` line anyway.
  let gitSpec = parseGitSpec(spec, ref ?? 'main')
  if (ref === undefined && !spec.includes('#')) {
    try {
      gitSpec = { ...gitSpec, ref: await getDefaultBranch(gitSpec.url) }
    } catch (err) {
      throw new HttpError(400, 'clone-failed', {
        url: gitSpec.url,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  let normalizedSubdir: string | undefined
  if (subdir !== undefined) normalizedSubdir = normalizeSubdir(subdir)
  const repoBase = sanitizeName(repoSlug(gitSpec))
  const subdirLeaf = normalizedSubdir
    ? sanitizeName(normalizedSubdir.split('/').filter(Boolean).pop() ?? 'skill')
    : undefined
  const path = normalizedSubdir !== undefined ? `${repoBase}-${subdirLeaf}` : repoBase
  // The same `??` chain the CLI uses (`src/cli/commands/add.ts`): an explicit
  // name wins, then the subdir leaf, then the repo slug. `path` deliberately
  // stays out of this chain — an override must never rename the clone
  // directory, so the same repo installed from the CLI and from the panel
  // shares one directory under repos/.
  const explicitName = strField(body, 'name')
  const skillName = sanitizeName(explicitName ?? subdirLeaf ?? repoBase)

  // Same three-way split as the CLI preflight (addOne): `hasEntry` matches
  // name OR path, so each conflict kind resolves its own occupant. The union
  // keeps the old rejection set; `occupant` is additive payload — the panel's
  // existing error display keeps working on `name` alone.
  const manifest = await readManifest()
  if (manifest.skills.some((s) => s.name === skillName)) {
    throw new HttpError(409, 'already-registered', { name: skillName })
  }
  const pathOccupant = manifest.skills.find((s) => s.path === path)
  if (pathOccupant !== undefined) {
    throw new HttpError(409, 'already-registered', { name: skillName, occupant: pathOccupant.name })
  }
  const crossOccupant = manifest.skills.find((s) => s.path === skillName)
  if (crossOccupant !== undefined) {
    throw new HttpError(409, 'already-registered', { name: skillName, occupant: crossOccupant.name })
  }
  if (await hasCollision(skillName)) {
    throw new HttpError(409, 'collision', { name: skillName })
  }

  // The install phase itself is the one shared core (§10.1) — the panel runs
  // the very code the CLI runs, under the per-skill flight + file lock that
  // `accept` takes at acceptance time.
  await accept(res, 'add', skillName, async (io) => {
    const result = await installFromGit({
      spec,
      gitSpec,
      subdir: normalizedSubdir,
      skillName,
      path,
      name: undefined,
      subdirLeaf,
      yes,
      io,
    })
    // `installFromGit` reports why it stopped; the five codes the panel used to
    // throw are rebuilt here so the client sees the same §10.4 dialect.
    if (result.status === 'failed' || result.status === 'skipped') {
      throw new HttpError(400, result.code ?? 'install-failed', { name: skillName })
    }
  })
}

/* ------------------------------------------------------------------ */
/* POST /import + POST /adopt (§10.3 — the package channel)            */
/* ------------------------------------------------------------------ */

/**
 * Upload cap for a package body (§5's 200MB-class ceiling, restored with the
 * channel itself). It is a *transport* guard: `readZip` still enforces the
 * package's own static rules and size caps once the bytes are staged.
 */
export const MAX_PACKAGE_BYTES = 200 * 1024 * 1024

/** Filename field of the raw-body upload: header first, then `?name=`. */
const FILENAME_HEADER = 'x-nexus-filename'

/**
 * The last path segment of a user-supplied filename, with separators removed.
 *
 * A filename is untrusted input that ends up as a path segment, so it must not
 * be able to point outside the directory it is joined to. Unlike `sanitizeName`
 * it keeps dots (`export-2026.10.zip` is a perfectly ordinary filename, and the
 * peel scan derives entry names from it).
 */
function pathBasename(raw: string): string {
  const cleaned = raw.replaceAll('\\', '/').split('/').filter((s) => s.length > 0).pop() ?? ''
  return cleaned.replace(/[\u0000-\u001f]/g, '').replace(/^\.+/, '') || 'package.zip'
}

/**
 * POST /import — the package bytes as the **raw body**, options in the query.
 *
 * Upload channel: **raw body, filename in `x-nexus-filename` (or `?name=`)**.
 * S5 deleted the hand-written multipart reader together with `add-zip`, and
 * §10.3 only asks for the row back, not for a specific encoding. A single
 * whole-file upload needs no parser at all: `fetch(body: file)` sends the bytes
 * as they are, so there is nothing to get wrong (no boundary scanning, no
 * header parsing) and the route stays a thin shell over `readBody`. This is a
 * transport choice for the §10.3 panel entry, not a new installation method.
 *
 * `stagePackage` reads from a path, so the body is written to a temporary file
 * under NEXUS_HOME and removed in `finally` — for the synchronous preview as
 * well as for the job.
 *
 * Two shapes, one route (§10.3): `dryRun=true` answers the plan *synchronously*
 * (it is pure data: four-state decision, candidate root, peel depth, file
 * counts) so the panel can show it before anything is touched; a real run needs
 * `confirm=true` and is accepted as a job, because it clones and links. Both
 * re-send the same bytes — the panel holds the `File`, and the alternative (a
 * server-side token pointing at a staged upload) would add a second piece of
 * server state to expire, for one saved upload of a file the user just picked.
 */
async function importRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return

  const raw = await readBody(req, MAX_PACKAGE_BYTES)
  if (raw.length === 0) throw new HttpError(400, 'missing-field', { field: 'package' })

  // The filename rides outside the body (see above). It is not merely cosmetic:
  // for a package without a label the peel scan derives the entry name from the
  // file, so the uploaded basename has to survive as a *file name* (dots and
  // all — `sanitizeName` would turn `my.skills.zip` into `my-skills-zip`).
  // Only the path separators are dropped, which is what keeps the temporary
  // file inside the directory the function below creates.
  const fileName = pathBasename(header(req, FILENAME_HEADER) ?? 'package.zip')
  const entryName = sanitizeName(queryOf(req).get('name') ?? fileName)

  const q = queryOf(req)
  const flag = (key: string): boolean => {
    const v = q.get(key)
    return v === 'true' || v === '1'
  }
  const dryRun = flag('dryRun')
  const confirm = flag('confirm')
  const optName = q.get('name')
  const subdir = q.get('subdir')

  const options: Omit<ImportOptions, 'source' | 'io' | 'dryRun'> = {
    // `force` replaces an already-registered entry (the core routes that through
    // the shared remove core), so it is only honoured when the caller confirmed.
    force: confirm && flag('force'),
    noRemote: flag('noRemote'),
    noNetCheck: flag('noNetCheck'),
    each: flag('each'),
    locked: flag('locked'),
    // Filling out this route is not answering a collection-repo question: the
    // panel has no mid-job prompt, so the large-collection guard stays closed.
    yes: false,
    ...(optName !== null && optName.length > 0 ? { name: entryName } : {}),
    ...(subdir !== null && subdir.length > 0 ? { subdir } : {}),
  }

  if (dryRun) {
    // §10.2: a preview decides without touching nexus state — the only thing it
    // writes is its own temporary copy, which is removed before answering.
    const staged = await stageUpload(fileName, raw)
    try {
      const { plan } = await importPackage({
        ...options,
        source: staged.path,
        dryRun: true,
        io: quietIO,
      })
      sendData(res, { plan }, 'done')
    } finally {
      await staged.cleanup()
    }
    return
  }

  requireConfirm(res, { confirm }, `Import the package "${fileName}"?`)
  const staged = await stageUpload(fileName, raw)
  await accept(res, 'import', entryName, async (io) => {
    try {
      const { plan, result } = await importPackage({ ...options, source: staged.path, io })
      io.emit(describeImportSummary(plan, result))
    } finally {
      await staged.cleanup()
    }
  })
}

/**
 * Write the uploaded bytes somewhere `stagePackage` can read them.
 *
 * The temporary **directory** carries the uniqueness (`.uploads/upload-<pid>-<ts>/`)
 * and the file inside keeps the uploaded basename, because the basename is not
 * just cosmetic: for a package without a label the peel scan derives the entry
 * name from it (`planStaged`). Naming the temp file after any internal scheme
 * would silently register entries called `upload-…-1730000000`, so the file is
 * named exactly as the package was and only its *directory* is disposable.
 */
async function stageUpload(name: string, bytes: Buffer): Promise<UploadHandle> {
  await mkdir(NEXUS_HOME, { recursive: true })
  const dir = await mkdtemp(join(NEXUS_HOME, 'upload-'))
  try {
    const path = join(dir, name)
    await writeFile(path, bytes)
    return { path, cleanup: () => rm(dir, { recursive: true, force: true }) }
  } catch (err) {
    await rm(dir, { recursive: true, force: true })
    throw err
  }
}

interface UploadHandle {
  path: string
  cleanup: () => Promise<void>
}

/** One job-output line per landed entry — a job record has no stdout. */
function describeImportSummary(plan: ImportPlan, result: ImportResult | undefined): string {
  const lines = [`Imported ${plan.source} (${plan.entries.length} entry(ies) planned)\n`]
  for (const entry of result?.installed ?? []) {
    lines.push(
      `  ✓ ${entry.name}: ${entry.kind === 'git' ? 'cloned' : 'snapshot'} → ${entry.path}\n`,
    )
  }
  for (const failure of result?.failed ?? []) {
    lines.push(`  ✗ ${failure.name}: ${failure.reason}\n`)
  }
  return lines.join('')
}

/**
 * POST /adopt — `{ name, url, ref?, subdir?, force?, prune?, confirm? }` → job.
 *
 * §10.3: the row-level "attach source" action, offered only where
 * `entry.hasGitSource === false`. `url` is required and never guessed — the
 * panel asks for it, and the core refuses an absent one with `invalid-url`.
 * The whole operation rolls back on failure inside the shared core, so the
 * route only has to map the outcome.
 */
async function adoptRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)

  const name = strField(body, 'name')
  const url = strField(body, 'url')
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  if (url === undefined) throw new HttpError(400, 'missing-field', { field: 'url' })
  const ref = strField(body, 'ref')
  const subdir = strField(body, 'subdir')
  const force = boolField(body, 'force') === true
  const prune = boolField(body, 'prune') === true

  const manifest = await readManifest()
  const entry = findEntry(manifest, name)
  if (entry === undefined) throw new HttpError(404, 'not-found', { name })
  // The core's read-only guards run *here*, before the `202`: an adopt is a job,
  // so a code raised inside it would only reach the client as a job error
  // string. §10.4 wants `409 external-entry` / `400 invalid-url` on the wire,
  // and running the very same guard keeps the route from disagreeing with the
  // core (`skill-not-found` is already 404 above).
  await assertAdoptable(name, url, ref)
  requireConfirm(
    res,
    body,
    hasGitSource(entry)
      ? `Re-source "${name}" from ${url}? Its current clone is replaced.`
      : `Attach ${url} to "${name}"? The snapshot is replaced by a fresh clone ` +
        `(the old directory is kept as repos/<path>.pre-adopt-<ts>).`,
  )

  await accept(res, 'adopt', name, async (io) => {
    const result = await adoptSkill({
      name,
      url,
      ...(ref === undefined ? {} : { ref }),
      ...(subdir === undefined ? {} : { subdir }),
      force,
      prune,
      io,
    })
    io.emit(
      `Attached ${result.gitUrl} (${result.ref}, ${short(result.commit)}) to "${result.name}"\n` +
        `  links: ${result.links.length > 0 ? result.links.join(', ') : '(none — stays disabled)'}\n` +
        (result.pruned
          ? `  backup removed (--prune)\n`
          : result.backup !== undefined
            ? `  previous directory kept as ${result.backup}\n`
            : ''),
    )
  })
}

/** POST /remove — `{ name, confirm: true }`, synchronous; loopback + same-origin. */
async function remove(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  if (!isLoopback(req)) {
    sendError(res, 403, 'loopback only')
    return
  }
  const body = await readJson(req)
  const name = strField(body, 'name')
  const group = strField(body, 'group')

  // ---- group mode ----
  if (group !== undefined) {
    if (name !== undefined) throw new HttpError(400, 'ambiguous', { detail: 'name and group are mutually exclusive' })
    const manifest = await readManifest()
    const prefix = group.split('/')
    const matches = manifest.skills.filter((e) => {
      if (!e.groupPath) return false
      return prefix.every((seg, i) => e.groupPath![i] === seg)
    })
    if (matches.length === 0) throw new HttpError(404, 'not-found', { group })

    const names = matches.map((m) => m.name).join(', ')
    // Note: requireConfirm is placed AFTER the 404 check (unlike single-name mode
    // which checks confirm before not-found). This matches toggleRoute group mode:
    // an empty group is always 404 regardless of confirm state.
    requireConfirm(res, body, `Remove ${matches.length} skill(s) in group "${group}": ${names}. This permanently deletes local clones and their links.`)

    const results: Array<{ name: string; removed: boolean; links: string[] }> = []
    let anyLinks = false
    for (const entry of matches) {
      const outcome = await lockedFor(entry.name, () => removeSkill(entry.name))
      results.push({ name: entry.name, removed: outcome.removed, links: outcome.links })
      if (outcome.links.length > 0) anyLinks = true
    }
    sendData(res, { group, results }, anyLinks ? 'pending' : 'done')
    return
  }

  // ---- single-name mode ----
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  requireConfirm(res, body, `Remove "${name}"? This permanently deletes the local clone and its links.`)

  const manifest = await readManifest()
  const entry = findEntry(manifest, name)
  if (entry === undefined) throw new HttpError(404, 'not-found', { name })

  const removedLinks = await lockedFor(name, async () => {
    // Deletion lives in src/remove.ts — one core shared with the CLI `remove`
    // command, so both faces derive the same link names (the v0.3.0 by-name
    // scheme) instead of drifting apart. Unregister → unlink → drop the clone
    // happens inside, in that order.
    const result = await removeSkill(name)
    if (!result.removed) throw new HttpError(404, 'not-found', { name })
    return result.links
  })

  // §11: only an actual link deletion wakes the host watcher — a link-less
  // removal settles as 'done' and the UI skips reconciliation.
  sendData(
    res,
    { name, removed: true, links: removedLinks },
    removedLinks.length > 0 ? 'pending' : 'done',
  )
}

/** POST /update — `{ name, confirm: true }` → job (§8.1 分流). */
async function updateRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)
  const name = strField(body, 'name')
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  requireConfirm(
    res,
    body,
    `Update "${name}"? Local changes in the clone will be discarded (reset --hard + clean -fd).`,
  )

  const manifest = await readManifest()
  const entry = findEntry(manifest, name)
  if (entry === undefined) throw new HttpError(404, 'not-found', { name })
  if (!hasGitSource(entry)) throw new HttpError(400, 'not-a-git-clone', { name })

  await accept(res, 'update', name, async (io) => { await updateEntry(name, io) })
}

/** POST /check-updates — network comparison, results only in the runtime cache (§5.2). */
async function checkUpdatesRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const results = await withCacheLock(() => healthCheckUpdates(undefined, quietIO))
  sendData(res, { results }, 'done')
}

/** POST /switch-version — `{ name, ref, refType? }` → job (§8.2). */
async function switchVersionRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)
  const name = strField(body, 'name')
  const ref = strField(body, 'ref')
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  if (ref === undefined) throw new HttpError(400, 'missing-field', { field: 'ref' })
  const refType = strField(body, 'refType')
  if (refType !== undefined && refType !== 'branch' && refType !== 'tag' && refType !== 'commit') {
    throw new HttpError(400, 'invalid-ref-type', { refType })
  }
  requireConfirm(
    res,
    body,
    `Switch "${name}" to ${ref}? Local changes will be discarded and the frontmatter re-normalized.`,
  )

  const manifest = await readManifest()
  const entry = findEntry(manifest, name)
  if (entry === undefined) throw new HttpError(404, 'not-found', { name })
  if (!hasGitSource(entry)) throw new HttpError(400, 'not-a-git-clone', { name })

  await accept(res, 'switch-version', name, async (io) => {
    const result = await coreSwitchVersion(name, ref, refType, io)
    io.emit(`  ✓ ${short(result.before)} → ${short(result.after)} (${result.kind})\n`)
  })
}

/** POST /toggle — `{ name, enabled }`, `{ name, skill, enabled }` or `{ group, enabled }`, synchronous, target-attribution semantics (§6.4). */
async function toggleRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)
  const name = strField(body, 'name')
  const group = strField(body, 'group')
  const skill = strField(body, 'skill')
  const enabled = boolField(body, 'enabled')
  if (enabled === undefined) throw new HttpError(400, 'missing-field', { field: 'enabled' })
  if (skill !== undefined && group !== undefined) {
    throw new HttpError(400, 'ambiguous', { detail: 'skill and group are mutually exclusive' })
  }
  // Group mode: toggle every entry whose groupPath matches the prefix
  // segment-by-segment. A joined-string `startsWith` was the bug this fixes:
  // 'trae-cn/skill' would also match every 'trae-cn/skills/*' entry, because
  // the prefix comparison ran past the segment boundary.
  if (group !== undefined) {
    if (name !== undefined) throw new HttpError(400, 'ambiguous', { detail: 'name and group are mutually exclusive' })
    const manifest = await readManifest()
    const prefix = group.split('/')
    const matches = manifest.skills.filter((e) => {
      if (!e.groupPath) return false
      return prefix.every((seg, i) => e.groupPath![i] === seg)
    })
    if (matches.length === 0) throw new HttpError(404, 'not-found', { group })
    const results: Array<{ name: string; enabled: boolean; changed: boolean }> = []
    for (const entry of matches) {
      const { changed, ...data } = await lockedFor(entry.name, () => toggleEntryCore(entry, enabled))
      results.push({ name: data.name, enabled: data.enabled, changed })
    }
    const anyChanged = results.some((r) => r.changed)
    sendData(res, { group, results }, anyChanged ? 'pending' : 'done')
    return
  }
  // Single-entry mode.
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  const manifest = await readManifest()
  const entry = findEntry(manifest, name)
  if (entry === undefined) throw new HttpError(404, 'not-found', { name })

  // Per-skill mode: the same core the CLI uses, so exclusion intent and link
  // semantics cannot drift between the surfaces. The response keeps the
  // whole-entry shape; hotReload stays 'done' for intent-only runs (no link
  // was built or removed — §11).
  if (skill !== undefined) {
    let result: SkillToggleResult
    try {
      result = await lockedFor(entry.name, () => toggleEntrySkill(entry, skill, enabled))
    } catch (err) {
      if (err instanceof SkillToggleError) {
        if (err.code === 'not-found') throw new HttpError(404, 'not-found', { name: entry.name, skill })
        if (err.code === 'collision') throw new HttpError(409, 'collision', { name: skill })
        throw new HttpError(400, 'single-skill', { name: entry.name, detail: err.message })
      }
      throw err
    }
    const links = (await entryLinks(entry)).map((l) => ({ linkName: l.name, enabled: true }))
    sendData(res, { name: entry.name, enabled: result.enabled, links }, result.linksChanged > 0 ? 'pending' : 'done')
    return
  }

  const { changed, ...data } = await lockedFor(name, () => toggleEntryCore(entry, enabled))
  // §11: a no-op toggle (nothing to build or remove) leaves the watcher
  // silent — 'done'; an actual link build/removal is 'pending'.
  sendData(res, data, changed ? 'pending' : 'done')
}

/** POST /job/cancel — `{ id }` best-effort cancellation (§7.5). */
async function jobCancel(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)
  const id = strField(body, 'id')
  if (id === undefined) throw new HttpError(400, 'missing-field', { field: 'id' })
  const job = requestCancel(id)
  if (job === undefined) throw new HttpError(404, 'not-found', { id })
  sendData(res, { id: job.id, status: job.status }, 'done')
}

/* ------------------------------------------------------------------ */
/* POST /link (§10.5 — the external skill channel)                     */
/* ------------------------------------------------------------------ */

/**
 * POST /link — `{ source, sourceDir?, traeCnDir?, group?, force?, confirm? }`.
 *
 * Two shapes, like import: without `confirm` the route answers a synchronous
 * preview (the plan); with `confirm` it is accepted as a job. The link channel
 * 为已配置来源的外部技能创建条目与链接，沿用现有任务锁。
 */
async function linkRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  const body = await readJson(req)
  const source = strField(body, 'source')
  if (source === undefined) throw new HttpError(400, 'missing-field', { field: 'source' })
  const sourceDir = strField(body, 'sourceDir')
  const traeCnDir = strField(body, 'traeCnDir')
  const group = strField(body, 'group')
  const force = boolField(body, 'force') === true
  const confirm = boolField(body, 'confirm') === true

  const linkOpts: LinkOptions = {
    ...(sourceDir !== undefined ? { dirOverride: sourceDir } : {}),
    ...(traeCnDir !== undefined ? { traeCnDir } : {}),
    ...(group !== undefined ? { group } : {}),
    ...(force ? { force: true } : {}),
  }

  if (!confirm) {
    // Synchronous preview: plan without touching nexus state.
    const preview = await planLinkLocal(source, linkOpts)
    sendData(res, { plan: preview }, 'done')
    return
  }

  requireConfirm(res, body, `Link skills from "${source}"?`)
  // The job name is the source identifier; the flight lock is per-skill but
  // link creates multiple entries, so the job-level lock is the file lock only.
  await accept(res, 'link', source, async (io) => {
    const { plan: executedPlan, result } = await linkLocal(source, linkOpts, io)
    io.emit(`Linked ${result.added.length} skill(s) from ${source}\n`)
    for (const name of result.added) {
      const entry = executedPlan.entries.find((e) => e.name === name)
      const groupStr = entry ? entry.groupPath.join('/') : name
      io.emit(`  ✓ ${name}  (${groupStr})\n`)
    }
    for (const name of result.skipped) {
      io.emit(`  ✗ ${name}  (skipped)\n`)
    }
  })
}

/* ------------------------------------------------------------------ */
/* Project scope (filesystem only — no manifest, no job record)        */
/* ------------------------------------------------------------------ */

/** Validate the `root` of a project route; 400 when it is not a directory. */
async function projectRootOf(raw: string | undefined): Promise<string> {
  if (raw === undefined) throw new HttpError(400, 'missing-field', { field: 'root' })
  const root = resolve(raw)
  try {
    if ((await stat(root)).isDirectory()) return root
  } catch {
    // fall through to the shared error
  }
  throw new HttpError(400, 'invalid-root', { root })
}

/** Method + same-origin + loopback, the guard all four project routes share. */
function projectGuard(req: RouteRequest, res: RouteResponse, method: 'GET' | 'POST'): boolean {
  if (!requireMethod(req, res, method)) return false
  if (!requireMutationSafe(req, res)) return false
  if (!isLoopback(req)) {
    sendError(res, 403, 'loopback only')
    return false
  }
  return true
}

/**
 * Split a `?sources=` CSV value. Blank entries are caller errors rather than
 * silent skips, so `sources=` and `sources=qoder,` both answer 400.
 */
function projectSourceSelection(
  raw: string,
): { configs: ProjectSourceConfig[] } | { error: string } {
  const ids = raw.split(',').map((part) => part.trim())
  if (ids.some((id) => id.length === 0)) {
    return { error: `empty project source in "${raw}"` }
  }
  return resolveProjectSourceSelection(ids)
}

/** Map one source-resolution failure to the project routes' 400 dialect. */
function projectSourceHttpError(
  id: string,
  failure: ProjectSourceResolutionError,
): HttpError {
  switch (failure.code) {
    case 'unknown-source':
      return new HttpError(400, 'invalid-source', {
        message: failure.error,
        valid: [...PROJECT_SOURCE_IDS],
      })
    case 'missing':
    case 'not-a-directory':
      return new HttpError(400, 'no-source', { source: id, message: failure.error })
    case 'unsafe':
      return new HttpError(400, 'unsafe-source', { source: id, message: failure.error })
    case 'unsupported-source':
      return new HttpError(400, 'unsupported-source', { source: id, message: failure.error })
  }
}

/**
 * GET /skills-nexus/project/list?root=[&sources=<csv|all>] →
 * `{ projectRoot, folderSkills, entries }`, plus `sources` / `sourceSkills`
 * when platform-source discovery was requested.
 */
async function projectListRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!projectGuard(req, res, 'GET')) return
  const query = queryOf(req)
  const root = await projectRootOf(query.get('root') ?? undefined)
  const raw = query.get('sources')
  if (raw === null) {
    sendData(res, await projectReport(root), 'done')
    return
  }
  const selection = projectSourceSelection(raw)
  if ('error' in selection) {
    throw new HttpError(400, 'invalid-source', {
      message: selection.error,
      valid: [...PROJECT_SOURCE_IDS],
    })
  }
  sendData(res, await projectReport(root, { sources: selection.configs }), 'done')
}

interface ProjectSourceLinkTarget {
  plan: ProjectLinkPlan
  sourceDir: string
  canonicalSourceId: string
  sourceAliases: string[]
}

/** Resolve one platform source and build its plan for `root`. */
async function planProjectSourceTarget(
  root: string,
  sourceId: string,
): Promise<ProjectSourceLinkTarget> {
  const location = await resolveProjectSource(root, sourceId)
  if ('error' in location) throw projectSourceHttpError(sourceId, location)
  const plan = await planProjectSourceLink(root, location)
  return {
    plan,
    sourceDir: location.dir,
    canonicalSourceId: location.config.id,
    sourceAliases: [...location.config.aliases],
  }
}

/** The synchronous preview shape of a source-mode project link. */
function projectSourceLinkPreview(
  root: string,
  target: ProjectSourceLinkTarget,
): Record<string, unknown> {
  return {
    projectRoot: root,
    source: target.plan.source,
    results: target.plan.results,
    sourceId: target.canonicalSourceId,
    sourceAliases: target.sourceAliases,
  }
}

/** Validate, gate and accept a source-mode project-link job. */
async function acceptProjectSourceLink(
  res: RouteResponse,
  root: string,
  target: ProjectSourceLinkTarget,
  body: Record<string, unknown>,
): Promise<void> {
  const { plan, canonicalSourceId } = target
  // A source with no linkable outcome would start a job that can only fail or
  // do nothing; answering the reason synchronously is the honest shape.
  if (
    !plan.results.some(
      (result) =>
        result.status === 'link' || result.status === 'replace' || result.status === 'unchanged',
    )
  ) {
    throw new HttpError(400, 'no-linkable-skills', {
      sourceId: canonicalSourceId,
      source: plan.source,
      results: plan.results,
    })
  }

  requireConfirm(
    res,
    body,
    `Link ${plan.results.length} skill(s) from the ${canonicalSourceId} source into the project skills directory?`,
  )
  await accept(res, 'project-link', `${root}+source:${canonicalSourceId}`, async (io) => {
    await applyProjectLink(plan, io)
    const summary = summarizeProjectLink(plan)
    io.emit(
      `Linked ${summary.linked} skill(s) from the ${canonicalSourceId} source into ${root}/.dsh/skills ` +
        `(${summary.replaced} replaced, ${summary.failed} failed)\n`,
    )
    for (const result of plan.results) {
      if (result.status === 'link' || result.status === 'replace') {
        io.emit(`  + ${result.name} → ${result.target ?? '?'}\n`)
      } else if (result.error !== undefined) {
        io.emit(`  ✗ ${result.name}: ${result.error}\n`)
      }
    }
  })
}

/**
 * POST /skills-nexus/project/link — `{ root, dir, confirm? }` or
 * `{ root, source, confirm? }`.
 *
 * Without `confirm` this is the synchronous preview: the plan the panel shows
 * before the user commits. With `confirm` the same plan runs as a job, since a
 * collection directory or a platform source may yield many links and the panel
 * needs pollable progress — the same two-shape contract as `/import` and
 * `/link`.
 */
async function projectLinkRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!projectGuard(req, res, 'POST')) return
  const body = await readJson(req)
  const root = await projectRootOf(strField(body, 'root'))
  const dir = strField(body, 'dir')
  const sourceId = strField(body, 'source')
  if (dir !== undefined && sourceId !== undefined) {
    throw new HttpError(400, 'ambiguous-target', { fields: ['dir', 'source'] })
  }
  if (dir === undefined && sourceId === undefined) {
    throw new HttpError(400, 'missing-field', { field: 'dir or source' })
  }

  if (sourceId !== undefined) {
    const target = await planProjectSourceTarget(root, sourceId)
    if (boolField(body, 'confirm') !== true) {
      sendData(res, projectSourceLinkPreview(root, target), 'done')
      return
    }
    await acceptProjectSourceLink(res, root, target, body)
    return
  }

  if (dir === undefined) {
    throw new HttpError(400, 'missing-field', { field: 'dir or source' })
  }
  const sourceDir = resolve(dir)
  const unsupported = projectSourceError(sourceDir)
  if (unsupported !== undefined) {
    throw new HttpError(400, 'unsupported-source', { dir: sourceDir, message: unsupported })
  }
  let isDir = false
  try {
    isDir = (await stat(sourceDir)).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) throw new HttpError(400, 'no-source', { dir: sourceDir })
  const plan = await planProjectLink(root, sourceDir)

  if (boolField(body, 'confirm') !== true) {
    sendData(
      res,
      { projectRoot: root, source: plan.source, results: plan.results },
      'done',
    )
    return
  }

  requireConfirm(
    res,
    body,
    `Link ${plan.results.length} skill(s) from "${sourceDir}" into the project skills directory?`,
  )
  await accept(res, 'project-link', `${root}+${sourceDir}`, async (io) => {
    await applyProjectLink(plan, io)
    const summary = summarizeProjectLink(plan)
    io.emit(
      `Linked ${summary.linked} skill(s) into ${root}/.dsh/skills ` +
        `(${summary.replaced} replaced, ${summary.failed} failed)\n`,
    )
    for (const result of plan.results) {
      if (result.status === 'link' || result.status === 'replace') {
        io.emit(`  + ${result.name} → ${result.target ?? '?'}\n`)
      } else if (result.error !== undefined) {
        io.emit(`  ✗ ${result.name}: ${result.error}\n`)
      }
    }
  })
}

/**
 * POST /skills-nexus/project/remove — `{ root, name, confirm }`.
 *
 * Synchronous (one link deletion is a single `rmdir`). A real directory or file
 * answers `409 not-a-link` — the refusal is the contract, not an internal
 * detail the client has to guess.
 */
async function projectRemoveRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!projectGuard(req, res, 'POST')) return
  const body = await readJson(req)
  const root = await projectRootOf(strField(body, 'root'))
  const name = strField(body, 'name')
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new HttpError(400, 'invalid-name', { name })
  }

  requireConfirm(
    res,
    body,
    `Remove the project link "${name}"? Only the link is deleted; its target directory is untouched.`,
  )
  const status = await removeProjectLink(root, name)
  if (status === 'not-found') throw new HttpError(404, 'not-found', { name })
  if (status === 'not-a-link') throw new HttpError(409, 'not-a-link', { name })
  // A link change wakes the host watcher; there is no manifest to re-read.
  sendData(res, { projectRoot: root, name, status }, 'pending')
}

/**
 * POST /skills-nexus/project/toggle — `{ root, name, enabled }`.
 *
 * Reversible: the link is moved between `.dsh/skills` and the sibling
 * `.dsh/skills-disabled`, so no confirmation gate is needed. The target
 * directory is never touched; a real directory or file at either location is
 * refused with `409`.
 */
async function projectToggleRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!projectGuard(req, res, 'POST')) return
  const body = await readJson(req)
  const root = await projectRootOf(strField(body, 'root'))
  const name = strField(body, 'name')
  const enabled = boolField(body, 'enabled')
  if (name === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
  if (enabled === undefined) throw new HttpError(400, 'missing-field', { field: 'enabled' })
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new HttpError(400, 'invalid-name', { name })
  }

  const status = await setProjectLinkEnabled(root, name, enabled)
  if (status === 'not-found') throw new HttpError(404, 'not-found', { name })
  if (status === 'not-a-link') throw new HttpError(409, 'not-a-link', { name })
  if (status === 'collision') throw new HttpError(409, 'collision', { name })

  const moved = status === 'enabled' || status === 'disabled'
  sendData(res, { projectRoot: root, name, enabled, status }, moved ? 'pending' : 'done')
}

/* ------------------------------------------------------------------ */
/* Export (channel C — package to zip, sync, loopback-only)             */
/* ------------------------------------------------------------------ */

/**
 * POST /export — `{ names?: string[], all?: boolean }` → `200 ExportResult`.
 *
 * Writes a zip under `<NEXUS_HOME>/exports/` and returns the absolute path in
 * the envelope. The panel shows that path as a copyable notice; the file stays
 * on the server (§4.4 of the field-coverage assessment: a download button is
 * a separate concern). Loopback + same-origin: exporting writes a file to
 * disk, so it is a mutation for the §12.1 guard.
 *
 * Runs synchronously — the core is read-only against nexus state and the zip
 * is a single `writeFile`, so there is no mid-flight confirmation to gate.
 * `skipped[]` is part of the result: `--all` deliberately leaves external
 * entries out, and the panel must say so.
 */
async function exportRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireMutationSafe(req, res)) return
  if (!isLoopback(req)) {
    sendError(res, 403, 'loopback only')
    return
  }
  const body = await readJson(req)
  const all = boolField(body, 'all') === true
  const names = Array.isArray(body.names)
    ? body.names.filter((n): n is string => typeof n === 'string')
    : undefined

  const out = join(
    NEXUS_HOME,
    'exports',
    all ? `nexus-export-${stamp()}.zip` : names?.length === 1 ? `${names[0]}.zip` : 'nexus-export.zip',
  )
  try {
    const result = await exportSkills({ names, all, out })
    sendData(res, result, 'done')
  } catch (err) {
    if (err instanceof ExportError) throw new HttpError(400, 'export-failed', { message: err.message })
    throw err
  }
}

/** `YYYYMMDD` in local time — same stamp as the CLI export default. */
function stamp(): string {
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
}

/* ------------------------------------------------------------------ */
/* Confirmation gate (§7.1 约定 4 / §12.2)                             */
/* ------------------------------------------------------------------ */

function requireConfirm(res: RouteResponse, body: Record<string, unknown>, question: string): void {
  if (boolField(body, 'confirm') === true) return
  throw new HttpError(409, 'confirm-required', { question })
}

/* ------------------------------------------------------------------ */
/* Cores (shared primitives, OpsIO for all messaging)                  */
/*                                                                     */
/* `add` is not here: its install phase is the one shared core in      */
/* `src/install.ts` (§10.1). update / toggle are still panel-side      */
/* mirrors of their CLI commands and are deliberately out of scope.    */
/* ------------------------------------------------------------------ */

/**
 * §6.4 Phase 2 target-attribution semantics: disable removes every link whose
 * readlink target lies inside the entry's clone; enable rebuilds the missing
 * links only, guarded by the collision check (never overwrite a manually
 * placed directory).
 */
async function toggleEntryCore(
  entry: SkillEntry,
  enabled: boolean,
): Promise<{
  name: string
  enabled: boolean
  links: Array<{ linkName: string; enabled: boolean }>
  /** True when a link was actually built or removed (§11 hotReload input). */
  changed: boolean
}> {
  let changed = false
  if (enabled) {
    const existing = new Set((await entryLinks(entry)).map((l) => l.name))
    const skillRoot = entrySkillDir(entry)
    const skills = await previewSkills(skillRoot)
    // The shared expected-set helper applies the naming invariant AND the
    // user's per-skill exclusions — the panel's whole-entry switch must not
    // resurrect an excluded skill either.
    for (const l of expectedLinks(entry, skills)) {
      if (existing.has(l.name)) continue
      if (await hasCollision(l.name)) {
        throw new HttpError(409, 'collision', { name: l.name })
      }
      await linkSkill(l.name, l.target)
      changed = true
    }
  } else {
    for (const l of await entryLinks(entry)) {
      await unlinkSkill(l.name)
      changed = true
    }
  }

  const final = await entryLinks(entry)
  return {
    name: entry.name,
    enabled: final.length > 0,
    links: final.map((l) => ({ linkName: l.name, enabled: true })),
    changed,
  }
}

/* ------------------------------------------------------------------ */
/* Route table (§7.1)                                                  */
/* ------------------------------------------------------------------ */

/** Optional runtime deps injected by src/index.ts for the workspace routes. */
export interface NexusRouteDeps {
  /** Lazy getter for the host workspace registry; undefined on headless hosts. */
  workspaces?: () => WorkspaceRegistryLike | undefined
}

export function createNexusRoutes(deps: NexusRouteDeps = {}): RouteSpec[] {
  const getRegistry = deps.workspaces ?? (() => undefined)

  async function workspacesListRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    const registry = getRegistry()
    if (!registry) {
      res.writeHead(200, JSON_HEADERS)
      res.end(JSON.stringify({ data: { available: false, items: [] } }))
      return
    }
    let rows: WorkspaceRow[]
    try {
      rows = await listWorkspaces(registry)
    } catch (err) {
      throw new HttpError(500, 'registry-error', err instanceof Error ? err.message : String(err))
    }
    res.writeHead(200, JSON_HEADERS)
    res.end(JSON.stringify({ data: { available: true, items: rows } }))
  }

  /** Resolve a registered workspace to its project root with the shared error dialect. */
  async function workspaceProjectRootFor(
    registry: WorkspaceRegistryLike,
    requested: string,
  ): Promise<string> {
    const resolved = await resolveWorkspaceTarget(registry, requested)
    if (resolved.ok) return resolved.path
    if (resolved.reason === 'invalid-path') {
      throw new HttpError(400, 'invalid-workspace', 'workspace must be an absolute path')
    }
    if (resolved.reason === 'unavailable') {
      throw new HttpError(503, 'workspace-unavailable', 'host registry threw')
    }
    if (resolved.reason === 'unregistered') {
      throw new HttpError(400, 'workspace-unregistered', 'workspace path not registered')
    }
    throw new HttpError(409, 'unsafe-root', '.dsh or its skills subdirs are a symlink — refusing to traverse')
  }

  /** Validate the single-segment name shared by the workspace project mutations. */
  function workspaceChildName(raw: string | undefined): string {
    if (raw === undefined) throw new HttpError(400, 'missing-field', { field: 'name' })
    if (raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\')) {
      throw new HttpError(400, 'invalid-name', { name: raw })
    }
    return raw
  }

  async function workspaceProjectLinkRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    if (!projectGuard(req, res, 'POST')) return
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const body = await readJson(req)
    const requested = strField(body, 'workspace')
    if (requested === undefined) throw new HttpError(400, 'missing-field', { field: 'workspace' })
    const sourceId = strField(body, 'source')
    if (sourceId === undefined) throw new HttpError(400, 'missing-field', { field: 'source' })
    const root = await workspaceProjectRootFor(registry, requested)
    const target = await planProjectSourceTarget(root, sourceId)
    if (boolField(body, 'confirm') !== true) {
      sendData(res, projectSourceLinkPreview(root, target), 'done')
      return
    }
    await acceptProjectSourceLink(res, root, target, body)
  }

  async function workspaceProjectToggleRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    if (!projectGuard(req, res, 'POST')) return
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const body = await readJson(req)
    const requested = strField(body, 'workspace')
    if (requested === undefined) throw new HttpError(400, 'missing-field', { field: 'workspace' })
    const name = workspaceChildName(strField(body, 'name'))
    const enabled = boolField(body, 'enabled')
    if (enabled === undefined) throw new HttpError(400, 'missing-field', { field: 'enabled' })
    const root = await workspaceProjectRootFor(registry, requested)
    const kind = await projectEntryKind(root, name)
    if (kind === undefined) throw new HttpError(404, 'not-found', { name })
    const status =
      kind === 'link'
        ? await setProjectLinkEnabled(root, name, enabled)
        : await setProjectFilesEnabled(root, name, enabled)
    if (status === 'not-found') throw new HttpError(404, 'not-found', { name })
    if (status === 'not-a-link' || status === 'not-files' || status === 'collision') {
      throw new HttpError(409, status, { name })
    }
    const moved = status === 'enabled' || status === 'disabled'
    sendData(res, { workspace: requested, name, enabled, kind, status }, moved ? 'pending' : 'done')
  }

  async function workspaceProjectRemoveRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    if (!projectGuard(req, res, 'POST')) return
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const body = await readJson(req)
    const requested = strField(body, 'workspace')
    if (requested === undefined) throw new HttpError(400, 'missing-field', { field: 'workspace' })
    const name = workspaceChildName(strField(body, 'name'))
    const root = await workspaceProjectRootFor(registry, requested)
    requireConfirm(
      res,
      body,
      `Remove the project link "${name}"? Only the link is deleted; its target directory is untouched.`,
    )
    const status = await removeProjectLink(root, name)
    if (status === 'not-found') throw new HttpError(404, 'not-found', { name })
    if (status === 'not-a-link') throw new HttpError(409, 'not-a-link', { name })
    sendData(res, { workspace: requested, name, status: 'removed' }, 'pending')
  }

  async function workspaceProjectRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    if (!projectGuard(req, res, 'GET')) return
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const query = queryOf(req)
    const requested = query.get('workspace')
    if (!requested) throw new HttpError(400, 'missing-field', 'workspace query required')
    const root = await workspaceProjectRootFor(registry, requested)
    const raw = query.get('sources')
    if (raw === null) {
      sendData(res, { workspace: requested, ...(await projectReport(root)) }, 'done')
      return
    }
    const selection = projectSourceSelection(raw)
    if ('error' in selection) {
      throw new HttpError(400, 'invalid-source', {
        message: selection.error,
        valid: [...PROJECT_SOURCE_IDS],
      })
    }
    sendData(res, { workspace: requested, ...(await projectReport(root, { sources: selection.configs })) }, 'done')
  }

  async function workspaceSkillsRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const requested = queryOf(req).get('workspace')
    if (!requested) throw new HttpError(400, 'missing-field', 'workspace query required')
    const resolved = await resolveWorkspaceTarget(registry, requested)
    if (!resolved.ok) {
      if (resolved.reason === 'invalid-path') throw new HttpError(400, 'invalid-workspace', 'workspace must be an absolute path')
      if (resolved.reason === 'unavailable') throw new HttpError(503, 'workspace-unavailable', 'host registry threw')
      if (resolved.reason === 'unregistered') throw new HttpError(400, 'workspace-unregistered', 'workspace path not registered')
      throw new HttpError(409, 'unsafe-root', '.dsh or its skills subdirs are a symlink — refusing to traverse')
    }
    const entries = await listProjectFiles(resolved.path)
    res.writeHead(200, JSON_HEADERS)
    res.end(JSON.stringify({ data: { workspace: resolved.path, entries } }))
  }

  async function workspaceToggleRoute(req: RouteRequest, res: RouteResponse): Promise<void> {
    const registry = getRegistry()
    if (!registry) throw new HttpError(503, 'workspace-unavailable', 'host workspace registry not available')
    const body = await readJson(req)
    const workspace = strField(body, 'workspace')
    const name = strField(body, 'name')
    if (!workspace || !name) throw new HttpError(400, 'missing-field', 'workspace and name both required')
    const enabled = boolField(body, 'enabled') ?? false
    if (/[\\/]|\.\.?$|^\.$/.test(name) || name.length === 0) {
      throw new HttpError(400, 'invalid-name', 'name must be a single non-empty segment')
    }
    const resolved = await resolveWorkspaceTarget(registry, workspace)
    if (!resolved.ok) {
      if (resolved.reason === 'invalid-path') throw new HttpError(400, 'invalid-workspace', 'workspace must be absolute')
      if (resolved.reason === 'unavailable') throw new HttpError(503, 'workspace-unavailable', 'host registry threw')
      if (resolved.reason === 'unregistered') throw new HttpError(400, 'workspace-unregistered', 'workspace path not registered')
      throw new HttpError(409, 'unsafe-root', '.dsh or its skills subdirs are a symlink — refusing to traverse')
    }
    const status: ProjectFilesToggleStatus = await setProjectFilesEnabled(resolved.path, name, enabled)
    res.writeHead(200, JSON_HEADERS)
    res.end(JSON.stringify({ data: { workspace: resolved.path, name, enabled, status } }))
  }

  return [
    { kind: 'exact', path: '/skills-nexus/ping', handler: wrap(ping) },
    { kind: 'exact', path: '/skills-nexus/list', handler: wrap(listRoute) },
    { kind: 'exact', path: '/skills-nexus/doctor', handler: wrap(doctorRoute) },
    { kind: 'exact', path: '/skills-nexus/add', handler: wrap(add) },
    { kind: 'exact', path: '/skills-nexus/import', handler: wrap(importRoute) },
    { kind: 'exact', path: '/skills-nexus/adopt', handler: wrap(adoptRoute) },
    { kind: 'exact', path: '/skills-nexus/remove', handler: wrap(remove) },
    { kind: 'exact', path: '/skills-nexus/update', handler: wrap(updateRoute) },
    { kind: 'exact', path: '/skills-nexus/check-updates', handler: wrap(checkUpdatesRoute) },
    { kind: 'exact', path: '/skills-nexus/switch-version', handler: wrap(switchVersionRoute) },
    { kind: 'exact', path: '/skills-nexus/toggle', handler: wrap(toggleRoute) },
    { kind: 'exact', path: '/skills-nexus/link', handler: wrap(linkRoute) },
    { kind: 'exact', path: '/skills-nexus/project/list', handler: wrap(projectListRoute) },
    { kind: 'exact', path: '/skills-nexus/project/link', handler: wrap(projectLinkRoute) },
    { kind: 'exact', path: '/skills-nexus/project/remove', handler: wrap(projectRemoveRoute) },
    { kind: 'exact', path: '/skills-nexus/project/toggle', handler: wrap(projectToggleRoute) },
    { kind: 'exact', path: '/skills-nexus/export', handler: wrap(exportRoute) },
    { kind: 'exact', path: '/skills-nexus/job', handler: wrap(jobStatus) },
    { kind: 'exact', path: '/skills-nexus/job/cancel', handler: wrap(jobCancel) },
    { kind: 'exact', path: '/skills-nexus/workspaces/list', handler: wrap(workspacesListRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/skills', handler: wrap(workspaceSkillsRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/toggle', handler: wrap(workspaceToggleRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/project', handler: wrap(workspaceProjectRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/project/link', handler: wrap(workspaceProjectLinkRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/project/toggle', handler: wrap(workspaceProjectToggleRoute) },
    { kind: 'exact', path: '/skills-nexus/workspace/project/remove', handler: wrap(workspaceProjectRemoveRoute) },
  ]
}
