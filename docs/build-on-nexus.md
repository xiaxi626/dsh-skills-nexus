# Building on nexus — machine interfaces for tool authors

> [中文](build-on-nexus.zh-CN.md) | **English**

You want to build a tool — a GUI, a sync daemon, a CI job, a higher-level
installer — that installs GitHub `SKILL.md` repos into DSH. This page is the
contract you can build on, and, just as importantly, the list of things that
are **not** promised so you never build on sand.

## Why build on nexus instead of reinventing it

"Install this GitHub skill into DSH" sounds like one `git clone`. It is not.
A correct installer has to handle a pile of fiddly, cross-platform problems —
all of which nexus already solves and hides behind one command:

- **Repo spec parsing** — `github:owner/repo[#ref]`, full `https://` URLs
  (including `/tree/<ref>/...` subpaths), `git+https://`, `git@` / `ssh://`,
  and bare `owner/repo` shorthand all resolve to the same clone.
- **Clone with retry** — shallow clone with bounded exponential-backoff retry,
  so a flaky network does not leave a half-installed skill.
- **Ref pinning + a lock** — pin a branch, tag, or commit with `#ref`; the
  resolved commit is recorded as a lightweight lock. `update` fast-forwards
  branch pins but only *verifies* tag/commit pins (restoring drift), so a
  pinned version never silently moves.
- **Frontmatter normalization** — invalid kebab-case names are fixed and a
  missing `description` is filled in at install time, so the official provider
  never silently skips a skill because of bad frontmatter.
- **Collection repos** — `--subdir` installs one skill out of a bundle; flat
  `*.md` docs are filtered out; installing more than 20 skills at once is
  guarded by a confirmation prompt.
- **Symlink materialization** — one symlink per skill in `~/.dsh/skills/`,
  using Windows directory junctions where needed — no Developer Mode, no admin.
- **Discovery is free** — the official DSH filesystem provider scans
  `~/.dsh/skills/` and serves the skills; there is no custom provider to write
  or maintain.

All of this is dependency-free and runs anywhere Node ≥ 20 does. Your tool gets
it by running `dsh-skills-nexus add …` and reading state back through the two
stable interfaces below — instead of re-implementing clone/pin/normalize/link
and getting the Windows-junction and frontmatter edge cases wrong.

## The interfaces you can depend on

Nexus exposes four machine-readable paths. All four are stable contracts;
everything else about the CLI is human-facing and may change.

- **Read-only:** `list --names` and `doctor --json` (below).
- **Write-side:** `add --json`, `update --json`, `remove --json`,
  `enable --json`, `disable --json`, and `list --json` — one shared contract,
  documented under "The `--json` write interface" further down.

### `list --names` — enumerate installed skills

- One skill name per line, in manifest order — no header, no column padding,
  no footer.
- An empty manifest prints **nothing** (the human "No skills registered." hint
  is deliberately absent on this path).
- Exit codes: `0` listed, `1` manifest unreadable, `2` usage error. On a usage
  error stdout stays empty and the message goes to stderr, so a broken call can
  never be mistaken for "zero skills".
- `--names` rejects an inline value: `--names=false` is a usage error, not a
  silent `true`.
- `--names` and `--json` are mutually exclusive: they are two different machine
  shapes, and there is no sensible answer for "both".

This is the **authoritative** way to enumerate installed skills. Do not parse
`manifest.json` — see the won't-do register below for why.

### `doctor --json` — a versioned health report

- Emits a stable, versioned report on stdout as 2-space-indented JSON with a
  trailing newline. Top-level shape:

```json
{
  "version": 1,
  "checks": [
    { "id": "manifest", "status": "ok", "detail": "1 entry (version 1)", "issues": [] },
    { "id": "symlinks", "status": "error", "issues": [
        { "severity": "error", "code": "missing-target", "name": "demo",
          "fix": "dsh-skills-nexus update demo" }
    ] }
  ],
  "summary": { "errors": 1, "warnings": 0, "updates": 0 }
}
```

- **Check ids**, in order: `manifest`, `roots`, `symlinks`, `orphan-repo`,
  `orphan-link`, `git-sanity`, `updates` (present only with `--updates`), and
  `external-disabled` (always last).
- **`status`** is one of `ok`, `warn`, `error`, `update-available`.
- Each issue is `{ severity, code, name, fix?, detail?, locked? }` where `severity` is
  `error` / `warn` / `info`. The `code` values are stable identifiers:
  `corrupt-manifest`, `orphan-check-skipped`, `root-unreadable`,
  `missing-target`, `missing-links`, `orphan-repo`, `orphan-link`,
  `dangling-link`, `unreadable-link`, `corrupt-backup`, `missing-git`,
  `external-disabled`, plus `behind-remote` and `locked` (the latter two only
  under `--updates`). `missing-links` is a warn on an otherwise healthy entry
  whose link set is incomplete — some expected skill links are missing while
  at least one survives; its `fix` is `dsh-skills-nexus enable <name>`.
- Exit codes: `0` no error, `1` at least one error, `2` usage error.
- `--updates` adds a network check comparing branch pins to their remote.
  A `locked` issue carries optional `locked: true` only for an explicit package
  lock; an ordinary detached tag/commit pin omits it. `--quiet` prints nothing
  unless there is at least one error.
- `doctor` is **read-only** — it never writes the manifest, clones, or symlinks.

The full meaning of every check and code, with fix hints, lives in
[Verifying the `doctor` command](verify-doctor.md).

## The `--json` write interface (version 1)

Six lifecycle commands emit a versioned report describing what they just did:
`list --json`, `add --json`, `update --json`, `remove --json`,
`enable` / `disable --json`, and `link --json`. The project scope adds four
more shapes (`list --project`, `link --project`, `enable|disable --project`,
`remove --project`, documented after them). All of them share one contract, and
it is deliberately narrow:

### What is promised

- **`version: 1`** at the top level of every report. A breaking change bumps it
  to `2`; gate on the field.
- **Framing:** `JSON.stringify(report, null, 2)` plus one trailing newline.
- **Exit codes:** `0` success · `1` an error or a partial failure · `2` usage
  error. A per-item failure (one repo of three failed to clone) is exit `1`
  **with a complete report**, so you can read which item failed without
  re-querying. `add` additionally exits `2` when a confirmation was declined
  non-interactively (see "Never prompts" below).
- **stdout purity:** with `--json`, stdout carries the report document and
  nothing else. Every human line the command would have printed is suppressed,
  so `JSON.parse(stdout)` never needs a filter in front of it.
- **Diagnostics stay on stderr**, and are explicitly *not* part of the
  contract. A run may print warnings there; read them for a human, not a
  program.

### What is NOT promised

- **Object key order.** Field names and types are contract; their order is not.
- **Human output wording.** Without `--json`, text is unchanged from before —
  but the wording itself was never a contract.
- **`error` message text.** Only the presence of an `error` field is promised;
  the string may change in any release.
- **`links[].target` path format.** Absolute, platform-dependent.

### Never prompts

`--json` runs are non-interactive (`interactive: false`), and a prompt is
answered with its default. Anything that would have asked — the wrapped-repo
question, the large-collection guard, a glob that matched several skills — is
therefore **refused** rather than confirmed. Pass `--yes` where the human run
would have been asked; a refusal is visible in the report (`status: "skipped"`,
or `status: "not-found"` / exit `2` for a multi-match glob) rather than silent.

For `add`, a declined confirmation (report item `status: "skipped"` with
`code: "aborted"`) ends the run with exit `2` — the same usage-level refusal
dialect `remove` uses for its unconfirmable guard — and stderr carries a
"Re-run with --yes" hint. The report shape is unchanged; only the exit code
escalates, so a script can tell "installed" from "silently refused". An
interactive "no" keeps exit `0`: that is the outcome the user chose.

### The reports

`list --json`:

```json
{
  "version": 1,
  "entries": [
    {
      "name": "daily-trend-writer",
      "url": "github:owner/repo",
      "ref": "main",
      "subdir": null,
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "locked": true,
      "hasGitSource": true,
      "ownership": "managed",
      "enabled": true,
      "links": [{ "linkName": "daily-trend-writer", "target": "/abs/path" }],
      "update": null
    }
  ]
}
```

- `hasGitSource` is the server-side predicate (`gitUrl.length > 0`), **not**
  derived from `url` — every entry has a `url` and it is never empty. It decides
  whether the entry is automatically updatable.
- `ownership` is `managed` (nexus created `repos/<path>`) or `external` (a
  `--link-only` adoption of a directory nexus does not own; `remove` never
  deletes such a directory).
- `commit` is the recorded lockfile-lite value, `null` when none was recorded,
  not a fresh `git rev-parse`.
- `locked` is present and `true` only for an explicit package lock created by
  `import --locked`; ordinary entries omit it.
- `update` is `null` (never checked in this process) or
  `{ "hasUpdate": bool, "latestCommit": string|null, "checkedAt": ISO }`.

`add --json`:

```json
{
  "version": 1,
  "results": [
    { "spec": "github:o/r", "status": "added", "name": "r", "commit": "abc",
      "ref": "main", "links": ["r"] }
  ],
  "summary": { "added": 1, "skipped": 0, "failed": 0 }
}
```

- `status` ∈ `added` | `skipped` | `failed`. `skipped` and `failed` carry
  `code` (the install core's stop reason where it supplied one: `no-skill-md`,
  `no-installable-skills`, `subdir-not-found`, `dsh-plugin-repo`, `aborted`) or
  `error` (the preflight's own explanation: `already-registered`, `collision`,
  `locked`).
- `aborted` means a confirmation was declined; non-interactively it escalates
  the run to exit `2` (see "Never prompts"). `dsh-plugin-repo` is advice, not
  a declined confirmation, and keeps exit `0`.
- An `already-registered` refusal caused by a clone-path conflict names the
  entry that actually occupies the path (with `update` / `remove` guidance for
  it), not the requested name — the message text itself is not contract.
- `subdir` is present only when one was given.

`update --json`:

```json
{
  "version": 1,
  "results": [
    { "name": "r", "status": "updated", "ref": "main",
      "fromCommit": "abc", "toCommit": "def" }
  ],
  "summary": { "updated": 1, "failed": 0 }
}
```

- `status` ∈ `updated` | `up-to-date` | `pinned` | `failed`. `pinned` means the
  clone is on a tag/commit pin and was verified rather than moved.
- `toCommit` is `null` on failure. Bare `update --json` (no name) covers every
  enabled entry.

`remove --json`:

```json
{
  "version": 1,
  "results": [{ "name": "r", "status": "removed", "links": ["r"] }],
  "summary": { "removed": 1, "failed": 0 }
}
```

- `status` ∈ `removed` | `not-found` | `failed`. A glob token that matched
  nothing appears as its own `not-found` item, under the pattern as given.

`enable` / `disable --json` (both accept several names, like `remove`):

```json
{
  "version": 1,
  "results": [
    { "name": "r", "action": "enable", "status": "toggled",
      "enabled": true, "linksChanged": 1, "already": false }
  ],
  "summary": { "toggled": 1, "already": 0, "failed": 0 }
}
```

- `status` ∈ `toggled` | `already` | `not-found` | `failed`.
- `enabled` is the entry's **resulting** state: a `not-found` item reports the
  state it keeps, not the one it was asked for.
- `linksChanged` counts symlinks created (enable) or removed (disable).
- `enable <name> --skill <skill>` / `disable <name> --skill <skill>` toggle one
  skill of a multi-skill entry (exactly one entry name; mutually exclusive
  with `--group` and `--project`; a single-skill entry is refused). Disabling
  records an **exclusion intent** that every rebuild path respects — a later
  whole-entry `enable`, `update`, or `switch-version` will not revive the
  excluded skill; `enable --skill` clears it. An intent-only run (the entry
  itself is disabled) reports `toggled` with `linksChanged: 0`; `enabled`
  always reflects the entry-level link state. `list --json` does not expose
  the exclusion list.
- Enabling an already-enabled entry **reconciles** instead of short-circuiting:
  only missing links are created (existing ones are left untouched), a slot
  occupied by a real directory/file is skipped with a warning, and the report
  says `toggled` with `linksChanged` = the repaired count. `already` is
  reported only when nothing is missing.
- `enable --group <path>` / `disable --group <path>` batch-toggles every entry
  whose `groupPath` starts with the given prefix. The report shape is the same;
  each matched entry appears as its own item in `results[]`.

`link --json`:

```json
{
  "version": 1,
  "results": [
    { "name": "trae-cn.skills.brainstorming", "status": "linked",
      "groupPath": ["trae-cn", "skills", "brainstorming"],
      "externalDir": "/home/user/.trae-cn/skills/brainstorming" }
  ],
  "summary": { "linked": 1, "skipped": 0, "failed": 0 }
}
```

- `status` ∈ `linked` | `skipped` | `failed`. `skipped` carries `code`
  (`already-registered`, `no-skill-md`) or `error`.
- `groupPath` is the hierarchical path array assigned to the entry.
- `externalDir` is the absolute path to the user-owned directory.
- With `--dry-run`, no entries are created; the report shows what *would*
  happen.

### The project-scope reports

The project scope is a separate dataset (filesystem links, no manifest), so it
has its own four report shapes instead of reusing `list --json` /
`link --json` / `remove --json` / `enable --json`:

`list --project --json`:

```json
{
  "version": 1,
  "projectRoot": "/abs/project",
  "folderSkills": [
    {
      "name": "theme-port-skill",
      "description": "migrate Hexo themes",
      "skillFile": "/abs/project/SKILL.md",
      "resourceBase": "/abs/project",
      "valid": true,
      "linked": false,
      "linkName": null,
      "disabled": false
    }
  ],
  "entries": [
    {
      "name": "my-skill",
      "path": "/abs/project/.dsh/skills/my-skill",
      "kind": "link",
      "target": "/abs/skill",
      "dangling": false,
      "enabled": true,
      "skill": {
        "name": "my-skill",
        "description": "…",
        "skillFile": "/abs/skill/SKILL.md",
        "resourceBase": "/abs/skill",
        "valid": true
      }
    }
  ]
}
```

- `folderSkills` is the read-only scan of the project folder itself (root
  `SKILL.md`, one-level subdirectories, flat `.md`). `linked` means an active
  link points at that resource base; `disabled` means the only link is parked;
  `valid` is the DSH name+description check.
- `kind` ∈ `link` | `files`. A `files` entry is real content the user placed in
  `<projectRoot>/.dsh/skills`; nexus never removes it.
- `target` is `null` for `files` and for a link whose target cannot be
  recovered. `dangling` is `true` when the target is missing or is not a
  directory.
- `enabled` is `false` for a link parked under `.dsh/skills-disabled`.
  `skill` carries parsed frontmatter metadata (or `null` when the entry is not
  a valid skill); the **name** shown in the UI comes from there, not from the
  filesystem entry name.
- `projectRoot` is the resolved absolute project root.
- With `--sources <csv|all>`, the same report additionally carries
  `sources[]` (`id`, `label`, `aliases`, `relativeDir`, `dir`, `present`,
  `state` ∈ `ready` | `missing` | `not-a-directory` | `unsafe` | `duplicate`,
  plus `error`/`duplicateOf` when relevant) and `sourceSkills[]` (`source`,
  `aliases`, `name`, `target`, `skillFile`, `description`, `valid`, `linkable`,
  `state` ∈ `available` | `linked` | `disabled` | `collision` | `invalid` |
  `unsafe` | `unsupported-flat`, `linked`, `disabled`, `linkName`,
  `conflictWith`). Without `--sources` both keys are absent, so the old shape
  stays byte-compatible for existing consumers.
- The project routes serve the same shapes:
  `GET /project/list?root=&sources=<csv|all>` (no `sources` keeps the old
  report) and `POST /project/link { root, source }` (preview, or a
  `project-link` job with `confirm: true`). The source-mode preview adds
  `sourceId`/`sourceAliases`; `dir` + `source` together answer
  `400 ambiguous-target`, and a confirmed source with no linkable result
  answers `400 no-linkable-skills`.

`link --project --json`:

```json
{
  "version": 1,
  "projectRoot": "/abs/project",
  "source": "/abs/source",
  "results": [
    { "name": "my-skill", "target": "/abs/source", "status": "link" }
  ],
  "summary": { "linked": 1, "replaced": 0, "unchanged": 0, "failed": 0 }
}
```

- `status` ∈ `link` | `replace` | `unchanged` | `collision` | `invalid`.
  `collision` means a real directory or file owns the name (it is left in
  place); `invalid` means no DSH-valid name could be derived or the target is
  unusable (e.g. a UNC path on Windows). Both carry `error`.
- In `--from <source>` mode, `source` is the platform source directory and the
  report adds `sourceId` (canonical ID, e.g. `qoder` for `qoder-cn`) and
  `sourceAliases`. A link owned by another source is `collision`, not
  `replace`, so linking one source never repoints another source's links.
- With `--dry-run` the same report describes the plan and nothing is written.
- `summary.failed` counts `collision` / `invalid` / attempted-and-failed
  items; the exit code is `1` when it is non-zero.

`enable --project --json` / `disable --project --json`:

```json
{
  "version": 1,
  "projectRoot": "/abs/project",
  "results": [{ "name": "my-skill", "status": "disabled", "enabled": false }],
  "summary": { "enabled": 0, "disabled": 1, "failed": 0 }
}
```

- `status` ∈ `enabled` | `disabled` | `already-enabled` |
  `already-disabled` | `not-found` | `not-a-link` | `collision` |
  `failed`; `enabled` echoes the requested direction.
- Disabling moves the link to `<projectRoot>/.dsh/skills-disabled/<name>`;
  enabling moves it back. The target directory is never touched, so the report
  carries no target or backup path.
- `already-*` is success (exit 0); every other non-moved status is a per-item
  failure (exit 1). `not-a-link` / `collision` mean real user content occupied
  one of the two locations.

`remove --project --json`:

```json
{
  "version": 1,
  "results": [{ "name": "my-skill", "status": "removed" }],
  "summary": { "removed": 1, "failed": 0 }
}
```

- `status` ∈ `removed` | `not-found` | `not-a-link`. `not-a-link` is the
  refusal to delete user content and carries `error`; the exit code is `1` for
  anything that was not removed.
- `list --all` has no JSON form: it joins project links and manifest entries
  for humans and is not part of the version-1 contract. Machine consumers read
  `list --json` and `list --project --json` separately.

### Errors

- **Usage error** (argv the command rejects): exit `2`. If `--json` was asked
  for, stderr carries `{ "version": 1, "error": { "message": "…" } }`; stdout
  stays empty.
- **Unexpected fatal**: the same shape on stderr, exit `1`.
- **Per-item failure**: inside the report's `results[]`, exit `1`.

## What does NOT exist (read this before you build)

Being explicit so you never depend on a surface nexus has not promised:

- **No project form of the write commands.** `add`, `import`, `update` and
  `export` do not accept `--project`; project scope is `list` / `link` /
  `remove` / `doctor` / `enable` / `disable`, and its destructive operations
  take exact link names (no globs or groups). Project toggles move links only;
  no `SKILL.md` is edited.
- **No `--json` on `export` / `import` / `adopt` / `switch-version`.** They are
  deliberately out of the version-1 write contract: `export` and `import` carry
  a package format, and `adopt` / `switch-version` are long-running jobs whose
  structured status belongs to the HTTP job channel. Drive them by exit code,
  then re-query with `list --json`.
- **No streaming or incremental JSON.** Each report is written once, whole, at
  the end of the run. A job-style progress stream is not part of this contract.
- **`add` silently ignores unknown flags.** This is a deliberate tolerance for
  its many options — a mistyped flag will not error, it will just run with
  defaults. Validate your argv before shelling out. (`--json=false` *is*
  rejected, because silently reading it as `true` would hand you a report you
  did not ask for.) **`--dry-run` is the one explicit exception:** `add`
  rejects it with exit `2` — the flag's entire meaning is "no side effects",
  and silently ignoring it would install immediately. (`link` and `import` do
  support `--dry-run`; `add` has no preview mode.)
- **No Cordis service / provider / hook.** The plugin `apply()` is an
  intentional no-op — you **cannot** consume nexus through `ctx` at runtime.
  Skill discovery is entirely symlink + the official filesystem provider.
- **Package internals are not a public API.** The CLI is the only supported
  interface. Do not `import` package submodules (`./resolve` and everything
  else) and do not read `manifest.json` — the internal schema and module
  layout change without notice. This decoupling is the whole reason
  `list --names` and `list --json` exist (the same reason git completion calls
  `for-each-ref` rather than reading `.git/refs/`).

## How to integrate

- **Shell out to the CLI.** Read `list --names` line by line and any `--json`
  output as JSON. The shipped shell-completion scripts are the reference
  consumer — they fetch installed names via `list --names` and never touch
  `manifest.json`.
- **Prefer `--json` over scraping text.** `nexus add gitlab:group/repo --json`
  tells you the resolved commit, the entry name and the links created in one
  parse; the same information from the human output would be a regex against
  prose that is explicitly not a contract.
- **Respect the ecosystem boundary.** Nexus controls skill *visibility* by
  symlink presence in `~/.dsh/skills/`. Other skill managers use a Policy-state
  model instead. If one skill is managed by both, the two models can disagree
  (one shows it "off" while the other still serves it). If you build a UI or
  manager on nexus, own one side of that boundary and say so in your docs.
- **Automation is safe.** Nexus never executes anything from a cloned repo and
  never runs the repo's build/install scripts, so invoking it from a daemon or
  CI job runs no untrusted code.

## Stability & maintenance

- **Stable — safe to depend on:** the `list --names` output shape and exit
  codes; the `doctor --json` `version` field, top-level shape, check ids,
  `status` enum, issue `code` values, and exit codes; and for every `--json`
  command, the `version` field, the report shape and field names, the `status`
  enums, and the exit-code meanings above.
- **Not stable:** the human table output of `list`; the human report text of
  `doctor`; the `error` / `detail` message strings inside any report; the order
  of keys inside a report object; anything reached by importing package
  internals or reading `manifest.json`.
- When a `version` bumps, that JSON contract has changed in a breaking way —
  pin to the version you tested against and gate on it.
