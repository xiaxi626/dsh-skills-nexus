import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { realpath } from 'node:fs/promises'

/**
 * Filesystem layout:
 *
 *   <DSH_HOME>/                           # ~/.dsh  (or $DSH_HOME)
 *   ├── skills/                           # official DSH skills root (symlinks point here)
 *   │   ├── skill-a/        → symlink →  ~/.dsh/skills-nexus/repos/repo-a/
 *   │   └── skill-b/        → symlink →  ~/.dsh/skills-nexus/repos/repo-b/subdir/
 *   │
 *   └── skills-nexus/
 *       ├── manifest.json                 # state backend
 *       ├── .locks/                       # cross-process write-op locks (<name>.lock)
 *       └── repos/
 *           ├── repo-a/                   # git clone (full; sparse when --subdir was used)
 *           │   ├── SKILL.md
 *           │   └── references/…
 *           └── repo-b/
 *               └── skills/
 *                   └── subdir/
 *                       └── SKILL.md
 */

export const DSH_HOME: string = process.env.DSH_HOME ?? join(homedir(), '.dsh')

export const NEXUS_HOME: string =
  process.env.DSH_SKILLS_NEXUS_HOME ?? join(DSH_HOME, 'skills-nexus')

/** Official DSH user skills root — symlinks are created here so the
 *  filesystem provider discovers them automatically. */
export const OFFICIAL_SKILLS_DIR: string = join(DSH_HOME, 'skills')

/** Where nexus stores git clones: full, or sparse for `--subdir` entries. */
export const REPOS_DIR: string = join(NEXUS_HOME, 'repos')

export const MANIFEST_PATH: string = join(NEXUS_HOME, 'manifest.json')

/** Cross-process write-op lock files (§7.3 layer 3): one `<name>.lock` per entry. */
export const LOCKS_DIR: string = join(NEXUS_HOME, '.locks')

/** Absolute path to a registered repo's cloned directory. */
export function repoDir(path: string): string {
  return join(REPOS_DIR, path)
}

/** Absolute path of a skill's symlink in the official root. */
export function skillLinkPath(name: string): string {
  return join(OFFICIAL_SKILLS_DIR, name)
}

/**
 * Project-scope skills directory: `<projectRoot>/.dsh/skills`.
 *
 * The DSH filesystem provider scans this path at rank 100, ahead of the
 * user-level root this module's other constants describe, so a link placed
 * here shadows a global skill of the same name without any registration step.
 */
export function projectSkillsDir(projectRoot: string): string {
  return join(projectRoot, '.dsh', 'skills')
}

/**
 * Where disabled project entries go: a sibling of `skills`, outside the
 * provider's scanned root. Moving an entry here keeps its target/content (and
 * dangling state) intact, so re-enabling needs no remembered path. This
 * directory is the project's persisted disable state — it is never cleaned up
 * when a workspace registration disappears; re-registering the same folder
 * restores the user's choices.
 */
export function projectDisabledSkillsDir(projectRoot: string): string {
  return join(projectRoot, '.dsh', 'skills-disabled')
}

/**
 * Project-level skill directory of a platform source:
 * `<projectRoot>/<relativeDir>` (e.g. `<project>/.qoder/skills`).
 *
 * The mapping is always a POSIX-style relative path owned by nexus, so this
 * function rejects anything that could walk out of the project root before a
 * single path is joined. Source directories stay read-only; the only path nexus
 * ever writes for project scope is still `.dsh/skills{,-disabled}`.
 */
export function projectSourceSkillsDir(projectRoot: string, relativeDir: string): string {
  if (relativeDir.length === 0 || isAbsolute(relativeDir)) {
    throw new Error(`project source directory must be a relative path: "${relativeDir}"`)
  }
  // The mapping is POSIX-style by contract. A backslash is a separator on
  // Windows, so `a\..\..\b` would survive the `/` segment check and escape the
  // project root after `join`. Reject it instead of relying on constants.
  if (relativeDir.includes('\\')) {
    throw new Error(`project source directory must use POSIX separators: "${relativeDir}"`)
  }
  const segments = relativeDir.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new Error(`project source directory must not contain empty or dot segments: "${relativeDir}"`)
  }
  return join(projectRoot, ...segments)
}

/**
 * The directory a link path actually resolves to — the one way nexus reads a
 * link's target.
 *
 * Uses `fs.realpath` (not `lstat` + `readlink`) because Windows NTFS
 * junctions are invisible to `readlink` (`EINVAL`) and `lstat` reports them
 * as plain directories.  `realpath` resolves junctions correctly on every
 * platform, returning the canonical (long) path.
 *
 * Returns `undefined` when the link is absent, dangling or cyclic — the caller
 * treats that as "not one of ours", which is the pre-existing behaviour for a
 * target that cannot be resolved.
 */
export async function resolveLinkTarget(linkPath: string): Promise<string | undefined> {
  try {
    return await realpath(linkPath)
  } catch {
    return undefined
  }
}

/** @deprecated Use `repoDir` instead — kept for backward compatibility. */
export const SKILLS_DIR = REPOS_DIR

/** @deprecated Use `repoDir` instead — kept for backward compatibility. */
export function skillDir(path: string): string {
  return repoDir(path)
}
