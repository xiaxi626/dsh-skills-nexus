/** Tiny argv parser — keeps the CLI dependency-free. */

export interface AddOptions {
  /**
   * Repo specs in the order given. `add` accepts one or more; the per-repo
   * options below are rejected when more than one spec is present (see add.ts),
   * because each is inherently one-to-one with a single repo.
   */
  specs: string[]
  name?: string
  ref?: string
  /** Path of the skill root inside the cloned repo, e.g. `skills/foo`. */
  subdir?: string
  /** Automatically accept "manage this wrapped repo via nexus" prompts. */
  yes?: boolean
  /** Emit the version-1 machine report on stdout instead of human text. */
  json: boolean
}

export function parseAddArgs(argv: string[]): AddOptions {
  const specs: string[] = []
  let name: string | undefined
  let ref: string | undefined
  let subdir: string | undefined
  let yes = false
  let json = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!

    // 按第一个 `=` 拆分 --flag=value；无 `=` 时 inlineVal 为 undefined。
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--name') {
      name = inlineVal ?? argv[++i]
    } else if (flag === '--ref' || flag === '--branch') {
      ref = inlineVal ?? argv[++i]
    } else if (flag === '--subdir') {
      subdir = inlineVal ?? argv[++i]
      if (!subdir) throw new Error('--subdir requires a path, e.g. --subdir skills/foo')
    } else if (flag === '--json') {
      // Boolean flags never take an inline value — see the --yes note below.
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else if (flag === '--yes' || flag === '-y' || flag === '--force') {
      // 布尔 flag 不接受值：静默丢弃 inlineVal 会让 --yes=false 变成 yes=true，
      // 从而同时绕过 add.ts 的 wrapped-skill 确认与 >20 skill 的大集合护栏。
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      yes = true
    } else if (flag === '--dry-run') {
      // 未知 flag 整体容忍是刻意契约（见 build-on-nexus），但 --dry-run 是安全语义
      // 例外：它的全部含义就是「不要产生副作用」，静默忽略会立即安装——恰好造成
      // 用户最想避免的结果。按 flag 匹配，--dry-run=x 同样拒绝。
      throw new Error('--dry-run is not supported by add; add installs immediately. Remove the flag to install.')
    } else if (!a.startsWith('--')) {
      // 位置参数用整段 token，含 `=` 也不拆（如 owner/repo=v1）。
      // 收集全部位置参数：`add A B` 装两个仓库，不再静默丢弃靠前的（旧行为是末位覆盖）。
      specs.push(a)
    }
  }

  if (specs.length === 0) {
    throw new Error('missing repo spec, e.g. github:owner/repo')
  }
  return { specs, name, ref, subdir, yes, json }
}

/** First positional argument, or undefined. */
export function positional(argv: string[]): string | undefined {
  return argv.find((a) => !a.startsWith('-'))
}

export interface RemoveOptions {
  /**
   * Name-or-pattern tokens, in order. A token containing `*` or `?` is a glob
   * matched against registered skill names (see remove.ts); any other token is
   * an exact name.
   */
  patterns: string[]
  /** Skip the "remove N skills matching <pattern>?" confirmation guard. */
  yes: boolean
  /** Emit the version-1 machine report on stdout instead of human text. */
  json: boolean
  /**
   * Delete every entry whose `groupPath` starts with this prefix
   * (`/`-separated, segment-exact — the same rule as `toggle --group`).
   * Mutually exclusive with `patterns`; a prefix matching several entries is
   * confirmed first (or pass `--yes`).
   */
  group?: string
  /** Remove links from `<project>/.dsh/skills` instead of manifest entries. */
  project: boolean
  /** Explicit project root; requires `project`. */
  projectRoot?: string
}

/**
 * Parse `remove` args: one or more names/globs plus an optional `--group` and
 * `--yes`.
 *
 * Boolean flags reject an inline value for the same reason as parseAddArgs —
 * silently dropping it would turn `--yes=false` into yes=true and bypass the
 * multi-match deletion guard (remove.ts). `--group` takes a value, so the loop
 * is index-based to consume the following argument (or an inline `--group=`
 * form, like `parseToggleArgs`).
 */
export function parseRemoveArgs(argv: string[]): RemoveOptions {
  const patterns: string[] = []
  let yes = false
  let json = false
  let group: string | undefined
  let project = false
  let projectRoot: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--project') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      project = true
    } else if (flag === '--project-root') {
      projectRoot = inlineVal ?? argv[++i]
      if (!projectRoot || (inlineVal === undefined && projectRoot.startsWith('--'))) {
        throw new Error('--project-root requires a path, e.g. --project-root /path/to/project')
      }
    } else if (flag === '--yes' || flag === '-y' || flag === '--force') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      yes = true
    } else if (flag === '--json') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else if (flag === '--group') {
      group = inlineVal ?? argv[++i]
      if (!group) throw new Error('--group requires a group path, e.g. --group trae-cn/skills')
    } else if (!a.startsWith('-')) {
      // 名字与通配符都不以 `-` 开头（skill 名为 kebab-case），整段收集，含 `=` 也不拆。
      patterns.push(a)
    }
  }

  if (projectRoot !== undefined && !project) {
    throw new Error('--project-root requires --project (it would otherwise be silently ignored)')
  }
  if (project) {
    if (group !== undefined) {
      throw new Error('--group is not available with --project; project scope removes exact names only')
    }
    const glob = patterns.find((p) => p.includes('*') || p.includes('?'))
    if (glob !== undefined) {
      throw new Error(
        `"${glob}" looks like a glob; remove --project takes exact link names only`,
      )
    }
  }

  return {
    patterns,
    yes,
    json,
    project,
    ...(group === undefined ? {} : { group }),
    ...(projectRoot === undefined ? {} : { projectRoot }),
  }
}

export interface ListOptions {
  /** Print only skill names, one per line — the machine path (shell completion). */
  names: boolean
  /** Emit the version-1 machine report on stdout instead of the human table. */
  json: boolean
  /** Case-insensitive substring filter over name / url / subdir. */
  filter?: string
  /** List `<project>/.dsh/skills` instead of the manifest. */
  project: boolean
  /** Explicit project root; requires `project`. */
  projectRoot?: string
  /** Join the project links and the global entries into one human table. */
  all: boolean
  /** `--sources <csv|all>`: discover platform project sources; requires `project`. */
  sources?: string[]
}

/**
 * Parse `list` args. `list` has no positional form and two boolean flags,
 * which are mutually exclusive: `--names` is the newline stream shell
 * completion splits on and `--json` is the structured document — asking for
 * both has no single sensible answer, so it is a usage error rather than a
 * silent precedence rule. `--filter <query>` is an optional value-taking
 * flag that narrows the output to entries whose name, URL or subdir contain
 * the query (case-insensitive).
 *
 * Both boolean flags reject an inline value for the same reason as `--yes`
 * above: `--names=false` silently becoming `names=true` would hand a scripted
 * caller the names-only stream when it asked for the human table. Unknown
 * arguments here are usage errors: a typo like `--name` would otherwise
 * silently print the table to a script that expects one name per line.
 */
export function parseListArgs(argv: string[]): ListOptions {
  let names = false
  let json = false
  let filter: string | undefined
  let project = false
  let projectRoot: string | undefined
  let all = false
  let sources: string[] | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--names') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      names = true
    } else if (flag === '--json') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else if (flag === '--filter') {
      filter = inlineVal ?? argv[++i]
      if (!filter) throw new Error('--filter requires a query string, e.g. --filter trae')
    } else if (flag === '--project') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      project = true
    } else if (flag === '--project-root') {
      projectRoot = inlineVal ?? argv[++i]
      if (!projectRoot || (inlineVal === undefined && projectRoot.startsWith('--'))) {
        throw new Error('--project-root requires a path, e.g. --project-root /path/to/project')
      }
    } else if (flag === '--all') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      all = true
    } else if (flag === '--sources') {
      if (sources !== undefined) throw new Error('--sources may only be given once')
      const value = inlineVal ?? argv[++i]
      if (
        value === undefined ||
        value.length === 0 ||
        (inlineVal === undefined && value.startsWith('--'))
      ) {
        throw new Error(
          '--sources requires a comma-separated source list or "all", e.g. --sources qoder,trae',
        )
      }
      const parts = value.split(',').map((part) => part.trim())
      if (parts.some((part) => part.length === 0)) {
        throw new Error('--sources contains an empty source; use e.g. --sources qoder,trae')
      }
      if (parts.includes('all') && parts.length > 1) {
        throw new Error('"all" must be the only --sources value')
      }
      sources = parts
    } else {
      throw new Error(
        `unknown argument "${a}"; usage: ` +
          'dsh-skills-nexus list [--names | --json] [--filter <query>] [--project [--sources <csv|all>] | --all] [--project-root <path>]',
      )
    }
  }

  if (names && json) {
    throw new Error(
      '--names and --json are mutually exclusive; --names is the newline name stream, ' +
        '--json the structured report',
    )
  }
  if (all && (names || json)) {
    throw new Error(
      '--all is the human scope-joined table; it cannot be combined with --names or --json',
    )
  }
  if (all && project) {
    throw new Error('--all already includes the project scope; do not combine it with --project')
  }
  if (sources !== undefined && all) {
    throw new Error('--sources cannot combine with --all; --all is the scope-joined table')
  }
  if (sources !== undefined && !project) {
    throw new Error('--sources requires --project (it discovers project-level platform directories)')
  }
  if (sources !== undefined && names) {
    throw new Error('--sources cannot combine with --names; use --json for the source report')
  }
  if (projectRoot !== undefined && !project) {
    throw new Error('--project-root requires --project (it would otherwise be silently ignored)')
  }

  return {
    names,
    json,
    all,
    project,
    ...(filter === undefined ? {} : { filter }),
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(sources === undefined ? {} : { sources }),
  }
}

export interface UpdateOptions {
  /** Entry name to refresh, or undefined for every enabled entry. */
  target?: string
  /** Emit the version-1 machine report on stdout instead of human text. */
  json: boolean
}

/**
 * Parse `update` args: an optional single positional plus `--json`.
 *
 * Strict like `list`, not tolerant like `add`: `update` used to read its target
 * with `positional()` and ignore every flag, so `update --json` would have been
 * silently discarded — the exact failure mode this parser exists to prevent.
 * A second positional is rejected for the same reason: there is one target or
 * "everything enabled", and no batch form.
 */
export function parseUpdateArgs(argv: string[]): UpdateOptions {
  const positionals: string[] = []
  let json = false

  for (const a of argv) {
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--json') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else if (!a.startsWith('-')) {
      positionals.push(a)
    } else {
      throw new Error(
        `unknown argument "${a}"; usage: dsh-skills-nexus update [name] [--json]`,
      )
    }
  }

  if (positionals.length > 1) {
    throw new Error(
      `update takes one entry name at a time (got ${positionals.length}); ` +
        'run it once per entry, or pass no name to refresh every enabled entry',
    )
  }

  const target = positionals[0]
  return { ...(target === undefined ? {} : { target }), json }
}

export interface ToggleOptions {
  /** Entry names to enable/disable, in the order given. */
  names: string[]
  /** Emit the version-1 machine report on stdout instead of human text. */
  json: boolean
  /** Filter by group path prefix (`/`-separated). When set, names may be empty. */
  group?: string
  /** Toggle project links under `<project>/.dsh/skills` instead of manifest entries. */
  project?: boolean
  /** Explicit project root; requires `project`. */
  projectRoot?: string
  /** Move real project directories (not symlinks). Requires `project`. */
  files?: boolean
  /**
   * Per-skill selector: toggle one skill of a multi-skill entry instead of
   * the whole entry. Requires exactly one entry name; mutually exclusive
   * with `--group` and `--project`.
   */
  skill?: string
}

/**
 * Parse `enable`/`disable` args: one or more names plus `--json`.
 *
 * Batch like `remove` (gap-closure A3) — `positional()` already existed and
 * `remove` already accepted several tokens, so the single-name form was the
 * asymmetry. `command` is only used for the usage wording, so the two commands
 * that share this parser still name themselves in their errors.
 */
export function parseToggleArgs(argv: string[], command: 'enable' | 'disable'): ToggleOptions {
  const names: string[] = []
  let json = false
  let group: string | undefined
  let project = false
  let projectRoot: string | undefined
  let files = false
  let skill: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--json') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else if (flag === '--project') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      project = true
    } else if (flag === '--files') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      files = true
    } else if (flag === '--project-root') {
      projectRoot = inlineVal ?? argv[++i]
      if (!projectRoot || (inlineVal === undefined && projectRoot.startsWith('--'))) {
        throw new Error('--project-root requires a path, e.g. --project-root /path/to/project')
      }
    } else if (flag === '--group') {
      group = inlineVal ?? argv[++i]
      if (!group) throw new Error('--group requires a path, e.g. --group trae-cn/skills')
    } else if (flag === '--skill') {
      skill = inlineVal ?? argv[++i]
      if (!skill || (inlineVal === undefined && skill.startsWith('--'))) {
        throw new Error('--skill requires a skill name, e.g. --skill brainstorming')
      }
    } else if (!a.startsWith('-')) {
      // 名字不以 `-` 开头（skill 名为 kebab-case），整段收集，含 `=` 也不拆。
      names.push(a)
    } else {
      throw new Error(`unknown argument "${a}"; usage: dsh-skills-nexus ${command} <name>... [--group <path>] [--json]`)
    }
  }

  if (files && !project) {
    throw new Error('--files requires --project (it only moves real project-skill directories)')
  }
  if (files && group !== undefined) {
    throw new Error('--files cannot combine with --group; both target exact names')
  }
  if (projectRoot !== undefined && !project) {
    throw new Error('--project-root requires --project (it would otherwise be silently ignored)')
  }
  if (project && group !== undefined) {
    throw new Error('--group is not available with --project; project scope toggles exact link names only')
  }
  if (skill !== undefined && project) {
    throw new Error('--skill is not available with --project; project scope toggles exact link names only')
  }
  if (skill !== undefined && group !== undefined) {
    throw new Error('--skill cannot combine with --group; it targets one skill of one entry')
  }
  if (skill !== undefined && names.length !== 1) {
    throw new Error(`--skill requires exactly one entry name (got ${names.length})`)
  }
  if (names.length === 0 && !group) {
    throw new Error(
      project
        ? `missing link name; usage: dsh-skills-nexus ${command} --project <name>... [--project-root <path>] [--json]`
        : `missing skill name; usage: dsh-skills-nexus ${command} <name>... [--group <path>] [--json]`,
    )
  }

  return {
    names,
    json,
    ...(group === undefined ? {} : { group }),
    ...(project ? { project: true } : {}),
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(files ? { files: true } : {}),
    ...(skill === undefined ? {} : { skill }),
  }
}

export interface ExportOptions {
  /** Entry names to package, in the order given. */
  names: string[]
  /** Package every managed entry (disabled ones included). */
  all: boolean
  /** Output path; absent means the command's default (`<name>.zip` / dated). */
  out?: string
}

/**
 * Parse `export` args: entry names or `--all`, plus an optional `--out`.
 *
 * Unlike `add` (which has per-repo options and therefore tolerates unknown
 * flags) this rejects anything it does not know: `export` writes a file whose
 * name is derived from what it was given, so a typo silently falling back to
 * "export everything" would be worse than a usage error. `--all` and explicit
 * names are mutually exclusive for the same reason — asking for one entry and
 * silently getting the whole manifest is not a recoverable surprise.
 *
 * `--out` is the only value-taking option here; `-o` is accepted as an alias
 * and is deliberately absent from `--help`'s option list (the shell templates
 * advertise long options only, matching `-y` for `--yes`).
 */
export function parseExportArgs(argv: string[]): ExportOptions {
  const names: string[] = []
  let all = false
  let out: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    // 按第一个 `=` 拆分 --flag=value；无 `=` 时 inlineVal 为 undefined。
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--all') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      all = true
    } else if (flag === '--out' || flag === '-o') {
      out = inlineVal ?? argv[++i]
      if (!out) throw new Error(`${flag} requires a path, e.g. --out skills.zip`)
    } else if (!a.startsWith('-')) {
      names.push(a)
    } else {
      throw new Error(
        `unknown argument "${a}"; usage: dsh-skills-nexus export <name>... | --all [--out <file>]`,
      )
    }
  }

  if (all && names.length > 0) {
    throw new Error('--all packages every entry; do not combine it with entry names')
  }
  if (!all && names.length === 0) {
    throw new Error(
      'nothing to export; usage: dsh-skills-nexus export <name>... | --all [--out <file>]',
    )
  }
  return { names, all, out }
}

export interface ImportOptions {
  /** Package path — a `.zip` archive or a directory tree. */
  source: string
  /** Report what would happen; touch nothing. */
  dryRun: boolean
  /** Skip the remote probe entirely (offline: no waiting, no verdict). */
  noNetCheck: boolean
  /** Land everything as a snapshot, even when the label records a remote. */
  noRemote: boolean
  /** Restore each labelled entry at its exact recorded commit. */
  locked: boolean
  /** One entry per skill instead of one per candidate root. */
  each: boolean
  /** Replace an existing entry of the same name. */
  force: boolean
  /** Entry name override (single-entry packages). */
  name?: string
  /** Package-relative root, or a labelled entry's name. */
  subdir?: string
  /** Skip the large-collection confirmation during a git install. */
  yes: boolean
}

/**
 * Parse `import` args: exactly one package path plus its modifiers.
 *
 * Strict like `export` and `list`, not tolerant like `add`: every flag here
 * changes what lands on disk, and a typo that turned `--dry-run` into a real
 * import (or `--no-remote` into a clone) is not something the user can undo by
 * re-running. A second positional is rejected for the same reason — a package
 * path with a stray word after it is a mistake, not a batch.
 */
export function parseImportArgs(argv: string[]): ImportOptions {
  const positionals: string[] = []
  let dryRun = false
  let noNetCheck = false
  let noRemote = false
  let locked = false
  let each = false
  let force = false
  let yes = false
  let name: string | undefined
  let subdir: string | undefined

  const boolean = (flag: string, inlineVal: string | undefined): void => {
    if (inlineVal !== undefined) {
      throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    // 按第一个 `=` 拆分 --flag=value；无 `=` 时 inlineVal 为 undefined。
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    switch (flag) {
      case '--dry-run':
        boolean(flag, inlineVal)
        dryRun = true
        break
      case '--no-net-check':
        boolean(flag, inlineVal)
        noNetCheck = true
        break
      case '--no-remote':
        boolean(flag, inlineVal)
        noRemote = true
        break
      case '--locked':
        boolean(flag, inlineVal)
        locked = true
        break
      case '--each':
        boolean(flag, inlineVal)
        each = true
        break
      case '--force':
        boolean(flag, inlineVal)
        force = true
        break
      case '--yes':
      case '-y':
        boolean(flag, inlineVal)
        yes = true
        break
      case '--name':
        name = inlineVal ?? argv[++i]
        if (!name) throw new Error('--name requires a name, e.g. --name my-skill')
        break
      case '--subdir':
        subdir = inlineVal ?? argv[++i]
        if (!subdir) throw new Error('--subdir requires a path, e.g. --subdir skills/foo')
        break
      default:
        if (a.startsWith('-')) {
          throw new Error(
            `unknown argument "${a}"; usage: dsh-skills-nexus import <package> [--dry-run] [--subdir <path>]`,
          )
        }
        positionals.push(a)
    }
  }

  if (locked && (noRemote || noNetCheck)) {
    throw new Error('--locked is mutually exclusive with --no-remote and --no-net-check')
  }
  if (positionals.length === 0) {
    throw new Error('missing package path; usage: dsh-skills-nexus import <package> [--dry-run]')
  }
  if (positionals.length > 1) {
    throw new Error(
      `import takes one package at a time (got ${positionals.length}); run it once per package`,
    )
  }

  return {
    source: positionals[0]!,
    dryRun,
    noNetCheck,
    noRemote,
    locked,
    each,
    force,
    ...(name === undefined ? {} : { name }),
    ...(subdir === undefined ? {} : { subdir }),
    yes,
  }
}

export interface PurgeOptions {
  /** Actually delete — without this the command is a dry-run preview. */
  yes: boolean
  /** Emit the version-1 machine report on stdout instead of human text. */
  json: boolean
}

/**
 * Parse `purge` args: two boolean flags, nothing else.
 *
 * `purge` has no positional arguments and no value-taking options — it scans a
 * fixed set of artifact categories and either reports or deletes them. Unknown
 * arguments are usage errors: a typo like `--yess` would otherwise silently
 * turn an actual purge into a dry-run, and the user would wonder why nothing
 * was cleaned up.
 *
 * Both boolean flags reject an inline value for the same reason as `--yes` in
 * `parseAddArgs`: `--yes=false` silently becoming yes=true would bypass the
 * dry-run safety net.
 */
export function parsePurgeArgs(argv: string[]): PurgeOptions {
  let yes = false
  let json = false

  for (const a of argv) {
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    if (flag === '--yes' || flag === '-y') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      yes = true
    } else if (flag === '--json') {
      if (inlineVal !== undefined) {
        throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
      }
      json = true
    } else {
      throw new Error(`unknown argument "${a}"; usage: dsh-skills-nexus purge [--yes] [--json]`)
    }
  }

  return { yes, json }
}

export interface AdoptOptions {
  /** Registered entry to adopt. */
  name: string
  /** Where the entry really comes from — required (`adopt` never guesses a URL). */
  url: string
  /** Branch / tag / commit of the new source. */
  ref?: string
  /** Repo-relative skill root inside the new clone. */
  subdir?: string
  /** Adopt a source that yields different skills; also re-sources a git entry. */
  force: boolean
  /** Delete the pre-adopt backup on success. */
  prune: boolean
}

/**
 * Parse `adopt` args: exactly one entry name plus the source to attach.
 *
 * Strict like `import`/`export`/`list`, not tolerant like `add`: this command
 * replaces a directory the user may still need, and every flag here changes
 * what that replacement is. A typo that turned `--prune` into "keep" (or
 * `--subdir` into "the clone root") would be discovered only after the old
 * directory had been moved aside, so unknown arguments are usage errors.
 *
 * `--url` is required rather than inferred: §6 forbids URL guessing outright,
 * and the one thing this command must never do is adopt the wrong repository.
 * A second positional is rejected for the same reason a missing one is — the
 * name identifies which entry to re-source, and there is no batch form.
 */
export function parseAdoptArgs(argv: string[]): AdoptOptions {
  const positionals: string[] = []
  let url: string | undefined
  let ref: string | undefined
  let subdir: string | undefined
  let force = false
  let prune = false

  const boolean = (flag: string, inlineVal: string | undefined): void => {
    if (inlineVal !== undefined) {
      throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    // 按第一个 `=` 拆分 --flag=value；无 `=` 时 inlineVal 为 undefined。
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    switch (flag) {
      case '--force':
        boolean(flag, inlineVal)
        force = true
        break
      case '--prune':
        boolean(flag, inlineVal)
        prune = true
        break
      case '--url':
        url = inlineVal ?? argv[++i]
        if (!url) throw new Error('--url requires a repository URL, e.g. --url owner/repo')
        break
      case '--ref':
        ref = inlineVal ?? argv[++i]
        if (!ref) throw new Error('--ref requires a branch, tag or commit')
        break
      case '--subdir':
        subdir = inlineVal ?? argv[++i]
        if (!subdir) throw new Error('--subdir requires a path, e.g. --subdir skills/foo')
        break
      default:
        if (a.startsWith('-')) {
          throw new Error(
            `unknown argument "${a}"; usage: ` +
              `dsh-skills-nexus adopt <name> --url <repo> [--ref <ref>] [--subdir <path>] [--force] [--prune]`,
          )
        }
        positionals.push(a)
    }
  }

  if (positionals.length === 0) {
    throw new Error(
      'missing skill name; usage: dsh-skills-nexus adopt <name> --url <repo> [--force] [--prune]',
    )
  }
  if (positionals.length > 1) {
    throw new Error(
      `adopt takes one entry name at a time (got ${positionals.length}); run it once per entry`,
    )
  }
  if (url === undefined) {
    throw new Error(
      '--url is required: adopt attaches a source and never guesses one ' +
        '(usage: dsh-skills-nexus adopt <name> --url <repo>)',
    )
  }

  return {
    name: positionals[0]!,
    url,
    force,
    prune,
    ...(ref === undefined ? {} : { ref }),
    ...(subdir === undefined ? {} : { subdir }),
  }
}

/* ------------------------------------------------------------------ */
/* link                                                                */
/* ------------------------------------------------------------------ */

export interface LinkCLIOptions {
  /** 来源标识，由位置参数指定；`--from` 模式下为来源 ID。 */
  source: string
  /** `--from <source>`：项目来源模式；与位置参数目录互斥。 */
  from?: string
  /** 覆盖当前来源的根目录。 */
  dirOverride?: string
  /** dirOverride 的兼容别名。 */
  traeCnDir?: string
  /** Override L1 group name (default = source value). */
  group?: string
  /** Bypass name-collision checks. */
  force: boolean
  /** Preview without creating anything. */
  dryRun: boolean
  /** Emit a machine-readable report on stdout. */
  json: boolean
  /**
   * Directory-style project link: the positional is a source **directory**, and
   * the link lands in `<project>/.dsh/skills` with no manifest write.
   */
  project: boolean
  /** Explicit project root; requires `project`. */
  projectRoot?: string
}

/**
 * Parse `link` args: one source positional plus optional flags.
 *
 * Strict like `import`: the source is required and unknown flags are usage
 * errors. `--group <name>` sets the L1 group name (default = source value).
 * --source-dir 为源无关的根目录覆盖，--trae-cn-dir 保留兼容。
 */
export function parseLinkArgs(argv: string[]): LinkCLIOptions {
  const positionals: string[] = []
  let from: string | undefined
  let dirOverride: string | undefined
  let traeCnDir: string | undefined
  let group: string | undefined
  let force = false
  let dryRun = false
  let json = false
  let project = false
  let projectRoot: string | undefined

  const boolean = (flag: string, inlineVal: string | undefined): void => {
    if (inlineVal !== undefined) {
      throw new Error(`${flag} takes no value (got "${inlineVal}"); use ${flag} alone`)
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const eqIdx = a.indexOf('=')
    const flag = eqIdx !== -1 ? a.slice(0, eqIdx) : a
    const inlineVal = eqIdx !== -1 ? a.slice(eqIdx + 1) : undefined

    switch (flag) {
      case '--source-dir':
        dirOverride = inlineVal ?? argv[++i]
        if (!dirOverride || (inlineVal === undefined && dirOverride.startsWith('--'))) {
          throw new Error('--source-dir requires a path, e.g. --source-dir /path/to/.trae')
        }
        break
      case '--trae-cn-dir':
        traeCnDir = inlineVal ?? argv[++i]
        if (!traeCnDir) throw new Error('--trae-cn-dir requires a path, e.g. --trae-cn-dir /path/to/.trae-cn')
        break
      case '--group':
        group = inlineVal ?? argv[++i]
        if (!group) throw new Error('--group requires a name, e.g. --group my-skills')
        break
      case '--force':
        boolean(flag, inlineVal)
        force = true
        break
      case '--dry-run':
        boolean(flag, inlineVal)
        dryRun = true
        break
      case '--json':
        boolean(flag, inlineVal)
        json = true
        break
      case '--project':
        boolean(flag, inlineVal)
        project = true
        break
      case '--project-root':
        projectRoot = inlineVal ?? argv[++i]
        if (!projectRoot || (inlineVal === undefined && projectRoot.startsWith('--'))) {
          throw new Error('--project-root requires a path, e.g. --project-root /path/to/project')
        }
        break
      case '--from': {
        if (from !== undefined) throw new Error('--from may only be given once')
        const value = inlineVal ?? argv[++i]
        if (!value || value.startsWith('--')) {
          throw new Error('--from requires a project source, e.g. --from qoder')
        }
        if (value === 'all') {
          throw new Error(
            '--from links one source at a time; "all" is only valid for list --sources',
          )
        }
        from = value
        break
      }
      default:
        if (a.startsWith('-')) {
          throw new Error(
            `unknown argument "${a}"; usage: dsh-skills-nexus link <source> [--dry-run] [--group <name>] [--force] [--json]` +
              ' or: dsh-skills-nexus link --project <dir> | --from <source> [--project-root <path>] [--dry-run] [--json]',
          )
        }
        positionals.push(a)
    }
  }

  if (from !== undefined) {
    if (!project) {
      throw new Error('--from requires --project (it selects a platform project-level source)')
    }
    if (positionals.length > 0) {
      throw new Error(
        '--from and a directory positional are mutually exclusive; pass one or the other',
      )
    }
    if (dirOverride !== undefined || traeCnDir !== undefined || group !== undefined || force) {
      throw new Error(
        '--from links a platform source: --group, --source-dir, --trae-cn-dir and --force do not apply',
      )
    }
  }

  if (projectRoot !== undefined && !project) {
    throw new Error('--project-root requires --project (it would otherwise be silently ignored)')
  }
  if (project && (dirOverride !== undefined || traeCnDir !== undefined || group !== undefined || force)) {
    throw new Error(
      '--project links a directory: --group, --source-dir, --trae-cn-dir and --force do not apply',
    )
  }

  if (positionals.length === 0 && from === undefined) {
    throw new Error(
      project
        ? 'missing directory or --from; usage: dsh-skills-nexus link --project <dir> | --from <source> [--dry-run] [--json]'
        : 'missing source; usage: dsh-skills-nexus link <source> [--dry-run] [--group <name>] [--force] [--json]',
    )
  }
  if (positionals.length > 1) {
    const what = project ? 'directory' : 'source'
    throw new Error(
      `link takes one ${what} at a time (got ${positionals.length}); run it once per ${what}`,
    )
  }

  return {
    source: from ?? positionals[0]!,
    force,
    dryRun,
    json,
    project,
    ...(from === undefined ? {} : { from }),
    ...(dirOverride === undefined ? {} : { dirOverride }),
    ...(traeCnDir === undefined ? {} : { traeCnDir }),
    ...(group === undefined ? {} : { group }),
    ...(projectRoot === undefined ? {} : { projectRoot }),
  }
}
