/**
 * The typed client for the `/skills-nexus/*` routes (§10.1).
 *
 * One fetch wrapper per §7.1 dialect: success envelopes unwrap to
 * `{ data, hotReload }`; failures throw `ApiError` carrying the status, the
 * `error` code and the optional `data` payload. The destructive routes rely on
 * the server's `409 confirm-required` as the single source of the consequence
 * wording (§12.2) — `confirmable()` plays the ask-then-retry flow on top of it.
 *
 * The transport is injectable as a narrow structural type so the whole module
 * is unit-testable in Node without a server, and so the browser bundle keeps
 * its only platform dependency on `fetch` itself. Contract types are declared
 * here on purpose (client-side mirror of the server responses, not an import
 * across the bundler/node module-resolution split). The one exception is
 * `import-decision.js`: it is dependency-free by construction precisely so this
 * half can render the same §10.2 verdict wording the CLI prints.
 */
import type { ImportDecision } from '../import-decision.js';
/** Response surface this client needs (a subset of the DOM `Response`). */
export interface ApiFetchResponse {
    readonly status: number;
    json(): Promise<unknown>;
}
export interface ApiFetchInit {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    /**
     * `string` for the JSON routes; `Blob` for the package upload, which sends the
     * chosen `File`'s bytes as the raw body (the filename travels in
     * `x-nexus-filename`, see `importPreview` / `importPackage`).
     */
    readonly body?: string | Blob;
}
/** Injectable transport — the real `fetch` satisfies this shape. */
export type ApiFetch = (input: string, init?: ApiFetchInit) => Promise<ApiFetchResponse>;
export type HotReload = 'pending' | 'done' | 'unsupported';
/** One envelope-level failure: status + `{ error, data? }` (§7.1 约定 2/4). */
export declare class ApiError extends Error {
    readonly status: number;
    readonly error: string;
    readonly data?: unknown | undefined;
    constructor(status: number, error: string, data?: unknown | undefined);
}
export interface Envelope<T> {
    data: T;
    hotReload?: HotReload;
}
export interface ListLink {
    linkName: string;
    skillName: string;
    enabled: boolean;
}
export interface UpdateStatus {
    hasUpdate: boolean;
    latestCommit: string | null;
    checkedAt: string;
}
export interface ListEntry {
    name: string;
    url: string;
    ref: string;
    subdir: string | null;
    commit: string | null;
    /** Present and true only for an explicit package commit lock. */
    locked?: boolean;
    /**
     * True when the entry records a git source — the server's own
     * `hasGitSource` predicate, which decides whether `update` /
     * `switch-version` are accepted or answered `400 not-a-git-clone`.
     */
    hasGitSource: boolean;
    /**
     * Who owns the directory the entry exposes. `managed` = nexus created
     * `repos/<path>` and `remove` may delete it. `external` = a `--link-only`
     * adoption: the entry only links a directory the user owns, so `remove`
     * deletes the links and the manifest entry but never that directory, and
     * `adopt` refuses the entry outright.
     *
     * Served by `GET /list` (the server's `isExternalEntry` predicate) rather
     * than inferred here: the panel needs it to tell "no source yet" from "not
     * ours to re-source", and only the manifest knows which is true.
     */
    ownership: 'managed' | 'external';
    enabled: boolean;
    links: ListLink[];
    update: UpdateStatus | null;
    /** Hierarchical group path, set for external entries from the link channel. */
    groupPath?: string[];
    /** Absolute path to the external skill directory, set for external entries. */
    externalDir?: string;
}
export interface DoctorReport {
    version: number;
    checks: Array<{
        id: string;
        status: string;
        detail?: string;
        issues: unknown[];
    }>;
    summary: {
        errors: number;
        warnings: number;
        updates: number;
    };
}
export type JobKind = 'add' | 'import' | 'adopt' | 'update' | 'switch-version' | 'link' | 'project-link';
export type JobStatus = 'running' | 'done' | 'error' | 'cancelled';
/** §7.5 Job schema as `GET /job` serves it. */
export interface Job {
    id: string;
    kind: JobKind;
    name: string;
    status: JobStatus;
    stage?: string;
    detail?: string;
    output: string[];
    error?: string;
    startedAt: string;
    endedAt?: string;
}
export interface AddBody {
    url: string;
    /** Overrides the derived entry name; the panel's optional field. */
    name?: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
}
export interface SwitchVersionBody {
    name: string;
    ref: string;
    refType?: 'branch' | 'tag' | 'commit';
    confirm?: boolean;
}
export interface AdoptBody {
    name: string;
    /** Required, never guessed (§6): the panel asks the user for it. */
    url: string;
    ref?: string;
    subdir?: string;
    /** Re-source an entry that already has a git source. */
    force?: boolean;
    /** Delete the pre-adopt backup instead of reporting where it was kept. */
    prune?: boolean;
    confirm?: boolean;
}
/**
 * The four verdicts of §10.2 as the client consumes them — a structural mirror
 * of the server's `ImportPlan` (like every other contract type here, so the
 * bundler/node module split is not crossed). The wording of a decision is
 * rendered by `describeDecision` from `../import-decision.js`, which both the
 * CLI and the panel import: pure, dependency-free, so it can be in this bundle.
 */
export interface ImportPlan {
    source: string;
    format: 'zip' | 'directory';
    labelled: boolean;
    manifestOnly: boolean;
    entries: ImportPlanEntry[];
    skipped: Array<{
        name: string;
        reason: string;
    }>;
    candidate?: string;
    peel: number;
    files: number;
}
/** Result of the synchronous `POST /export` route (channel C). */
export interface ExportResult {
    out: string;
    format: 'zip' | 'directory';
    entries: number;
    files: number;
    skipped: Array<{
        name: string;
        reason: string;
    }>;
}
/** Body of `POST /export`: either name a set or export every managed entry. */
export interface ExportBody {
    names?: string[];
    all?: boolean;
}
export interface ImportPlanEntry {
    name: string;
    root: string;
    subdir?: string;
    skills: Array<{
        name: string;
        root: string;
        links: string[];
    }>;
    enabled: boolean;
    decision: ImportDecision;
    conflict: boolean;
    files: number;
}
/**
 * One skill discovered under the trae-cn root (client-side mirror of the
 * server's `LinkPlanEntry`).
 */
export interface LinkPlanEntry {
    /** Flat management name = `groupPath.join('.')`. */
    name: string;
    /** Hierarchical group path, e.g. `['trae-cn', 'skills', 'brainstorming']`. */
    groupPath: string[];
    /** Absolute path to the external skill directory. */
    externalDir: string;
    /** Frontmatter skill name (for display). */
    skillName: string;
}
/** The full link preview — every planned entry plus any name collisions. */
export interface LinkPlan {
    /** Source identifier (currently always 'trae-cn'). */
    source: string;
    /** Entries that would be (or were) created. */
    entries: LinkPlanEntry[];
    /** Names that already exist in the manifest (skipped unless `--force`). */
    conflicts: string[];
}
/**
 * A derived group state: for each distinct group prefix, whether all/none/some
 * of its members are enabled. Served by `GET /list` alongside `entries`.
 */
export interface GroupState {
    path: string[];
    state: 'on' | 'off' | 'mixed';
    count: number;
}
/** Read-only metadata parsed from a SKILL.md (or flat .md) file. */
export interface ProjectSkillInfo {
    name: string;
    description: string;
    skillFile: string;
    resourceBase: string;
    valid: boolean;
    invalidName?: string;
    error?: string;
}
/** A skill the project folder itself provides, with its link state. */
export interface ProjectFolderSkill extends ProjectSkillInfo {
    linked: boolean;
    linkName: string | null;
    /** True when the only link for this resource base is parked as disabled. */
    disabled: boolean;
}
/** One entry under `<project>/.dsh/skills`, as `GET /project/list` serves it. */
export interface ProjectSkillEntry {
    name: string;
    /** Absolute path of the entry itself. */
    path: string;
    kind: 'link' | 'files';
    /** Absolute link target; null for user files and unrecoverable links. */
    target: string | null;
    /** True when a link's target is missing or is not a directory. */
    dangling: boolean;
    /** True for active entries; false for a link parked under `skills-disabled`. */
    enabled: boolean;
    /** Parsed metadata when the entry (or a link's target) is a skill, else null. */
    skill: ProjectSkillInfo | null;
}
/** Health of one platform source directory (server `ProjectSourceState`). */
export type ProjectSourceState = 'ready' | 'missing' | 'not-a-directory' | 'unsafe' | 'duplicate';
/** One platform project source, as `GET /project/list?sources=` reports it. */
export interface ProjectSourceInfo {
    id: string;
    label: string;
    aliases: string[];
    /** POSIX-style path relative to the project root. */
    relativeDir: string;
    /** Absolute source directory. */
    dir: string;
    present: boolean;
    state: ProjectSourceState;
    error?: string;
    duplicateOf?: string;
}
/** What discovery knows about one skill offered by a platform source. */
export type ProjectSourceSkillState = 'available' | 'linked' | 'disabled' | 'collision' | 'invalid' | 'unsafe' | 'unsupported-flat';
/** One skill inside a platform project source. */
export interface ProjectSourceSkill {
    /** Canonical source ID (an alias such as `qoder-cn` is normalized away). */
    source: string;
    aliases: string[];
    name: string;
    target: string | null;
    skillFile: string;
    description: string;
    valid: boolean;
    linkable: boolean;
    state: ProjectSourceSkillState;
    error?: string;
    linked: boolean;
    disabled: boolean;
    linkName: string | null;
    conflictWith?: string[];
}
/** One host-registered workspace row from `/workspaces/list`. */
export interface WorkspaceRow {
    id: string;
    path: string;
    title: string;
    projectRoot: string;
    exists: boolean;
}
/** One real (non-link) entry from `/workspace/skills`. */
export interface ProjectFileEntry {
    name: string;
    path: string;
    enabled: boolean;
    skill: ProjectSkillInfo | null;
}
/** Union accepted by `workspaceToggle`'s status field. */
export type WorkspaceToggleStatus = 'enabled' | 'disabled' | 'already-enabled' | 'already-disabled' | 'not-found' | 'not-files' | 'collision' | 'failed';
/** The project page's one read-only report. */
export interface ProjectReport {
    projectRoot: string;
    folderSkills: ProjectFolderSkill[];
    entries: ProjectSkillEntry[];
    /** Present only when platform-source discovery was requested. */
    sources?: ProjectSourceInfo[];
    sourceSkills?: ProjectSourceSkill[];
}
/** A registered workspace's project report, carrying the requested workspace path. */
export interface WorkspaceProjectReport extends ProjectReport {
    workspace: string;
}
/** Which project entry kind a workspace toggle dispatched to. */
export type WorkspaceProjectToggleKind = 'link' | 'files';
/** Result of `POST /workspace/project/toggle`. */
export interface WorkspaceProjectToggleResult {
    workspace: string;
    name: string;
    enabled: boolean;
    kind: WorkspaceProjectToggleKind;
    status: string;
}
export type ProjectLinkStatus = 'link' | 'replace' | 'unchanged' | 'collision' | 'invalid';
/** One planned/executed project link (server mirror of `ProjectLinkResult`). */
export interface ProjectLinkResult {
    name: string;
    target: string | null;
    status: ProjectLinkStatus;
    error?: string;
}
/** The synchronous `POST /project/link` preview. */
export interface ProjectLinkPlan {
    projectRoot: string;
    source: string;
    results: ProjectLinkResult[];
    /** Set for a platform-source plan (`source` mode). */
    sourceId?: string;
    sourceAliases?: string[];
}
/** `POST /project/link` answers either the preview or a `202` job. */
export type ProjectLinkResponse = ProjectLinkPlan | {
    jobId: string;
};
/** True when a project-link response is the preview rather than a job. */
export declare function isProjectLinkPlan(value: ProjectLinkResponse): value is ProjectLinkPlan;
/** Body of `POST /import`; the package travels beside them, as the body. */
export interface ImportBody {
    /** Preview only: answers the plan synchronously, touches no nexus state. */
    dryRun?: boolean;
    /** The remaining options (with `dryRun: false`) require this. */
    confirm?: boolean;
    /** Overrides the entry name (single-entry packages only). */
    name?: string;
    /** Restricts a labelled package to one entry name. */
    subdir?: string;
    each?: boolean;
    /** Replace an already-registered entry (honoured only with `confirm`). */
    force?: boolean;
    noRemote?: boolean;
    noNetCheck?: boolean;
    locked?: boolean;
}
/** Body of `POST /link`: register external skills as manifest entries. */
export interface LinkBody {
    /** 已配置的来源标识，例如 trae-cn 或 trae。 */
    source: string;
    /** 覆盖当前来源在服务端的根目录。 */
    sourceDir?: string;
    /** sourceDir 的兼容别名。 */
    traeCnDir?: string;
    /** Override the L1 group name (default: the source value). */
    group?: string;
    /** Bypass name-collision checks and overwrite existing entries. */
    force?: boolean;
    /** Required for the actual execution; absent = synchronous preview. */
    confirm?: boolean;
}
export interface NexusApi {
    list(): Promise<Envelope<{
        entries: ListEntry[];
        groupStates: GroupState[];
    }>>;
    doctor(): Promise<Envelope<DoctorReport>>;
    add(body: AddBody): Promise<Envelope<{
        jobId: string;
    }>>;
    importPreview(file: File, opts?: ImportBody): Promise<Envelope<{
        plan: ImportPlan;
    }>>;
    importPackage(file: File, opts?: ImportBody): Promise<Envelope<{
        jobId: string;
    }>>;
    adopt(body: AdoptBody): Promise<Envelope<{
        jobId: string;
    }>>;
    remove(name: string, confirm?: boolean): Promise<Envelope<{
        name: string;
        removed: boolean;
        links: string[];
    }>>;
    removeGroup(group: string, confirm?: boolean): Promise<Envelope<{
        group: string;
        results: Array<{
            name: string;
            removed: boolean;
            links: string[];
        }>;
    }>>;
    update(name: string, confirm?: boolean): Promise<Envelope<{
        jobId: string;
    }>>;
    checkUpdates(): Promise<Envelope<{
        results: unknown;
    }>>;
    switchVersion(body: SwitchVersionBody): Promise<Envelope<{
        jobId: string;
    }>>;
    toggle(name: string, enabled: boolean, skill?: string): Promise<Envelope<{
        name: string;
        enabled: boolean;
        links: Array<{
            linkName: string;
            enabled: boolean;
        }>;
    }>>;
    toggleGroup(group: string, enabled: boolean): Promise<Envelope<{
        group: string;
        results: Array<{
            name: string;
            enabled: boolean;
            changed: boolean;
        }>;
    }>>;
    linkPreview(source: string, opts?: Omit<LinkBody, 'source' | 'confirm'>): Promise<Envelope<{
        plan: LinkPlan;
    }>>;
    linkLocal(source: string, opts?: Omit<LinkBody, 'source' | 'confirm'>): Promise<Envelope<{
        jobId: string;
    }>>;
    /** `GET /project/list?root=` — folder skills plus the project skills root. */
    projectList(root: string, sources?: readonly string[] | 'all'): Promise<Envelope<ProjectReport>>;
    /** Without `confirm` a preview; with it a job that creates the links. */
    projectLink(root: string, dir: string, confirm?: boolean): Promise<Envelope<ProjectLinkResponse>>;
    /** Links one platform project source (an ID or alias), never a directory. */
    projectSourceLink(root: string, source: string, confirm?: boolean): Promise<Envelope<ProjectLinkResponse>>;
    /** Removes one proven link; the target directory is never touched. */
    projectRemove(root: string, name: string, confirm?: boolean): Promise<Envelope<{
        projectRoot: string;
        name: string;
        status: 'removed';
    }>>;
    /** Moves one project link between active and `skills-disabled`; target untouched. */
    projectToggle(root: string, name: string, enabled: boolean): Promise<Envelope<{
        projectRoot: string;
        name: string;
        enabled: boolean;
        status: string;
    }>>;
    /** Host-registered workspace rows — only populated on DSH web profile. */
    workspacesList(): Promise<Envelope<{
        available: boolean;
        items: WorkspaceRow[];
    }>>;
    /** Real (non-link) entries under `<ws>/.dsh/skills{,-disabled}`. */
    workspaceSkills(workspace: string): Promise<Envelope<{
        workspace: string;
        entries: ProjectFileEntry[];
    }>>;
    /** Toggle one real entry via the host-authorised workspace route. */
    workspaceToggle(workspace: string, name: string, enabled: boolean): Promise<Envelope<{
        workspace: string;
        name: string;
        enabled: boolean;
        status: WorkspaceToggleStatus;
    }>>;
    /** Full project report for one registered workspace (root + platform sources). */
    workspaceProject(workspace: string, sources?: readonly string[] | 'all'): Promise<Envelope<WorkspaceProjectReport>>;
    /** Links one platform project source inside a registered workspace. */
    workspaceProjectSourceLink(workspace: string, source: string, confirm?: boolean): Promise<Envelope<ProjectLinkResponse>>;
    /** Toggles a link or real entry inside a registered workspace. */
    workspaceProjectToggle(workspace: string, name: string, enabled: boolean): Promise<Envelope<WorkspaceProjectToggleResult>>;
    /** Removes one project link inside a registered workspace. */
    workspaceProjectRemove(workspace: string, name: string, confirm?: boolean): Promise<Envelope<{
        workspace: string;
        name: string;
        status: 'removed';
    }>>;
    job(id: string): Promise<Envelope<{
        job: Job;
    }>>;
    cancelJob(id: string): Promise<Envelope<{
        id: string;
        status: JobStatus;
    }>>;
    export(body: ExportBody): Promise<Envelope<ExportResult>>;
}
/**
 * Build the api object over an injectable transport. The default binds the
 * global `fetch` (the browser half runs same-origin — paths only, no host).
 */
export declare function createApi(fetchImpl?: ApiFetch): NexusApi;
/** True for the `409 confirm-required` dialect the destructive routes answer. */
export declare function isConfirmRequired(err: unknown): err is ApiError;
/** The `data.question` of a confirm-required error, when present. */
export declare function confirmQuestion(err: unknown): string | undefined;
/**
 * The ask-then-retry flow: run `fn(false)`; on a confirm-required answer show
 * the server's question through `ask`, and — only if the user accepts — run
 * `fn(true)`. Any other error propagates; a declined ask resolves `undefined`.
 */
export declare function confirmable<T>(fn: (confirm: boolean) => Promise<T>, ask: (question: string) => Promise<boolean>): Promise<T | undefined>;
/** The question inside an errored job (`NeedsConfirm` → job error, §7.5). */
export declare function jobConfirmationQuestion(job: Job): string | undefined;
/** `pollJob` gave up waiting — the job is still `running` past `maxWaitMs`. */
export declare class PollTimeoutError extends Error {
    readonly job: Job;
    constructor(job: Job);
}
export interface PollOptions {
    /** Steady-state interval between polls, after the two early backoff steps (default 1000ms). */
    intervalMs?: number;
    /** Give up polling after this long (default 10 minutes). */
    maxWaitMs?: number;
    /** Injectable sleep — tests resolve immediately. */
    sleep?: (ms: number) => Promise<void>;
    /** Called after every poll (running or not). */
    onTick?: (job: Job) => void;
}
/**
 * Poll `GET /job?id=` until the job leaves `running`. Resolves the settled
 * job; throws `PollTimeoutError` (carrying the last snapshot) past the
 * deadline — the job itself keeps running server-side and can still be
 * cancelled or found by a later poll.
 *
 * The first request goes out immediately, so an already-settled job never
 * waits; only a still-running first answer pays the 200/400ms backoff steps,
 * after which polling holds at `intervalMs`. The deadline budget, the
 * cancellation and error return, and the timeout throw are untouched — this
 * moves *when* we look, never *what we do* about what we saw.
 */
export declare function pollJob(api: NexusApi, id: string, opts?: PollOptions): Promise<Job>;
/**
 * The full reconciliation snapshot: both fields the list response carries.
 * Reuses the existing `ListEntry` and `GroupState` definitions rather than
 * creating a second shape with different field meanings — the panel needs
 * groupStates to keep its switches in sync without a redundant list call.
 */
export type ReconcileResult = {
    entries: ListEntry[];
    groupStates: GroupState[];
};
/** `reconcileList` gave up before the list reflected the mutation. */
export declare class ReconcileTimeoutError extends Error {
    readonly entries: ListEntry[];
    readonly groupStates: GroupState[];
    constructor(entries: ListEntry[], groupStates: GroupState[]);
}
export interface ReconcileOptions {
    /** Interval between polls (default 250ms). */
    intervalMs?: number;
    /** Give up after this long (default 2000ms — the §11 budget). */
    timeoutMs?: number;
    /** Injectable sleep — tests resolve immediately. */
    sleep?: (ms: number) => Promise<void>;
    /** Called after every poll that did not yet satisfy `until`, with the full snapshot. */
    onTick?: (result: ReconcileResult) => void;
}
/**
 * §11 reconciliation for a `hotReload: 'pending'` mutation: poll `list` until
 * `until` accepts the snapshot — i.e. the link change the host watcher is
 * about to confirm is visible. Resolves the full snapshot (both entries and
 * groupStates from the same response); throws `ReconcileTimeoutError`
 * (carrying both fields of the last response) past the deadline — the caller
 * downgrades to a manual-refresh hint.
 *
 * The groupStates are carried alongside entries so that the panel's success,
 * tick, and timeout paths can update both state variables from one snapshot,
 * eliminating the redundant `api.list()` call that was previously needed.
 */
export declare function reconcileList(api: NexusApi, until: (entries: ListEntry[]) => boolean, opts?: ReconcileOptions): Promise<ReconcileResult>;
//# sourceMappingURL=api.d.ts.map