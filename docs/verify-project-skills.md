# Verifying project-scope skills

[简体中文](verify-project-skills.zh-CN.md)

> **Shell warning:** the `bash` blocks below are for Windows Git Bash or Linux/macOS Bash, not PowerShell/cmd. Open a terminal at this checkout's root and run each block as a whole. The script never changes directories except inside a subshell, and it uses an isolated `DSH_HOME`.

Project scope manages the skills a project carries with it: links under `<projectRoot>/.dsh/skills`, the directory the DSH filesystem provider scans **before** the user-level root. A link there shadows a global skill of the same name, and nexus does not need a manifest, a clone or a copy to make it visible — the provider follows the link.

This guide verifies:

- `list --project`, `link --project <dir>`, `remove --project <name>...` and `doctor --project`;
- `list --project --sources <csv|all>` and `link --project --from <source>` for the settled platform project sources (W1: Qoder, Trae, `.agents`; W2: CodeBuddy, Claude Code, Copilot, Cursor, opencode, Gemini, ZCode, Augment);
- `enable --project` / `disable --project` for links, and the `--files` variant that moves a real directory between `.dsh/skills` and `.dsh/skills-disabled`;
- the registered-workspace block: `GET /workspaces/list`, `GET /workspace/project`, `POST /workspace/project/link`, `POST /workspace/project/toggle`, `POST /workspace/project/remove`, plus the legacy `GET /workspace/skills` and `POST /workspace/toggle`;
- `list --all`, the human-only joined view with `overrides` / `shadowed` markers;
- the four routes of the manual project folder and the panel section;
- the invariants: **no manifest write, no copy or clone, and never a user-file deletion**.

## What project scope is and is not

| | Global (default) | Project scope (`--project`) |
|---|---|---|
| Entry location | `~/.dsh/skills/<name>` | `<projectRoot>/.dsh/skills/<name>` |
| Target | a nexus clone, or an external directory | any directory the user names |
| State | `manifest.json` records source/version/ownership | **none** — the filesystem is the truth |
| Commands | the full lifecycle | `list` / `link` / `remove` / `doctor` / `enable` / `disable` |
| Writes | manifest, clones, links | links, or a `rename` of a real directory in `--files` mode |

Not available with `--project`: `add`, `import`, `update`, `export`. `remove --project` takes exact link names only (no globs, no `--group`), and so do `enable` / `disable`; `--files` additionally refuses `--group`, because both target exact names.

## Prerequisites and the two builds

- Node.js >= 20 and git on `PATH`; on Windows use Git Bash.
- Project dependencies installed at the checkout root.
- `npm run build` compiles the CLI/server half. `npm run build:client` separately produces `lib/client.js` and `lib/client-types/`; the panel section only changes when you run it.

```bash
(
  set -e
  node -e "require('node:assert/strict').equal(require('./package.json').name, 'dsh-skills-nexus')"
  npm run build
  npm run build:client
  npm run typecheck
  npm run lint
  npm run test:build
)
```

Every command should exit 0. To check committed artifact freshness, run `git diff --exit-code -- lib/`. Do not hand-edit generated files.

## Automated regression tests

```bash
(
  set -e
  node -e "require('node:assert/strict').equal(require('./package.json').name, 'dsh-skills-nexus')"
  node --import tsx --import ./test/register-css.mjs --test \
    test/project.test.ts test/project-files.test.ts \
    test/project-sources.test.ts \
    test/cli-project.test.ts \
    test/workspaces.test.ts test/workspace-routes.test.ts \
    test/args.test.ts test/api.test.ts test/client-api.test.ts \
    test/panel-render.test.tsx test/panel-workspaces.test.tsx \
    test/completions.test.ts
)
```

| Test file | Coverage |
|---|---|
| `project.test.ts` | `detectProjectRoot` (directory and file `.git`, fallback to cwd); listing (empty root, link, user files, dangling link with recovered target); name derivation for the three layouts and the non-ASCII fallback; `replace` / `unchanged` / `collision` / duplicate-name plans; apply and re-plan; removal refusing real directories; path-traversal rejection; the Windows UNC refusal |
| `project-files.test.ts` | `setProjectFilesEnabled` / `listProjectFiles`: disable → enable round trip, `already-*` verdicts, `not-found`, path-traversal rejection, the same name tracked independently in both roots, `collision` when the other root is occupied |
| `project-sources.test.ts` | W1/W2/W3 mapping/aliases/dedup and the per-source W2/W3 fixture; source states `ready` / `missing` / `not-a-directory` / `unsafe` / `duplicate`; container semantics (`includeRoot:false`); flat `.md`, invalid and escaping skills; `linked` / `disabled` / `collision`; cross-source same-name; case-folded entries on case-insensitive filesystems; source-mode link plans refusing foreign links; a source tree that stays byte-for-byte unchanged |
| `cli-project.test.ts` | The process-level chain: cwd root detection, `link --project` → `list --project` → `remove --project`, JSON purity, exit codes, no manifest created, user files refused, dangling `doctor` warning, `list --all`, bad explicit root, registry flags rejected, UNC refused, `--files` moving a real directory while refusing a link; `link --project --from` / `list --project --sources` including alias normalization, foreign-link refusal, unknown/missing source exit codes, and the unchanged report when `--sources` is absent |
| `workspaces.test.ts` | `workspaceRegistryOf` on a missing/odd `ctx`; `listWorkspaces` row normalisation; `resolveWorkspaceTarget` refusing absolute paths, unregistered paths, missing rows and symlinked `.dsh` levels |
| `workspace-routes.test.ts` | The workspace routes through a fake request/response: unavailability answers, the `workspace` query, toggle bodies, error status mapping, `/workspace/project` report shape, 14-source discovery, alias normalization and registered-subdirectory `projectRoot` resolution, plus `/workspace/project/link` preview/job/validation/escape guards, kind-dispatched link/files toggle, and confirm-gated link-only removal |
| `args.test.ts` | `--project` / `--project-root` / `--all` / `--files` / `--sources` / `--from` parsing, the "root requires project" rule, `--files` requiring `--project`, `--from` requiring `--project`, mutual exclusions, project-mode flag/glob refusals |
| `api.test.ts` | The four manual-folder routes: root validation, loopback and origin guards, preview vs `202` job, `confirm-required`, toggle, `404 not-found`, `409 not-a-link`/`collision`, `400 invalid-name`, UNC refusal; `?sources=` discovery (old shape without it, `all` CSV, alias normalization, `invalid-source`), source-mode preview/job (`sourceId`/`sourceAliases`), `ambiguous-target`, `no-source`, `unsafe-source`, `no-linkable-skills` |
| `client-api.test.ts` | `projectList` URL encoding (unchanged without a source selection) and `sources=` query, `projectLink` preview/job bodies, `projectSourceLink` body, `projectRemove` confirm flag; workspace project report query/selection, link/toggle/remove request bodies and unchanged legacy workspace requests |
| `panel-render.test.tsx` | The project section renders its root input and gated form; a `link` row has `remove`, a `user files` row never does; a dangling row shows the `dangling` badge; `ProjectSourceSkillRow` tags `available`/`linked`/`disabled`/`collision`/`invalid`/`unsafe`/`flat .md` and offers `link` only on an available row |
| `panel-workspaces.test.tsx` | The registered-workspace block comes first with an `<hr/>` divider, the manual block and its hint are unchanged, `WorkspaceSkillRow` offers only a switch (`active dir` / `disabled dir`), and `WorkspaceProjectView` / `WorkspaceSourceGroup` / `ProjectEntryRow` render grouped sources, link only on available rows, Switch on links and real entries, remove only on links, and source/skill reasons |
| `completions.test.ts` | `--project` / `--project-root` / `--all` / `--files` / `--sources` / `--from` offered by all four templates; the `--project-root` value is skipped when counting positionals |

## Isolated CLI walkthrough

The script builds a temporary project (with a `.git` marker), two source skill directories and an isolated `DSH_HOME`, then drives every project command. It prints one `PASS` line per checkpoint and `cleaned` at the end.

```bash
(
  set -e
  PROJECT="$(pwd)"
  BASE="${TMPDIR:-/tmp}/nexus-project-verify-$$"
  if command -v cygpath >/dev/null 2>&1; then BASE="$(cygpath -m "$BASE")"; fi
  export DSH_HOME="$BASE/home"
  PROJ="$BASE/proj"
  SRC="$BASE/src/my-skill"
  SRC2="$BASE/src/second-skill"
  nexus() { node "$PROJECT/lib/cli/index.js" "$@"; }
  expect_fail() { if "$@" >/dev/null 2>&1; then echo "FAIL: expected a non-zero exit: $*"; exit 1; fi; }

  rm -rf "$BASE"
  mkdir -p "$PROJ/.git" "$SRC" "$SRC2"
  printf -- '---\nname: my-skill\ndescription: demo\n---\n# my-skill\n' > "$SRC/SKILL.md"
  printf -- '---\nname: second-skill\ndescription: demo\n---\n# second-skill\n' > "$SRC2/SKILL.md"

  # S1) an empty project lists cleanly
  nexus list --project --project-root "$PROJ" | grep -q 'No project skills in'
  echo 'PASS S1 empty project lists cleanly'

  # S2) link a directory into <project>/.dsh/skills
  nexus link --project "$SRC" --project-root "$PROJ" --json > "$BASE/link.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(r.version!==1||r.results[0].status!=="link"||r.summary.linked!==1){console.error(r);process.exit(1)}' "$BASE/link.json"
  test -d "$PROJ/.dsh/skills/my-skill"
  echo 'PASS S2 link --project creates the project link'

  # S3) list --project reports kind/target, in both shapes
  nexus list --project --project-root "$PROJ" --json > "$BASE/list.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(r.entries.length!==1||r.entries[0].kind!=="link"||r.entries[0].dangling!==false){console.error(r);process.exit(1)}' "$BASE/list.json"
  nexus list --project --project-root "$PROJ" | grep -q '^link  my-skill'
  echo 'PASS S3 list --project reports KIND / NAME / TARGET'

  # S4) user files are reported but never deleted
  mkdir -p "$PROJ/.dsh/skills/vendored"
  printf -- '---\nname: vendored\n---\n' > "$PROJ/.dsh/skills/vendored/SKILL.md"
  expect_fail nexus remove --project vendored --project-root "$PROJ"
  test -f "$PROJ/.dsh/skills/vendored/SKILL.md"
  echo 'PASS S4 remove --project refuses user files'

  # S5) a deleted target makes the link dangling, and doctor warns
  nexus link --project "$SRC2" --project-root "$PROJ" --json > /dev/null
  rm -rf "$SRC2"
  nexus doctor --project --project-root "$PROJ" --json > "$BASE/doctor.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const c=r.checks[0]; if(c.id!=="project-links"||c.status!=="warn"||r.summary.warnings!==1){console.error(r);process.exit(1)}' "$BASE/doctor.json"
  echo 'PASS S5 doctor --project warns about a dangling link'

  # S6) removing the dangling link cleans it up
  nexus remove --project second-skill --project-root "$PROJ" --json > "$BASE/remove.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(r.results[0].status!=="removed"){console.error(r);process.exit(1)}' "$BASE/remove.json"
  test ! -e "$PROJ/.dsh/skills/second-skill"
  echo 'PASS S6 remove --project deletes only the link'

  # S7) list --all joins both scopes from the project cwd
  ( cd "$PROJ" && node "$PROJECT/lib/cli/index.js" list --all ) | grep -q 'project root:'
  echo 'PASS S7 list --all joins project and global scopes'

  # S8) invariants and project-only flags
  test ! -f "$DSH_HOME/skills-nexus/manifest.json"
  test -f "$SRC/SKILL.md"
  expect_fail nexus link --project "$SRC" --project-root "$PROJ" --force
  expect_fail nexus list --project-root "$PROJ"
  echo 'PASS S8 no manifest, target intact, project-only flags rejected'

  rm -rf "$BASE"
  echo 'cleaned'
)
```

Expected tail:

```text
PASS S1 empty project lists cleanly
PASS S2 link --project creates the project link
PASS S3 list --project reports KIND / NAME / TARGET
PASS S4 remove --project refuses user files
PASS S5 doctor --project warns about a dangling link
PASS S6 remove --project deletes only the link
PASS S7 list --all joins project and global scopes
PASS S8 no manifest, target intact, project-only flags rejected
cleaned
```

Notes on platform behavior:

- On Windows the link is an NTFS junction; `test -d` follows it, and `remove --project` deletes the junction without touching the target.
- A UNC source (`\\server\share\...`) is refused on Windows before any filesystem call, with a message that says junctions need a local absolute path. The walkthrough's sources are local, so this guard is covered by the focused tests rather than the script.
- On POSIX the same steps exercise plain directory symlinks; a dangling symlink is recoverable through `readlink`, which is what lets `list --project` show its old target.

### Viewer and switch extras

The script pre-dates the project viewer. To see it, write a root `$PROJ/SKILL.md`
with a valid `name`/`description` and rerun `list --project`: the
`Folder skills` section shows the parsed name and description, not just the
filename. To exercise the switch, link a source and run
`disable --project <name> --json`; assert `.dsh/skills-disabled/<name>` exists
and the target's `SKILL.md` is untouched, then `enable --project <name>`
restores the active link.

### Platform project sources (W1/W2/W3): S9–S12, F4–F5

`link --project --from` reads a platform's project-level skills folder and links
its bundles into `.dsh/skills`; the source directory is never modified.
`list --project --sources` is the read-only half. This script exercises Qoder
and Trae at project level with an isolated `DSH_HOME`:

```bash
(
  set -e
  PROJECT="$(pwd)"
  BASE="${TMPDIR:-/tmp}/nexus-project-sources-verify-$$"
  if command -v cygpath >/dev/null 2>&1; then BASE="$(cygpath -m "$BASE")"; fi
  export DSH_HOME="$BASE/home"
  PROJ="$BASE/proj"
  QODER="$PROJ/.qoder/skills"
  TRAE="$PROJ/.trae/skills"
  nexus() { node "$PROJECT/lib/cli/index.js" "$@"; }
  hash_tree() {
    node -e 'const fs=require("fs"),path=require("path"),crypto=require("crypto");const root=process.argv[1];const lines=[];(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(e.isFile())lines.push(path.relative(root,p)+":"+crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"));}})(root);process.stdout.write(crypto.createHash("sha256").update(lines.join("\n")).digest("hex"));' "$1"
  }
  expect_fail() { if "$@" >/dev/null 2>&1; then echo "FAIL: expected a non-zero exit: $*"; exit 1; fi; }

  rm -rf "$BASE"
  mkdir -p "$PROJ/.git" "$QODER/qoder-demo" "$QODER/twin" "$TRAE/twin"
  printf -- '---\nname: qoder-demo\ndescription: demo\n---\n' > "$QODER/qoder-demo/SKILL.md"
  printf -- '---\nname: twin\ndescription: qoder twin\n---\n' > "$QODER/twin/SKILL.md"
  printf -- '---\nname: twin\ndescription: trae twin\n---\n' > "$TRAE/twin/SKILL.md"
  printf -- '---\nname: flat-skill\ndescription: flat\n---\n' > "$TRAE/flat.md"
  QODER_HASH="$(hash_tree "$QODER")"
  TRAE_HASH="$(hash_tree "$TRAE")"

  # S9) discovery is read-only and reports every settled source
  nexus list --project --sources all --project-root "$PROJ" --json > "$BASE/sources.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const q=r.sources.find(s=>s.id==="qoder");if(!q||q.state!=="ready"||r.sources.length!==14){console.error(r);process.exit(1)}if(!r.sourceSkills.some(s=>s.source==="qoder"&&s.name==="qoder-demo"&&s.state==="available")){console.error(r);process.exit(1)}' "$BASE/sources.json"
  test "$(hash_tree "$QODER")" = "$QODER_HASH"
  test "$(hash_tree "$TRAE")" = "$TRAE_HASH"
  echo 'PASS S9 list --project --sources discovers the W1/W2/W3 map read-only'

  # S10) --dry-run writes nothing; the real run links without touching the source
  nexus link --project --from qoder --project-root "$PROJ" --dry-run
  test ! -e "$PROJ/.dsh/skills/qoder-demo"
  nexus link --project --from qoder-cn --project-root "$PROJ" --json > "$BASE/link.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(r.sourceId!=="qoder"||r.results.some(x=>x.status!=="link")){console.error(r);process.exit(1)}' "$BASE/link.json"
  test -d "$PROJ/.dsh/skills/qoder-demo"
  test "$(hash_tree "$QODER")" = "$QODER_HASH"
  echo 'PASS S10 link --project --from links without writing the source'

  # S11) a same-name skill from another source is a collision, never a repoint
  expect_fail nexus link --project --from trae --project-root "$PROJ" --json
  nexus list --project --project-root "$PROJ" --json > "$BASE/entries.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const twin=r.entries.find(e=>e.name==="twin");if(!twin||require("path").resolve(twin.target)!==require("path").resolve(process.argv[2])){console.error(r);process.exit(1)}' "$BASE/entries.json" "$QODER/twin"
  echo 'PASS S11 cross-source collision keeps the existing link'

  # F5) a flat .md source skill is reported but never linked as a directory
  nexus list --project --sources trae --project-root "$PROJ" --json > "$BASE/flat.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=r.sourceSkills.find(s=>s.name==="flat-skill");if(!f||f.state!=="unsupported-flat"||f.linkable!==false){console.error(r);process.exit(1)}' "$BASE/flat.json"
  test ! -e "$PROJ/.dsh/skills/flat.md"
  echo 'PASS F5 flat source skill stays unlinkable'

  # S12) disable/enable/remove move only .dsh links
  nexus disable --project twin --project-root "$PROJ"
  test ! -e "$PROJ/.dsh/skills/twin"
  test -e "$PROJ/.dsh/skills-disabled/twin"
  nexus enable --project twin --project-root "$PROJ"
  test -d "$PROJ/.dsh/skills/twin"
  nexus remove --project twin --project-root "$PROJ"
  test ! -e "$PROJ/.dsh/skills/twin"
  test ! -e "$PROJ/.dsh/skills-disabled/twin"
  test -f "$QODER/twin/SKILL.md"
  echo 'PASS S12 source links still disable/enable/remove inside .dsh only'

  # F4) a source root that resolves outside the project is unsafe, not followed
  mkdir -p "$BASE/outside/source"
  rm -rf "$PROJ/.trae/skills"
  if ln -s "$BASE/outside/source" "$PROJ/.trae/skills" 2>/dev/null; then
    nexus list --project --sources trae --project-root "$PROJ" --json > "$BASE/unsafe.json"
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=r.sources[0];if(!s||s.state!=="unsafe"||s.present!==true){console.error(r);process.exit(1)}' "$BASE/unsafe.json"
    echo 'PASS F4 escaping source root is reported unsafe'
  else
    echo 'SKIP F4 (this shell cannot create a directory link; covered by the focused tests)'
  fi

  rm -rf "$BASE"
  echo 'cleaned'
)
```

Expected five `PASS` lines (S9, S10, S11, F5, S12), then either `PASS F4` or
`SKIP F4`, then `cleaned`. A missing source is exit `1`; an unknown ID/alias is a
usage error (exit `2`). `qoder-cn` resolves to the same canonical `qoder` entry,
which is why the link report says `sourceId: "qoder"`.

S13 is Windows-specific and lives in the focused tests rather than this portable
script: a junction whose target no longer exists reports `present: false,
state: "unsafe"` (not `missing`), and a UNC source is refused before any
filesystem call (`400 unsupported-source` over HTTP, exit `1` on the CLI). See
`test/project-sources.test.ts` and `test/cli-project.test.ts`.

### Real-directory toggle (`--files`)

`--files` is the second toggle channel: it moves a **real** directory between
the two project roots and refuses links (which belong to the link channel). With
the walkthrough's project still in place:

```bash
(
  set -e
  PROJECT="$(pwd)"
  BASE="${TMPDIR:-/tmp}/nexus-files-verify-$$"
  if command -v cygpath >/dev/null 2>&1; then BASE="$(cygpath -m "$BASE")"; fi
  export DSH_HOME="$BASE/home"
  PROJ="$BASE/proj"
  nexus() { node "$PROJECT/lib/cli/index.js" "$@"; }
  expect_fail() { if "$@" >/dev/null 2>&1; then echo "FAIL: expected a non-zero exit: $*"; exit 1; fi; }

  mkdir -p "$PROJ/.git" "$PROJ/.dsh/skills/real-skill"
  printf -- '---\nname: real-skill\ndescription: demo\n---\n' > "$PROJ/.dsh/skills/real-skill/SKILL.md"

  # F1) disable --files parks the real directory
  nexus disable --project --files real-skill --project-root "$PROJ"
  test ! -e "$PROJ/.dsh/skills/real-skill"
  test -f "$PROJ/.dsh/skills-disabled/real-skill/SKILL.md"
  echo 'PASS F1 disable --files moves a real directory'

  # F2) enable --files brings it back
  nexus enable --project --files real-skill --project-root "$PROJ"
  test -f "$PROJ/.dsh/skills/real-skill/SKILL.md"
  echo 'PASS F2 enable --files restores it'

  # F3) without --files a real directory is user content: refused, exit 1
  expect_fail nexus disable --project real-skill --project-root "$PROJ"
  test -f "$PROJ/.dsh/skills/real-skill/SKILL.md"
  echo 'PASS F3 link mode still refuses real directories'

  rm -rf "$BASE"
  echo 'cleaned'
)
```

Expected three `PASS` lines then `cleaned`.

## Panel acceptance checklist

Requires a DSH **web** host with the plugin mounted (see [Local testing steps](../README.md#local-testing-steps)). Static rendering is covered by the test suite; the checklist below is the UI integration gate.

1. Open **Settings → Skills Nexus**. The section has two tabs: **Global skills** (the default) and **Project skills**.
2. Switch to **Project skills**. With the folder field empty, the tab says `enter a project folder to see its skills`, and **no request** is sent.
3. Enter the temporary project's absolute path (for example `D:\theme-port-skill`) and press **refresh**. The **skills in this folder** section shows the parsed frontmatter name and description, not just `SKILL.md`; the **project skills root** section lists `.dsh/skills` entries (or says it is empty).
4. Press **link** on a folder-skill row. The job runs, the folder row gains a `linked` badge, and a matching link row appears under the project skills root with its parsed name and absolute target.
5. Toggle the link's **Switch** off: the row becomes `disabled`, the link moves to `.dsh/skills-disabled`, and the target directory still exists. Toggle it on again and the link returns.
6. Remove the target directory, press **refresh** again: the row turns into a `dangling` badge (warning tone).
7. A real directory you placed in `.dsh/skills` shows a `user files` badge, **no Switch** and **no remove button**.
8. Press **remove** on a link row: the confirmation overlay says only the link is deleted; after confirming, the row disappears and the target directory still exists.
9. Change the project folder: the old lists are cleared immediately (no stale rows from the previous folder).
10. Open the **Project skills** tab: the **registered workspace (.dsh)** block above the folder field reads the registry automatically and lists every workspace by title/path, each with its own **load** button (no dropdown; **refresh** re-reads the registry).
11. Click **load** beside a workspace whose `.dsh/skills` holds a real directory. That workspace's scan runs against its registered path only — a path that is not in the registry cannot appear here (type it into the folder field instead). The row expands into a **workspace details** disclosure (native left-side triangle) containing **platform sources** (all 14 supported sources grouped under their labels, with `source skill` / `linked` / `disabled` / `collision` / `invalid` / `flat .md` tags) and **project skills root** (links and real entries). Click the triangle to tuck the report away after operating and again to reopen it. Loading a second workspace does not scan the others.
12. With `<workspace>/.qoder/skills/<bundle>/SKILL.md` present, the expanded **platform sources** section shows **Qoder / Qoder CN** with `.qoder/skills`; the bundle row says `source skill` and offers **link**. Press that **link** button: a `project-link` job runs, the source row becomes `linked` without a link button, a matching link appears under **project skills root**, and the source `SKILL.md` is still there unchanged.
13. Toggle a project link's **Switch** off: it moves to `.dsh/skills-disabled`, the source row becomes `disabled` (still no link button), and toggling it back moves the link to `.dsh/skills` again. Toggle a real entry's **Switch** off/on: the entry moves between `.dsh/skills` and `.dsh/skills-disabled` the same way.
14. Press **remove** on a link row: the confirmation overlay says only the link is deleted; after confirming, the row disappears and the target directory still exists. A real entry has no **remove** button and the server answers `409 not-a-link` if asked.
15. Click **load** on a workspace with no `.dsh` and no platform directories: the platform sources still list each of the 14 sources as `missing` (a normal discovery report, not an error) and the project skills root says `no entries in the project skills root yet.` A `collision` row, an `unsafe` source/skill and a `flat .md` row all show their reason and never offer **link**.
16. Unregister that workspace in DSH, then press **refresh**: its row disappears from the panel. On disk, `.dsh/skills-disabled/<name>` is still there. Re-register the same folder: the row returns and the entry is still disabled; toggling it back restores it. This is by design — the folder is the project's persisted disable state, not leftover garbage; nexus never cleans it up automatically.
17. On a headless host (no `@deepseek-ai/dsh-web-app`), the automatic probe answers `available: false` with an explanatory hint, the manual folder field keeps working, and nothing silently falls back to an unregistered path. A new client against an older server that answers `404` for `/workspace/project` falls back to the legacy real-directories-only list and hides platform sources.
18. With `<project>/.qoder/skills/<bundle>/SKILL.md` present in the manual folder field, press **refresh**: a **platform sources** section appears between the folder skills and the project skills root, grouped under **Qoder / Qoder CN** with the relative path `.qoder/skills`; the bundle row says `source skill` and offers **link**.
19. Press that **link** button: a `project-link` job runs, the source row becomes `linked` without a link button, a matching link appears under the project skills root, and the source `SKILL.md` is still there unchanged.
20. Disable that link in the project-skills-root section: the source row becomes `disabled` (still no link button), and the row moves to `.dsh/skills-disabled`; enabling/removing it there is the only control surface for an existing link.
21. A manual-folder `collision` row, `unsafe` row and `flat .md` row all show their reason in the meta text/title and never offer **link**.
22. A manual project with no platform directories lists each source with its `missing` tag and one-line reason; that is a normal discovery report, not a panel error. If the host predates source discovery, the response simply has no `sources` field and the whole section is hidden.

## HTTP surface

The manual project folder talks to four routes; they are internal plumbing, not the stable machine interface (that is the CLI `--json` reports).

| Route | Body / query | Answer |
|---|---|---|
| `GET /skills-nexus/project/list` | `?root=<absolute path>` | `{ projectRoot, folderSkills, entries }` |
| `GET /skills-nexus/project/list` | `?root=<absolute path>&sources=<csv\|all>` | the same report plus `sources[]` / `sourceSkills[]` |
| `POST /skills-nexus/project/link` | `{ root, dir }` | synchronous plan `{ projectRoot, source, results }` |
| `POST /skills-nexus/project/link` | `{ root, dir, confirm: true }` | `202 { data: { jobId } }`; poll `GET /job?id=` |
| `POST /skills-nexus/project/link` | `{ root, source }` | synchronous plan plus `sourceId` / `sourceAliases` |
| `POST /skills-nexus/project/link` | `{ root, source, confirm: true }` | `202` job; `400 no-linkable-skills` when no plan result is `link` / `replace` / `unchanged` |
| `POST /skills-nexus/project/toggle` | `{ root, name, enabled }` | `{ projectRoot, name, enabled, status }` |
| `POST /skills-nexus/project/remove` | `{ root, name, confirm: true }` | `{ projectRoot, name, status: 'removed' }` |

All four require same-origin and a loopback socket. A `root` that is not an existing directory answers `400 invalid-root`; a name with a path separator answers `400 invalid-name`; a real directory or file answers `409 not-a-link` (or `409 collision` when the other location is occupied); a missing route input answers `400 missing-field`; a UNC source on Windows answers `400 unsupported-source`. Source mode adds its own verdicts: an unknown ID/alias (including `all`) answers `400 invalid-source`, a missing directory `400 no-source`, a source root that resolves outside the project `400 unsafe-source`, `dir` together with `source` `400 ambiguous-target`, and a report-only discovery failure stays a `200` with `sources[].state` instead of an HTTP error.

The registered-workspace block talks to the list route, the four
`/workspace/project*` routes and the two legacy routes. They are privileged by
construction: the target must be a path the host registry already knows.

| Route | Body / query | Answer |
|---|---|---|
| `GET /skills-nexus/workspaces/list` | — | `{ data: { available, items: [{ id, path, title, projectRoot, exists }] } }` |
| `GET /skills-nexus/workspace/project` | `?workspace=<registered path>[&sources=<csv\|all>]` | `{ data: { workspace, projectRoot, folderSkills, entries, sources?, sourceSkills? } }` |
| `POST /skills-nexus/workspace/project/link` | `{ workspace, source, confirm? }` | preview `{ projectRoot, source, sourceId, sourceAliases, results }`, or `202 { data: { jobId } }` |
| `POST /skills-nexus/workspace/project/toggle` | `{ workspace, name, enabled }` | `{ data: { workspace, name, enabled, kind, status } }` |
| `POST /skills-nexus/workspace/project/remove` | `{ workspace, name, confirm: true }` | `{ data: { workspace, name, status: 'removed' } }` |
| `GET /skills-nexus/workspace/skills` | `?workspace=<registered path>` | `{ data: { workspace, entries } }` |
| `POST /skills-nexus/workspace/toggle` | `{ workspace, name, enabled }` | `{ data: { workspace, name, enabled, status } }` |

When the host has no workspace registry, the list answers `available: false` with
an empty `items`, and the other two routes answer `503 workspace-unavailable`;
there is deliberately no fallback to an arbitrary path. A non-absolute query
answers `400 invalid-workspace`, a path no registry row names answers
`400 workspace-unregistered`, and a root whose `.dsh` / `.dsh/skills` /
`.dsh/skills-disabled` level is a symlink or junction answers `409 unsafe-root`.
A registry that throws on `list()` answers `500 registry-error`.

`GET /workspace/project` runs the same project report as `/project/list` against
the registered workspace's `projectRoot` (nearest `.git` ancestor) and returns
the requested registered `workspace` beside it. Without `sources` the report has
the old shape (`projectRoot`, `folderSkills`, `entries`); `sources=<csv|all>`
adds `sources` / `sourceSkills` for the 14 supported platform project sources,
and bad selections answer `400 invalid-source`.

The four `/workspace/project*` routes all require `projectGuard` (same-origin +
loopback), a registered absolute `workspace` path, and the same `.dsh` chain
symlink check. `/workspace/project/link` takes `{ workspace, source }` (never a
directory or `dir` parameter) and shares the source resolver/planner with
`/project/link`: without `confirm` it returns the source plan with
`sourceId`/`sourceAliases`; with `confirm: true` it accepts a `project-link` job
and answers `400 no-linkable-skills` when no result is `link` / `replace` /
`unchanged`. `/workspace/project/toggle` classifies the named entry as `link` or
`files` (active root first) and moves it between `.dsh/skills` and
`.dsh/skills-disabled`, answering `kind` beside `status`; missing entries are
`404 not-found`, invalid names `400 invalid-name`, and link/file collisions
`409`. `/workspace/project/remove` runs the same `confirm-required` gate as
`/project/remove` and never deletes real directories (`409 not-a-link`). Source
directories stay read-only.

The legacy `/workspace/toggle` moves **real directories only**: a link there still answers HTTP 200,
but with `status: 'not-files'` instead of `'enabled'` / `'disabled'` — links
belong to `/project/toggle`, and the client surfaces that verdict as the row's
error instead of pretending the move happened.

## Known boundaries

- **No state.** There is no `projectRoot` in the manifest, no migration and no "stale project" failure class. The folder is the record.
- **Links are machine-local.** They store an absolute path; committing `.dsh/skills/` or `.dsh/skills-disabled/` links is meaningless for teammates (and Git on Windows may walk a junction as a directory). Add both to `.gitignore` for the link-only workflow; vendored real directories are the shareable form.
- **Names.** DSH's catalog name comes from the `SKILL.md` frontmatter; the link **entry name** is a filesystem key derived from the directory (frontmatter fallback for a non-ASCII directory). The panel and CLI show the parsed name, so a flat `SKILL.md` row is not anonymous.
- **Disable is a link move.** The link goes to the sibling `.dsh/skills-disabled/`; the target and dangling state survive, and disabling un-shadows a global skill of the same name. No `SKILL.md` is edited.
- **Exact-name removal.** `remove --project` accepts names, not globs or group prefixes; the refusal is deliberate, to keep the destructive surface one link wide.
- **`list --all` is human-only.** It joins two datasets (filesystem links and manifest entries) and is not part of the version-1 JSON contract; use `list --json` and `list --project --json` for machines.
- **Windows junction targets.** A junction needs a local absolute path; UNC shares are refused up front instead of surfacing a raw `EPERM`.
- **The panel has two doors.** The manual folder field is typed and per-session (this client context injects only `slots`, so there is no root to read), while the registered-workspace block reads the host registry and is therefore only populated on the DSH web profile. Neither persists anything.

For the full command and option surface, see [Project skills](../README.md#project-skills) in the README.
