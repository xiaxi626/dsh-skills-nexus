# Architecture

> [中文](ARCHITECTURE.zh-CN.md) | **English**

How dsh-skills-nexus works internally: the data flow, directory layout,
SKILL.md discovery rules, and key design decisions.

## Overview

```mermaid
flowchart TD
    subgraph SRC["GitHub"]
        G[("SKILL.md<br/>repos")]
    end

    subgraph NEXUS["dsh-skills-nexus  (~/.dsh/skills-nexus/)"]
        A["CLI<br/><i>add · import · update · remove</i>"]
        M["manifest.json<br/><i>state backend</i>"]
        R["repos/<br/><i>git clones (sparse for subdir)</i>"]
    end

    subgraph DSH["Official DSH root  (~/.dsh/skills/)"]
        L["symlinks<br/><i>auto-discovered</i>"]
        P["filesystem provider"]
        C["ctx.skills<br/><i>skill catalog</i>"]
    end

    G -->|"1  git clone"| A
    A -->|"2  reads / writes"| M
    A -->|"3  stores clones"| R
    A -->|"4  creates symlinks"| L
    L -.->|"symlink targets repos/"| R
    L -->|"5  scanned by"| P
    P -->|"6  registers"| C

    style A fill:#e8f4fd,stroke:#3b82c6,stroke-width:2px,color:#000
    style P fill:#f0fdf4,stroke:#22c55e,stroke-width:2px,color:#000
    style M fill:#fffbeb,stroke:#f59e0b,stroke-width:2px,color:#000
    style R fill:#f5f3ff,stroke:#8b5cf6,stroke-width:2px,color:#000
    style L fill:#dcfce7,stroke:#22c55e,stroke-width:2px,color:#000
    style C fill:#fce7f3,stroke:#ec4899,stroke-width:2px,color:#000
    style G fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#000
```

- **CLI writes**: `add` / `import` / `update` / `remove` commands operate git, update `manifest.json`, and create/remove symlinks in `~/.dsh/skills/`
- **External references**: `link trae-cn` / `link trae` / `link qoder` / `link qoder-cn` / `link codebuddy` / `link workbuddy` creates external entries that symlink to directories the user already owns — nexus never clones or deletes those directories
- **Official provider reads**: the built-in filesystem provider scans `~/.dsh/skills/` and discovers skills through symlinks
- **Decoupled**: CLI only manages clones and symlinks; discovery and serving are entirely handled by the official provider

## How it works

```
dsh-skills-nexus add github:owner/repo
   └─ git clone --depth 1 →  ~/.dsh/skills-nexus/repos/<name>/
                              (with --subdir: partial clone + cone sparse-checkout,
                               so unrelated directories are not materialized)
   └─ normalize frontmatter  (fix invalid names to kebab-case, add missing description)
   └─ create symlink     →  ~/.dsh/skills/<skill-name>/  →  points to repos/<name>/
   └─ append entry       →  ~/.dsh/skills-nexus/manifest.json

dsh-skills-nexus import package.zip --locked
   └─ validate labelled source metadata + full commit SHA
   └─ shallow clone/fetch the recorded commit, then checkout detached
   └─ append entry with locked: true; use payload only when the remote
      explicitly reports that commit unavailable

dsh-skills-nexus link <source>  # any registered source
   └─ resolve roots from SOURCE_CONFIGS (override > env > defaults)
   └─ scan <root>/skills/ one level deep for skill directories
   └─ for each discovered skill:
      └─ create manifest entry with ownership: 'external'
      └─ create symlink → ~/.dsh/skills/<name>/ → points to external dir
   └─ entry carries groupPath for hierarchical grouping

dsh-skills-nexus link --project /path/to/skill-dir
   └─ resolve <projectRoot> (nearest .git ancestor of cwd, or --project-root)
   └─ scan the directory: root SKILL.md / one-level subdirs / flat .md
   └─ create symlink → <projectRoot>/.dsh/skills/<dir-name>/ → points to skill dir
   └─ no manifest entry, no clone, no copy

dsh-skills-nexus link --project --from qoder
   └─ map the source ID/alias to its settled project directory (W1/W2/W3)
   └─ read-only scan of the source container (root SKILL.md ignored)
   └─ create one symlink per bundle under <projectRoot>/.dsh/skills
   └─ an existing link is only repointed when it already resolves inside that source

DSH filesystem provider (official, built-in)
   └─ scans ~/.dsh/skills/ → discovers all symlinked skills automatically
   └─ reads each SKILL.md's frontmatter + body
```

Key design points:

- **Symlinks instead of a custom provider**: the official filesystem provider
  handles discovery, file watching, and error tolerance — no custom provider
  code to maintain.
- **Per-skill `resourceBase`**: each symlink points at that skill's own clone
  directory, so relative paths (`references/`, `scripts/`, `assets/`) resolve
  correctly.
- **Multi-skill repos work**: collection repos create one symlink per
  discovered skill — all visible at the top level of `~/.dsh/skills/`, matching
  the official provider's single-level scan.
- **Install-time normalization**: invalid frontmatter names are fixed and
  missing descriptions are filled in, so the official provider never silently
  skips a skill.
- **Lightweight enable/disable**: just create/remove symlinks — clone data
  always stays in `repos/`.
- **External entries (`link` channel)**: entries with `ownership: 'external'`
  point at directories the user owns. `entrySkillDir(entry)` returns the
  external directory for these entries (vs the clone directory for managed
  entries). `remove` deletes only the link and manifest entry, never the
  target directory. External entries carry a `groupPath` for hierarchical
  grouping; `enable`/`disable --group <path>` batch-toggles entries by prefix.
- **Project scope is filesystem-only**: `link --project` / `list --project` /
  `remove --project` / `doctor --project` act on `<projectRoot>/.dsh/skills`,
  the root the provider scans at rank 100 — ahead of the user-level root. There
  is no manifest entry, no clone and no copy: the directory is the record.
  `remove --project` only deletes a proven link (`isLinkAt`), so a real
  directory or file the user vendored is reported as `not-a-link` and left
  untouched. Link names come from the skill's directory name because that is
  what the provider keys a skill on; the frontmatter name is only a fallback
  for a directory with no usable ASCII characters. Writes serialize per
  project + name through the shared file lock, and the manifest lock is never
  taken because the manifest is never touched.
- **Platform project sources are read-only discovery**: `list --project
  --sources` and `link --project --from` map a source ID/alias to a settled
  project-relative directory (W1: `.qoder/skills`, `.trae/skills`,
  `.agents/skills`; W2: `codebuddy`, `claude-code`, `copilot`, `cursor`,
  `opencode`, `gemini`, `zcode`, `augment`; W3: `kimi-code`, `pi`, `windsurf`),
  realpath-check the source root and every skill file against the project, and
  never write inside the source.
  The source root is a container, so its own `SKILL.md` is ignored; flat `.md`
  skills are reported but cannot be linked as directories. Source-mode link
  planning is stricter than directory mode: only a link whose canonical target
  is already inside the same source may be replaced, so sources never repoint
  each other. The
  same planner backs `GET /project/list?sources=` and `POST /project/link
  { source }`; the project panel renders one group per source from that report
  and exposes a **link** action only on an `available` row, so CLI, HTTP and
  panel cannot drift.
- **Explicit package locks are manifest facts**: `import --locked` records
  `locked: true` after checking out the package's exact commit. Health checks
  do not infer this flag from detached HEAD, so ordinary tag/commit pins remain
  distinguishable. A successful `switch-version` clears the explicit lock.

## SKILL.md discovery (per cloned repo)

1. `<repoRoot>/SKILL.md` — authoritative; repo treated as a single skill.
2. `<repoRoot>/<name>/SKILL.md` — repo bundles one skill per subdirectory (single-level only, matching the official filesystem provider; nested `**/SKILL.md` is excluded).
3. `<repoRoot>/<name>.md` — flat markdown (no bundled resources).

`README.md` / `CHANGELOG.md` / `LICENSE.md` are skipped in the flat scan.

### Frontmatter fields honored

Required: `name`, `description`. Optional, respected by the provider:
`disable-model-invocation` (bool), `user-invocable` (bool). Any other fields
(`whenToUse`, `metadata`, …) are parsed and preserved.

> **Note**: nexus normalizes invalid frontmatter names at install time (converted
> to kebab-case) and fills in missing descriptions, so the official provider
> never silently skips a skill due to bad frontmatter.

## Filesystem layout

```
~/.dsh/
├── skills/                          # official DSH skills root (provider scans here)
│   ├── skill-a/        → symlink →  ~/.dsh/skills-nexus/repos/repo-a/
│   ├── skill-b/        → symlink →  ~/.dsh/skills-nexus/repos/repo-b/skills/foo/
│   └── trae-cn.skills.brainstorming/ → symlink →  ~/.trae-cn/skills/brainstorming/  (external entry)
│
└── skills-nexus/
    ├── manifest.json                 # state backend: CLI writes
    └── repos/                        # git clones live here (sparse for subdir installs)
        ├── repo-a/                  # full git clone (nexus-managed)
        │   ├── SKILL.md
        │   └── references/…
        └── repo-b/                  # sparse clone: only skills/foo checked out
            └── skills/
                └── foo/
                    └── SKILL.md
```

A project carries its own root, scanned by the provider before `~/.dsh/skills`:

```
<projectRoot>/
└── .dsh/
    ├── skills/                     # provider rank 100 (shadows the user root)
    │   ├── my-skill/      → link → /path/to/my-skill/
    │   └── vendored-skill/         # real files, committed by the user
    └── skills-disabled/            # disabled entries (links and real dirs); the provider does not scan this
        └── old-skill/     → link → /path/to/old-skill/
```

**Why two directory layers?**

- `repos/` is nexus's private storage — all git clones live here, keeping their original structure intact. The CLI uses git to clone / pull / checkout these directories. Clones are nexus-managed: `add` / `update` may normalize frontmatter in place (fix invalid names, add missing `description`), and `update` discards local changes before pulling (with a warning) — do not edit clones by hand.
- `~/.dsh/skills/` is the official DSH skills root — the official filesystem provider only scans this level. Nexus creates one symlink per skill here, pointing to the actual directory in `repos/`. This way the official provider discovers all skills automatically, with no custom provider needed.
- **External entries** (created by `link <source>`, one of the nineteen registered sources) symlink to directories outside nexus's control — typically `~/.trae-cn/skills/`, `~/.trae/skills/`, `~/.codebuddy/skills/`, `~/.workbuddy/skills/`, `~/.agents/skills/`, `~/.config/opencode/skills/`, `~/.codeium/windsurf/skills/`, `~/.kimi-code/skills/`, or a Qoder skill under `~/.qoder/` or `~/.qoder-cn/` (user-level `skills/`, or a marketplace plugin's declared skill directory). Nexus never clones, updates, or deletes those directories. `remove` only deletes the link and the manifest entry.
- **Project roots are separate**: `<projectRoot>/.dsh/skills/` is scanned by the
  provider at a higher rank than `~/.dsh/skills/`. Project scope writes links
  there and nothing else — no manifest entry, no clone, no copy — so deleting or
  moving the project leaves no nexus state behind. The registered-workspace
  channel can additionally toggle **real entries already in the folder**; it
  never creates or edits them. The project page is also a read-only viewer: it
  parses the folder's own `SKILL.md` files (and the links' targets) for display,
  and `disable` moves a link or a real entry to the sibling
  `.dsh/skills-disabled/` (outside the scanned root); `enable` moves it back.
  The entry keeps its target/content, so no state file is needed and no
  `SKILL.md` is ever edited.

### Registered workspace mode

The Project tab can also reach a project the user did not type in: the web host
exposes a workspace registry through `ctx.get('workspaceRegistry')` (shipped by
`@deepseek-ai/dsh-web-app`; absent on headless hosts). `src/workspaces.ts` is a
zero-dependency adapter over it — `workspaceRegistryOf(ctx)` reads the service
reflectively, so the plugin carries no import of the host package and simply
reports `available: false` when the registry is missing.

Authorisation is explicit, never inferred from a path string:

- `resolveWorkspaceTarget()` accepts only a path **registered** in that registry,
  and only while the row still exists on disk (`unregistered` / `unavailable`
  otherwise);
- the root and its `.dsh`, `.dsh/skills` and `.dsh/skills-disabled` levels must
  not be symlinks or junctions (`unsafe-root`), so a link cannot redirect the
  move outside the project;
- a relative or absolute path that no row names is refused — the registry is the
  only issuer of permission.

`GET /workspace/project` feeds the registered-workspace panel from the same
`projectReport(projectRoot, { sources })` the manual project folder uses: the
registered path is only the authorisation key, while the report scans the
resolved `projectRoot` (nearest `.git` ancestor) for `.dsh` entries and the 14
settled platform project sources. The legacy `/workspace/skills` route stays for
older clients.

The workspace project routes (`/workspace/project/link`, `/toggle`, `/remove`)
write only under `<projectRoot>/.dsh/skills{,-disabled}`: linking a platform
source creates a junction/symlink, toggling moves a link or a real entry between
the two roots via `projectEntryKind`, and removal deletes only a proven link.
Platform source directories stay read-only, exactly like the manual project
folder routes.

The legacy `/workspace/toggle` route writes a single `rename` between the two
roots, and real directories only.
Links stay in the link channel: `setProjectFilesEnabled()` answers `not-files`
instead of moving a junction, while `setProjectLinkEnabled()` still answers
`not-a-link` for a real directory. Location is the only state, so neither mode
reads or writes a manifest. The manual project-folder field and the link
workflow are unchanged; the registered-workspace block is additive and sits
above them in the Project tab.

### `.dsh/skills-disabled` is the project's persisted disable state

Disabling an entry renames it into the sibling `.dsh/skills-disabled/`, outside
the provider's scanned root. That directory is **state that travels with the
project**, not a temporary trash can:

- Unregistering a workspace in DSH does not delete it. On the next registry
  refresh the row disappears and the registry stops authorising writes, but the
  project folder keeps the user's disabled choices; re-registering the same
  path restores them, and enabling the entry moves it back.
- nexus never deletes disabled entries. There is no cleanup-on-unregister, no
  keep/delete setting and no state file. Removing the folder is the user's
  decision; `.dsh/skills-disabled/` can be added to `.gitignore` if it should not
  be committed.
- This is also why the workspace channel does not register a custom skill
  provider. A provider overlay would have to outrank the official filesystem
  provider and every other skill plugin, depends on internal rank/layering
  rules, and would change what DSH sees merely because nexus is installed. The
  rename changes only the filesystem, so the official and third-party providers
  all read the same truth.
- If the host later exposes a native disable/override API, nexus can adapt to it
  behind the same UI; until then, location is the state.

The local source registry in `src/external.ts` configures `envVar`,
`defaultDirName` or ordered `rootCandidates`, and one `discover` function per
source — `(root) => DiscoveredSkill[]`. `trae-cn` uses `TRAE_CN_DIR` /
`.trae-cn` and `trae` uses `TRAE_DIR` / `.trae`; both go through
`plainDiscovery(['skills'])`. `qoder` uses `QODER_DIR` / `.qoder` and
`qoder-cn` uses `QODER_CN_DIR` / `.qoder-cn`; both share one discover function
in `src/qoder.ts`, because the two clients use the same layout: user-level
`<root>/skills/` plus the marketplace plugins listed in
`<root>/plugins/installed_plugins_v2.json`, read through each plugin's
`plugin.json`. The `qoder-bundler` publisher is excluded in both roots — those
plugins ship with the client and need the Qoder host runtime.
`codebuddy` uses `CODEBUDDY_DIR` / `.codebuddy` and `workbuddy` uses
`WORKBUDDY_DIR` / `.workbuddy`; both also go through
`plainDiscovery(['skills'])`, since those clients keep user-installed skills
directly under `<root>/skills/` — their other subdirectories are outside this
contract.
Nineteen sources are registered. Beyond `qoder`/`qoder-cn`, all of them go through
`plainDiscovery(['skills'])`. Six reuse a client's own configuration-root variable
(`COPILOT_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `CODEX_HOME`,
`OPENCODE_CONFIG_DIR`, `OPENCLAW_STATE_DIR`); the rest use a nexus-side `*_DIR` named
after the default directory (`.kimi-code` → `KIMI_CODE_DIR`). `KIMI_CODE_HOME` and
`GEMINI_CLI_HOME` are excluded because they relocate the client's data root / home
rather than a scan root. `rootCandidates` stays supported but currently has no
consumer; Antigravity, whose app/CLI/IDE builds each use a different global
directory, is the intended future user.
`--source-dir` overrides the selected source root; `--trae-cn-dir`
remains an alias with lower precedence. `resolveSourceRoots` checks every
default candidate in order, or only the explicit/environment override.
`discoverSkills` deduplicates absolute directories; `planLinkLocal` keeps the
first entry for each management name across roots and derives the flat name
from the discovered `segment` (the fixed subdirectory, or the plugin name):
`['trae-cn', 'skills', 'brainstorming']` vs.
`['qoder', 'superpowers', 'brainstorming']`. Each declared directory is scanned
one level deep (nested layouts are not supported), and builtin skills are never
included. Unlink a default group with `remove --group <source>`, e.g.
`remove --group trae`, `remove --group shared` or `remove --group kimi-code`;
external directories remain
untouched.

`enable` / `disable` simply create/remove symlinks — lightweight and atomic, clone data always stays in `repos/`. `remove` deletes both the symlink and the clone directory.

Override the root with `DSH_HOME` (defaults to `~/.dsh`) or
`DSH_SKILLS_NEXUS_HOME` (defaults to `<DSH_HOME>/skills-nexus`).
