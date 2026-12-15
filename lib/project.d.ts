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
import type { OpsIO } from './ops-io.js';
/**
 * A clear refusal for a source directory nexus cannot link, or `undefined`.
 *
 * Windows junctions require a local absolute target: `symlink(..., 'junction')`
 * answers a UNC path (\servershare\…) with a raw `EPERM`, which reads like a
 * permissions problem rather than an unsupported target. The check is confined
 * to win32 because a leading `//` is an ordinary path elsewhere.
 */
export declare function projectSourceError(source: string): string | undefined;
/** Parsed metadata of a skill file, read-only. */
export interface ProjectSkillInfo {
    /** Catalog name: a valid frontmatter `name`, or a sanitized fallback. */
    name: string;
    description: string;
    skillFile: string;
    resourceBase: string;
    /** True when frontmatter carries a valid name and a non-empty description. */
    valid: boolean;
    /** Frontmatter name that failed DSH's kebab-case rule, when one was present. */
    invalidName?: string;
    /** Why this file is not a usable skill (missing name/description, unreadable). */
    error?: string;
}
/** One entry found directly under `<projectRoot>/.dsh/skills/`. */
export interface ProjectSkillEntry {
    name: string;
    /** Absolute path of the entry itself. */
    path: string;
    /** `link` = a symlink/junction nexus can manage; `files` = user content. */
    kind: 'link' | 'files';
    /** Resolved (or recovered) link target; `null` for `files` and unrecoverable links. */
    target: string | null;
    /** True when a link's target is missing or is not a directory. */
    dangling: boolean;
    /** True for active entries; false for a link parked under `skills-disabled`. */
    enabled: boolean;
    /** Read-only metadata parsed from the entry (or a link's target), when it is a skill. */
    skill: ProjectSkillInfo | null;
}
/**
 * A skill **provided by the project folder itself** — the `SKILL.md` at the
 * root, one-level subdirectories, or flat `.md` files. This is the source side
 * of the project page: it is what `link --project` would link, and it is shown
 * even when the folder is not registered as a DSH workspace.
 */
export interface ProjectFolderSkill extends ProjectSkillInfo {
    /** True when an active link in `<root>/.dsh/skills` points at this resource base. */
    linked: boolean;
    /** Name of the active or disabled link, or `null` when there is none. */
    linkName: string | null;
    /** True when the only link for this resource base is parked as disabled. */
    disabled: boolean;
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
    id: string;
    label: string;
    aliases: readonly string[];
    /** POSIX-style path relative to the project root. */
    relativeDir: string;
}
/** Settled project-level platform sources: W1 then W2, in discovery order. */
export declare const PROJECT_SOURCE_CONFIGS: readonly ProjectSourceConfig[];
/** Health of a platform source directory itself. */
export type ProjectSourceState = 'ready' | 'missing' | 'not-a-directory' | 'unsafe' | 'duplicate';
export interface ProjectSourceInfo {
    id: string;
    label: string;
    aliases: string[];
    relativeDir: string;
    dir: string;
    /** True when the source path exists and is a directory. */
    present: boolean;
    state: ProjectSourceState;
    error?: string;
    duplicateOf?: string;
}
/** What discovery knows about one skill offered by a platform source. */
export type ProjectSourceSkillState = 'available' | 'linked' | 'disabled' | 'collision' | 'invalid' | 'unsafe' | 'unsupported-flat';
export interface ProjectSourceSkill {
    source: string;
    aliases: string[];
    /** Derived link name (or a display fallback when no name can be derived). */
    name: string;
    /** Absolute resource base; `null` only for a result without a target. */
    target: string | null;
    skillFile: string;
    description: string;
    valid: boolean;
    /** False for `invalid`, `unsafe` and `unsupported-flat`. */
    linkable: boolean;
    state: ProjectSourceSkillState;
    error?: string;
    linked: boolean;
    disabled: boolean;
    /** Name of the existing link when `linked`/`disabled`, else `null`. */
    linkName: string | null;
    /** Other selected source IDs deriving the same link name. */
    conflictWith?: string[];
}
export interface ProjectSourceLocation {
    config: ProjectSourceConfig;
    dir: string;
    canonicalDir: string;
}
export type ProjectSourceErrorCode = 'unknown-source' | 'missing' | 'not-a-directory' | 'unsafe' | 'unsupported-source';
export interface ProjectSourceResolutionError {
    error: string;
    code: ProjectSourceErrorCode;
}
/** Result of moving a project link between active and disabled. */
export type ProjectToggleStatus = 'enabled' | 'disabled' | 'already-enabled' | 'already-disabled' | 'not-found' | 'not-a-link' | 'collision' | 'failed';
/** The project page's one read-only report. */
export interface ProjectReport {
    projectRoot: string;
    folderSkills: ProjectFolderSkill[];
    entries: ProjectSkillEntry[];
    /** Present only when platform-source discovery was requested. */
    sources?: ProjectSourceInfo[];
    sourceSkills?: ProjectSourceSkill[];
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
export type ProjectLinkStatus = 'link' | 'replace' | 'unchanged' | 'collision' | 'invalid';
export interface ProjectLinkResult {
    name: string;
    target: string | null;
    status: ProjectLinkStatus;
    /** Set when the entry cannot be (or failed to be) linked. */
    error?: string;
}
export interface ProjectLinkPlan {
    root: string;
    source: string;
    results: ProjectLinkResult[];
    /** Set for a platform-source plan (`link --project --from`). */
    sourceId?: string;
    sourceAliases?: string[];
}
/**
 * Result of moving a **real** (non-link) entry between the active and
 * disabled project roots. Deliberately a separate union from
 * `ProjectToggleStatus`: `not-files` means "this is a link, use the link
 * toggle", which is the exact opposite of the link function's `not-a-link`.
 */
export type ProjectFilesToggleStatus = 'enabled' | 'disabled' | 'already-enabled' | 'already-disabled' | 'not-found' | 'not-files' | 'collision' | 'failed';
/** One real (non-link) entry under `<projectRoot>/.dsh/skills{,-disabled}`. */
export interface ProjectFileEntry {
    name: string;
    /** Absolute path of the real directory or flat markdown file. */
    path: string;
    /** True for entries under `.dsh/skills`, false for `.dsh/skills-disabled`. */
    enabled: boolean;
    skill: ProjectSkillInfo | null;
}
export interface ProjectLinkSummary {
    linked: number;
    replaced: number;
    unchanged: number;
    failed: number;
}
export type ProjectRemoveStatus = 'removed' | 'not-found' | 'not-a-link';
/** What kind of entry currently occupies a name in the project skills roots. */
export type ProjectEntryKind = 'link' | 'files';
/** Absolute path of one entry in the project skills root. */
export declare function projectSkillPath(root: string, name: string): string;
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
export declare function listProjectSkills(root: string): Promise<ProjectSkillEntry[]>;
/**
 * Scan the project folder's **own** skills (root `SKILL.md`, one-level
 * subdirectories, flat `.md` files) and mark which ones already have a link in
 * `<root>/.dsh/skills`. Read-only: this is the source side of the page, not a
 * managed project entry.
 */
export declare function scanProjectFolder(root: string, entries?: ProjectSkillEntry[]): Promise<ProjectFolderSkill[]>;
/** One read-only report for the project page: folder sources plus installed entries. */
export declare function projectReport(root: string, options?: {
    sources?: readonly ProjectSourceConfig[];
}): Promise<ProjectReport>;
/**
 * Every accepted project-source ID, canonical first then aliases, in mapping
 * order. Kept separate so help text, completions and error messages all list
 * the same set the resolver accepts.
 */
export declare const PROJECT_SOURCE_IDS: readonly string[];
/**
 * Validate a `list --sources` selection.
 *
 * `all` expands to every mapping and must stand alone; any other value is a
 * canonical ID or an alias. The result keeps mapping order rather than input
 * order and removes duplicates, so two aliases of one physical directory never
 * produce a second discovery item.
 */
export declare function resolveProjectSourceSelection(raw: readonly string[]): {
    configs: ProjectSourceConfig[];
} | {
    error: string;
    valid: string[];
};
/**
 * Resolve one project source for linking. Unlike selection this refuses `all`:
 * a link operation has one physical source directory. Every failure carries a
 * machine-readable code so the CLI and HTTP layer can keep their distinct exit
 * codes and error responses.
 */
export declare function resolveProjectSource(projectRoot: string, id: string): Promise<ProjectSourceLocation | ProjectSourceResolutionError>;
/**
 * Build a link plan without touching the filesystem.
 *
 * The first skill that claims a name wins; a second one deriving the same name
 * in the same scan is reported as a collision instead of silently overwriting
 * the first (the two skills have different targets, so no order-independent
 * answer exists). An existing link is `replace` unless it already points at
 * the same directory; user content is always `collision`.
 */
export declare function planProjectLink(root: string, sourceDir: string): Promise<ProjectLinkPlan>;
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
export declare function planProjectSourceLink(root: string, location: ProjectSourceLocation): Promise<ProjectLinkPlan>;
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
export declare function applyProjectLink(plan: ProjectLinkPlan, io: OpsIO): Promise<ProjectLinkPlan>;
/** Count a plan's outcomes (a result that carries an error counts as failed). */
export declare function summarizeProjectLink(plan: ProjectLinkPlan): ProjectLinkSummary;
/**
 * Classify the entry named `name` across the active and disabled project roots.
 *
 * The active root wins when both carry the same name, mirroring
 * `listProjectSkills`. A proven link reports `link`; anything else that exists
 * at the path is user content (`files`). Absent names and non-direct child names
 * report `undefined`.
 */
export declare function projectEntryKind(root: string, name: string): Promise<ProjectEntryKind | undefined>;
/**
 * Enable or disable one project link without touching its target.
 *
 * Disabling **moves the link** from `<root>/.dsh/skills/<name>` to the sibling
 * `<root>/.dsh/skills-disabled/<name>`, which the provider does not scan; the
 * link itself still carries the target, so enabling is a move back and no
 * remembered path or state file is needed. A real directory or file at either
 * location is never moved: `not-a-link` / `collision` is returned instead.
 */
export declare function setProjectLinkEnabled(root: string, name: string, enabled: boolean): Promise<ProjectToggleStatus>;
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
export declare function setProjectFilesEnabled(root: string, name: string, enabled: boolean): Promise<ProjectFilesToggleStatus>;
/**
 * List real entries in both project roots **without name deduplication**.
 *
 * `listProjectSkills()` keeps a `seen` set so the active root wins on a name
 * clash. That rule is correct for links but wrong here: a disabled real entry
 * must stay visible even when the active root holds a same-named entry,
 * otherwise the user can never re-enable it.
 */
export declare function listProjectFiles(root: string): Promise<ProjectFileEntry[]>;
/**
 * Remove the link called `name` from the project skills root.
 *
 * Only a proven link is removed. A real directory or file returns `not-a-link`
 * and is left byte-for-byte untouched — the whole safety argument of project
 * scope, so `unlinkAt`'s refusal is surfaced rather than worked around. A
 * disabled link is removable from its parked location too.
 */
export declare function removeProjectLink(root: string, name: string): Promise<ProjectRemoveStatus>;
/** Every dangling link in the project skills root (doctor's project check). */
export declare function projectDanglingLinks(root: string): Promise<Array<{
    name: string;
    target: string | null;
}>>;
//# sourceMappingURL=project.d.ts.map