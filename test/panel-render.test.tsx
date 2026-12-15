import { test } from 'node:test'
import assert from 'node:assert/strict'
// This file writes JSX, and `tsx` transpiles it with the **classic** runtime —
// `tsconfig.json` sets no `jsx`, so esbuild emits `React.createElement` rather
// than importing `react/jsx-runtime`. That makes this binding load-bearing at
// runtime even though nothing here reads `React` by name, which is also why
// typescript-eslint reports the disable directive below as unused: it does not
// model what the classic transform emits. Removing the import turns all 13
// render assertions in this file into "React is not defined".
/* eslint-disable-next-line @typescript-eslint/no-unused-vars */
import React from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EntryCard, NexusPanel, ProjectFolderSkillRow, ProjectSkillRow, ProjectSourceSkillRow, SourceGroup, adoptBackupNotice, entryState, errorText, healthSummary, matchesQuery } from '../src/client/panel.js'
import { ApiError } from '../src/client/api.js'
import type { Job, ListEntry, NexusApi, ProjectFolderSkill, ProjectSkillEntry, ProjectSourceSkill } from '../src/client/api.js'

/**
 * The panel's rendering contract (§10.3), as far as a *static* render reaches.
 *
 * This is not a DOM test bench — `panel.tsx` keeps its `api` prop as the seam
 * for one — but the import row and the "attach source" action are decided by the
 * component's own first render, and that much needs no browser: one render per
 * fixture, asserting the markup. What it catches is exactly the class of
 * regression this change risks: a missing `hasGitSource` branch, a row that
 * fails to render, a thrown hook.
 *
 * **Deliberately out of scope**: anything that happens after mount. The static
 * renderer runs no effects, and the `mountApi` guard below makes that explicit
 * — `list()` never resolves, so nothing arrives to render either way. Clicks,
 * polling, the confirm flow and job progress are the route/client contracts,
 * covered in `test/api.test.ts` and `test/client-api.test.ts`.
 *
 * The panel is imported straight from source, and this file uses JSX: tsx
 * transpiles it with the automatic runtime (the same `jsx: react-jsx` the test
 * tsconfig sets), so `panel.tsx` no longer needs a runtime `React` namespace
 * import purely to satisfy a classic-runtime test runner.
 */

/** An api whose `list()` never settles: the first render is all there is. */
function mountApi(): NexusApi {
  const notCalled = (name: string) => (): never => {
    throw new Error(`unexpected api.${name}() during a static render`)
  }
  return {
    list: () => new Promise(() => {}),
    doctor: notCalled('doctor'),
    add: notCalled('add'),
    importPreview: notCalled('importPreview'),
    importPackage: notCalled('importPackage'),
    adopt: notCalled('adopt'),
    remove: notCalled('remove'),
    update: notCalled('update'),
    checkUpdates: notCalled('checkUpdates'),
    switchVersion: notCalled('switchVersion'),
    toggle: notCalled('toggle'),
    job: notCalled('job'),
    cancelJob: notCalled('cancelJob'),
    export: notCalled('export'),
    linkPreview: notCalled('linkPreview'),
    linkLocal: notCalled('linkLocal'),
    projectList: notCalled('projectList'),
    projectLink: notCalled('projectLink'),
    projectSourceLink: notCalled('projectSourceLink'),
    projectRemove: notCalled('projectRemove'),
    projectToggle: notCalled('projectToggle'),
  } as unknown as NexusApi
}

test('the add form offers collapsed optional name / ref / subdir channels', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  // Collapsed by default — the disclosure carries no open attribute …
  assert.match(html, /<summary>optional: name \/ ref \/ subdir<\/summary>/)
  assert.doesNotMatch(html, /<details open/)
  // … but the three fields are in the markup, with the ref-precedence note
  // pinned in the placeholder (a #ref in the url wins over the ref input).
  assert.match(html, /placeholder="entry name override \(default: subdir leaf or repo slug\)"/)
  assert.match(html, /placeholder="branch\/tag \(a #ref in the url wins\)"/)
  assert.match(html, /placeholder="skills\/foo \(a repository-relative directory\)"/)
})

test('the panel renders the export-all button (channel C)', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, />\s*export all\s*</)
})

test('the panel renders the package import row (§10.3)', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /import package/)
  assert.match(html, /type="file"/)
  assert.match(html, /accept="\.zip,application\/zip"/)
  // The preview button stays disabled until a file is chosen — the §10.3 flow
  // is pick → preview → confirm, never import-by-accident…
  assert.match(html, /<button type="button" disabled="">preview<\/button>/)
  // …and there is no "import" action on screen before a verdict exists.
  assert.doesNotMatch(html, />import</)
  // Zip is an upload, not an installation method: this is the row the retired
  // `add-zip` control used to occupy, and the route behind it is `import`.
  assert.doesNotMatch(html, /add-zip/)
  assert.doesNotMatch(html, /upload zip/)
  // The locked checkbox is present in the import form area.
  assert.match(html, /type="checkbox"/)
  assert.match(html, /locked/)
})

test('the link panel enables nineteen sources and keeps one disabled placeholder', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  const buttons = [...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)]
  const enabled = [
    'Trae CN', 'Trae', 'Qoder', 'Qoder CN', 'CodeBuddy', 'WorkBuddy',
    'Copilot', 'Claude Code', 'Pi', 'Codex', 'Cursor', 'Shared',
    'OpenCode', 'Gemini CLI', 'ZCode', 'OpenClaw', 'Augment Code',
    'Kimi Code', 'Windsurf',
  ]
  for (const label of enabled) {
    const button = buttons.find((m) => m[2] === label)
    assert.ok(button, `${label} button exists`)
    assert.doesNotMatch(button[1]!, /disabled/)
  }
  const placeholder = buttons.find((m) => m[2] === 'Antigravity')
  assert.ok(placeholder, 'Antigravity placeholder exists')
  assert.match(placeholder[1]!, /disabled=""/)

  // 按钮顺序是已批准的排列：十九个来源按注册表顺序，禁用占位收尾。
  const linkLabels = buttons
    .map((m) => m[2])
    .filter((label) => label !== undefined && [...enabled, 'Antigravity'].includes(label))
  assert.deepEqual(linkLabels, [...enabled, 'Antigravity'])

  const input = html.match(/<input\b[^>]*aria-label="link source directory"[^>]*>/)?.[0]
  assert.ok(input)
  assert.match(input, /value=""/)
  assert.doesNotMatch(input, /disabled/)
  assert.match(html, /source root \(optional\)/)
  assert.doesNotMatch(html, /on the server\)/)
  assert.match(html, /absolute path on the server/)
  assert.match(html, /C:\\Users\\you\\\.trae-cn/)
  assert.equal(buttons.some((m) => m[2] === 'link'), false)
})

test('the panel renders its empty state without inventing entries', () => {
  // `list()` never settles in `mountApi`, so this is the first render: the
  // panel is still loading and must not claim there are no skills yet.
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /loading…/)
  assert.doesNotMatch(html, /attach source/)
  assert.doesNotMatch(html, /no skills registered yet/)
})

/* ------------------------------------------------------------------ */
/* B1 additions: search, health check, counters, coexistence footer    */
/* ------------------------------------------------------------------ */

test('the panel offers a search box and filters on name / url / subdir', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /type="search"/)
  assert.match(html, /placeholder="filter by name or url…"/)

  // The predicate is pure, so the filtering rules are asserted directly rather
  // than through a DOM event this bench cannot fire.
  assert.equal(matchesQuery(gitEntry, ''), true, 'an empty query matches everything')
  assert.equal(matchesQuery(gitEntry, '   '), true, 'whitespace alone is still empty')
  assert.equal(matchesQuery(gitEntry, 'GIT-SKILL'), true, 'case-insensitive on the name')
  assert.equal(matchesQuery(gitEntry, 'owner/'), true, 'matches the url')
  assert.equal(matchesQuery({ ...gitEntry, subdir: 'skills/foo' }, 'skills/foo'), true)
  assert.equal(matchesQuery(gitEntry, 'nope'), false)
})

test('the panel renders the HEALTH CHECK row with a run button', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /health check/i)
  assert.match(html, /run check/)
  // Nothing has been checked yet — it must not claim a clean bill of health.
  assert.match(html, /not run yet/)
})

test('healthSummary maps the report counts to one dot state and one line', () => {
  const clean = healthSummary({ version: 1, checks: [], summary: { errors: 0, warnings: 0, updates: 0 } })
  assert.equal(clean.state, 'done')
  assert.equal(clean.text, '0 error(s) · 0 warning(s)')

  const warned = healthSummary({ version: 1, checks: [], summary: { errors: 0, warnings: 2, updates: 0 } })
  assert.equal(warned.state, 'warning')
  assert.match(warned.text, /2 warning\(s\)/)

  const withUpdates = healthSummary({ version: 1, checks: [], summary: { errors: 0, warnings: 0, updates: 2 } })
  assert.equal(withUpdates.state, 'warning')
  assert.match(withUpdates.text, /2 update\(s\) available/)

  // An error outranks a warning: the dot is the one thing read at a glance.
  const broken = healthSummary({ version: 1, checks: [], summary: { errors: 1, warnings: 3, updates: 2 } })
  assert.equal(broken.state, 'error')
})

test('the panel renders the coexistence footer with no counts when empty', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /Skill Manager/)
  // The counters are derived from the list, which has not arrived yet, so the
  // badges must not be on screen claiming "0 skills".
  assert.doesNotMatch(html, /update<\/span>/)
})

test('the panel renders the update counter and its labels from the entry set', () => {
  // `entryState` is the status-dot decision, asserted directly: the static
  // render never reaches it because `list()` has not resolved.
  assert.equal(entryState(gitEntry), 'done', 'enabled git entry, no update')
  assert.equal(
    entryState({ ...gitEntry, update: { hasUpdate: true, latestCommit: 'ffeeddcc', checkedAt: 'now' } }),
    'warning',
    'an available update is the row’s warning state',
  )
  assert.equal(entryState({ ...gitEntry, enabled: false }), 'idle', 'disabled is idle, not an error')
  assert.equal(entryState(snapshotEntry), 'idle', 'a snapshot has nothing to report')
})

/* ------------------------------------------------------------------ */
/* The card itself: `hasGitSource` decides which actions exist         */
/* ------------------------------------------------------------------ */

const noop = (): void => {}

/** One card, rendered from props alone — no list, no mount, no effects. */
function card(entry: ListEntry, adoptValue = '', adoptSubdirValue = ''): string {
  return renderToStaticMarkup(
    createElement(EntryCard, {
      entry,
      refValue: '',
      onRefChange: noop,
      adoptValue,
      onAdoptChange: noop,
      adoptSubdirValue,
      onAdoptSubdirChange: noop,
      onToggle: noop,
      onUpdate: noop,
      onRemove: noop,
      onSwitchVersion: noop,
      onAdopt: noop,
    }),
  )
}

const gitEntry: ListEntry = {
  name: 'git-skill',
  url: 'github:owner/git-skill',
  ref: 'main',
  subdir: null,
  commit: 'abcdef1234567890',
  hasGitSource: true,
  ownership: 'managed',
  enabled: true,
  links: [{ linkName: 'git-skill', skillName: 'git-skill', enabled: true }],
  update: null,
}

const snapshotEntry: ListEntry = {
  name: 'snap-skill',
  url: 'package:migrate.zip',
  ref: '',
  subdir: null,
  commit: null,
  hasGitSource: false,
  ownership: 'managed',
  enabled: false,
  links: [],
  update: null,
}

/**
 * An `external` entry: it only links a directory the user owns, so `remove`
 * deletes the links and the manifest entry but never the directory, and `adopt`
 * refuses it. It must therefore NOT offer "attach source" — the one case a
 * source-less entry would otherwise get it.
 */
const externalEntry: ListEntry = {
  name: 'linked-skill',
  url: 'file:/home/u/my-own-skills/linked-skill',
  ref: '',
  subdir: null,
  commit: null,
  hasGitSource: false,
  ownership: 'external',
  enabled: true,
  links: [{ linkName: 'linked-skill', skillName: 'linked-skill', enabled: true }],
  update: null,
}

test('a source-less card offers attach source and no update/switch', () => {
  const html = card(snapshotEntry)
  // §10.3: the adopt action is the one thing a snapshot can be given …
  assert.match(html, /attach source/)
  assert.match(html, /adopt/)
  assert.match(html, /package:migrate\.zip/)
  // … with an optional subdir channel beside the url (the route and the
  // `AdoptBody` contract already read it — only the control was missing) …
  assert.match(html, /placeholder="optional, e\.g\. skills\/foo"/)
  // … and the git-bound actions are absent, matching the server's
  // `400 not-a-git-clone` for update / switch-version.
  assert.doesNotMatch(html, />\s*update\s*</)
  assert.doesNotMatch(html, /pin to/)
  assert.doesNotMatch(html, /switch/)
  // The adopt button stays disabled until a url is typed — it is never guessed.
  assert.equal(html.split('disabled=""').length - 1, 1)
  assert.match(html, /placeholder="github:owner\/repo"/)
})

test('a git-backed card offers update/switch and never attach source', () => {
  const html = card(gitEntry)
  assert.match(html, /update/)
  // The pin control is a `DisclosureRow`: collapsed by default, so its title is
  // in the markup and its input is not — the same "no expanded state leaks into
  // the first render" property the details/summary version had.
  assert.match(html, /pin to another version/)
  assert.doesNotMatch(html, /placeholder="branch \/ tag \/ commit"/)
  assert.doesNotMatch(html, /attach source/)
  assert.doesNotMatch(html, /adopt/)
})

/* ------------------------------------------------------------------ */
/* external entries: `ownership` changes the wording and the actions   */
/* ------------------------------------------------------------------ */

test('an external card says "linked directory" and never offers adopt', () => {
  const html = card(externalEntry)
  // The distinction the field exists for: this is not "a snapshot with no
  // source yet", it is "a directory nexus does not own". `adopt` refuses such
  // an entry outright, so offering the button would be a dead control.
  assert.match(html, /linked directory/)
  assert.doesNotMatch(html, /no source/)
  assert.doesNotMatch(html, /attach source/)
  assert.doesNotMatch(html, /adopt/)
  // No git source means no update / switch either.
  assert.doesNotMatch(html, />\s*update\s*</)
  assert.doesNotMatch(html, />pin<\/button>/)
  // The consequence the design draft requires be stated: remove does not take
  // the directory with it.
  assert.match(html, /remove only deletes the link and the manifest entry/)
})

test('a managed snapshot keeps the "no source" wording and the adopt action', () => {
  const html = card(snapshotEntry)
  assert.match(html, /no source/)
  assert.doesNotMatch(html, /linked directory/)
  assert.match(html, /attach source/)
})

test('a typed adopt url enables the action and is what gets sent', () => {
  const html = card(snapshotEntry, 'github:owner/real-repo')
  // The value round-trips into the input, so `onAdopt` sends exactly what the
  // user typed (the core refuses anything else: no url is ever inferred).
  assert.match(html, /value="github:owner\/real-repo"/)
  // With a url present the adopt button is live — and `remove` is never
  // disabled, so the only `disabled=""` left is… none at all on this card.
  assert.equal(html.split('disabled=""').length - 1, 0)
})

test('a typed adopt subdir round-trips into its input', () => {
  const html = card(snapshotEntry, 'github:owner/real-repo', 'skills/tools')
  assert.match(html, /value="skills\/tools"/)
})

/* ------------------------------------------------------------------ */
/* SourceGroup: the L1 group header, and folding as a view-only state  */
/* ------------------------------------------------------------------ */

/** Two members of one `trae-cn` group — only their names matter here. */
const groupMembers: ListEntry[] = [
  { ...externalEntry, name: 'trae-cn.skills.alpha', groupPath: ['trae-cn', 'skills', 'alpha'] },
  { ...externalEntry, name: 'trae-cn.skills.beta', groupPath: ['trae-cn', 'skills', 'beta'] },
]

/**
 * One group, rendered from props alone. `renderEntry` is a name-only stub: the
 * assertion is about *whether* the member list renders, not about the card, and
 * a full `EntryCard` fixture would only say more about `EntryCard`.
 */
function group(opts: { collapsed?: boolean; foldDisabled?: boolean; l1Name?: string } = {}): string {
  return renderToStaticMarkup(
    createElement(SourceGroup, {
      l1Name: opts.l1Name ?? 'trae-cn',
      entries: groupMembers,
      groupEnabled: true,
      groupMixed: false,
      collapsed: opts.collapsed === true,
      foldDisabled: opts.foldDisabled === true,
      onToggleCollapsed: noop,
      onToggleGroup: noop,
      onRemoveGroup: noop,
      renderEntry: (entry) => createElement('span', null, entry.name),
    }),
  )
}

/** The fold button, isolated so an attribute assertion cannot match another control. */
function foldButton(html: string, action: 'expand' | 'collapse'): string {
  const tag = html.match(new RegExp(`<button[^>]*aria-label="${action} trae-cn"[^>]*>`))?.[0]
  assert.ok(tag, `a ${action} button is in the markup`)
  return tag
}

test('an expanded group renders its members and offers collapse', () => {
  const html = group()
  assert.match(html, /trae-cn\.skills\.alpha/)
  assert.match(html, /trae-cn\.skills\.beta/)
  assert.match(foldButton(html, 'collapse'), /aria-expanded="true"/)
})

test('a collapsed group drops its members but keeps the header live', () => {
  const html = group({ collapsed: true })
  // The fold is the whole point: the rows leave the markup, so a long group
  // stops pushing the next one off screen.
  assert.doesNotMatch(html, /trae-cn\.skills\.alpha/)
  assert.doesNotMatch(html, /trae-cn\.skills\.beta/)
  assert.match(foldButton(html, 'expand'), /aria-expanded="false"/)
  // … while the group's own actions stay reachable — folding is not disabling.
  assert.match(html, />\s*remove group\s*</)
  // Two assertions on one tag, not one ordered regex: the markup serializer
  // decides attribute order, and this suite does not want to depend on it.
  assert.match(html, /<input[^>]*checked=""/)
  assert.match(html, /<input[^>]*label="✓ trae-cn \(2\)"/)
})

test('a filtered group stays open and refuses to fold', () => {
  // With a filter active the visible set is already a subset, so folding a
  // group would hide matches the user is looking for: forced open, and the
  // button says so by being inert rather than by silently doing nothing.
  const html = group({ collapsed: false, foldDisabled: true })
  assert.match(html, /trae-cn\.skills\.alpha/)
  const btn = foldButton(html, 'collapse')
  assert.match(btn, /disabled=""/)
  assert.match(btn, /aria-expanded="true"/)
})

test('folding changes no group action: same label, same remove scope', () => {
  const open = group()
  const closed = group({ collapsed: true })
  // The header text is identical, so the count still reports the whole group —
  // a fold is a view state, never a change to what the group contains.
  // Anchored on the `<input>`: a bare `label="` would also match the fold
  // button's `aria-label`, whose text is exactly what a fold changes.
  const switchLabel = /<input[^>]*\slabel="([^"]*)"/
  assert.equal(open.match(switchLabel)?.[1], closed.match(switchLabel)?.[1])
  assert.equal(closed.match(switchLabel)?.[1], '✓ trae-cn (2)')
})

/*
 * The header's *visible* text. These assertions exist because the switch label
 * above is not one: the real `Switch` only writes it into `aria-label`, so the
 * stub's `label="…"` attribute proved an accessible name and nothing about
 * what a sighted user sees. `.groupName` is that visible carrier. The class
 * name is asserted literally because `test/register-css.mjs` returns the
 * property name, not a hash.
 */

test('the group header shows a visible name and count', () => {
  assert.match(group(), /<span class="groupName" aria-hidden="true">Trae CN · 2<\/span>/)
})

test('a collapsed group keeps the visible name and count in the header', () => {
  // Folding drops the members, never the header: the name and count are the
  // remaining cue to which group this row is and how much it holds.
  assert.match(group({ collapsed: true }), /<span class="groupName" aria-hidden="true">Trae CN · 2<\/span>/)
})

test('a custom group name falls back to the raw L1 label', () => {
  // `--group my-group` names a group no source owns; there is no display label
  // to prefer, so the raw L1 name is the honest one.
  assert.match(group({ l1Name: 'my-group' }), /<span class="groupName" aria-hidden="true">my-group · 2<\/span>/)
})

/* ------------------------------------------------------------------ */
/* Pure mappings: errorText + the adopt backup notice                  */
/* ------------------------------------------------------------------ */

/** A minimal settled job record for the notice extractor. */
function job(id: string, status: Job['status'], extra: Partial<Job> = {}): Job {
  return { id, kind: 'update', name: 'demo', status, output: [], startedAt: 'now', ...extra }
}

test('errorText points the two adopt-only 409s at the CLI --force escape hatch', () => {
  // `--force` is structurally unreachable from the panel (the adopt button
  // only exists on source-less entries), so the wording must say where to go
  // instead of leaving the user guessing at a bare `409 skill-mismatch`.
  const mismatch = errorText(new ApiError(409, 'skill-mismatch'))
  assert.match(mismatch, /different skills/)
  assert.match(mismatch, /--force/)
  const hasSource = errorText(new ApiError(409, 'already-has-source'))
  assert.match(hasSource, /--force/)
})

test('errorText surfaces the export-failed message instead of a bare code', () => {
  // An empty manifest answers `400 export-failed` with the ExportError text in
  // `data.message`; the panel must show that, not the `${status} ${error}` dump.
  const withMessage = errorText(new ApiError(400, 'export-failed', { message: 'the manifest holds no entries to export' }))
  assert.equal(withMessage, 'the manifest holds no entries to export')
  // Without a message it falls back to advice rather than the bare code.
  const bare = errorText(new ApiError(400, 'export-failed'))
  assert.match(bare, /export failed/)
  assert.doesNotMatch(bare, /400 export-failed/)
})

test('global and project skills are two tabs with separate panels', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /role="tablist"/)
  assert.match(html, /aria-label="skill scope"/)
  // Global is the default tab; the project panel starts out hidden.
  assert.match(html, /id="nexus-tab-global"[^>]*aria-selected="true"/)
  assert.match(html, /id="nexus-tab-project"[^>]*aria-selected="false"/)
  assert.match(html, /id="nexus-panel-project"[^>]*hidden/)

  const globalTag = html.match(/<div[^>]*id="nexus-panel-global"[^>]*>/)?.[0] ?? ''
  assert.ok(globalTag.length > 0, 'the global panel is rendered')
  assert.doesNotMatch(globalTag, /hidden/)

  // The two panels are siblings, and each holds its own content: the global
  // install form is not inside the project panel, and vice versa.
  const globalAt = html.indexOf('id="nexus-panel-global"')
  const projectAt = html.indexOf('id="nexus-panel-project"')
  assert.ok(globalAt >= 0 && projectAt > globalAt)
  assert.ok(html.indexOf('>install<') > globalAt && html.indexOf('>install<') < projectAt)
  assert.ok(html.indexOf('aria-label="project root"') > projectAt)
})

test('the project tab offers a folder input and explains the two views', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /Project skills/)
  assert.match(html, /aria-label="project root"/)
  assert.match(html, /enter a project folder to see its skills/)
  assert.match(html, /it does not have to be a registered DSH workspace/)
  assert.doesNotMatch(html, /aria-label="project link source directory"/)
})

test('a project link row offers remove; a user-files row never does', () => {
  const base: ProjectSkillEntry = {
    name: 'my-skill',
    path: '/p/.dsh/skills/my-skill',
    kind: 'link',
    target: '/s',
    dangling: false,
    enabled: true,
    skill: null,
  }
  const onRemove = (): void => {}
  const onToggle = (): void => {}

  const linkHtml = renderToStaticMarkup(
    <ProjectSkillRow entry={base} busy={false} onToggle={onToggle} onRemove={onRemove} />,
  )
  assert.match(linkHtml, />remove</)
  assert.match(linkHtml, />link</)
  assert.match(linkHtml, /\/s/)

  const filesHtml = renderToStaticMarkup(
    <ProjectSkillRow
      entry={{ ...base, kind: 'files', target: null }}
      busy={false}
      onToggle={onToggle}
      onRemove={onRemove}
    />,
  )
  assert.doesNotMatch(filesHtml, />remove</)
  assert.match(filesHtml, /user files/)
  assert.match(filesHtml, /—/)

  const danglingHtml = renderToStaticMarkup(
    <ProjectSkillRow
      entry={{ ...base, dangling: true }}
      busy={false}
      onToggle={onToggle}
      onRemove={onRemove}
    />,
  )
  assert.match(danglingHtml, />dangling</)
})

test('a project link row toggles between enabled and disabled', () => {
  const entry: ProjectSkillEntry = {
    name: 'my-skill',
    path: '/p/.dsh/skills/my-skill',
    kind: 'link',
    target: '/s',
    dangling: false,
    enabled: true,
    skill: null,
  }
  const enabledHtml = renderToStaticMarkup(
    <ProjectSkillRow entry={entry} busy={false} onToggle={() => {}} onRemove={() => {}} />,
  )
  assert.match(enabledHtml, /label="disable my-skill"/)

  const disabledHtml = renderToStaticMarkup(
    <ProjectSkillRow
      entry={{ ...entry, enabled: false, path: '/p/.dsh/skills-disabled/my-skill' }}
      busy={false}
      onToggle={() => {}}
      onRemove={() => {}}
    />,
  )
  assert.match(disabledHtml, />disabled</)
  assert.match(disabledHtml, /label="enable my-skill"/)
})

test('a project row shows the parsed skill name and description, not just the filename', () => {
  const entry: ProjectSkillEntry = {
    name: 'SKILL.md',
    path: '/p/.dsh/skills/SKILL.md',
    kind: 'files',
    target: null,
    dangling: false,
    enabled: true,
    skill: {
      name: 'theme-port-skill',
      description: 'migrate Hexo themes',
      skillFile: '/p/.dsh/skills/SKILL.md',
      resourceBase: '/p/.dsh/skills',
      valid: true,
    },
  }
  const html = renderToStaticMarkup(
    <ProjectSkillRow entry={entry} busy={false} onToggle={() => {}} onRemove={() => {}} />,
  )
  assert.match(html, /theme-port-skill/)
  assert.match(html, /migrate Hexo themes/)
  assert.match(html, /user files/)
  assert.doesNotMatch(html, />remove</)
})

test('a folder skill offers link until it is linked', () => {
  const skill: ProjectFolderSkill = {
    name: 'folder-skill',
    description: 'the folder itself',
    skillFile: '/p/SKILL.md',
    resourceBase: '/p',
    valid: true,
    linked: false,
    linkName: null,
    disabled: false,
  }
  const html = renderToStaticMarkup(
    <ProjectFolderSkillRow skill={skill} busy={false} onLink={() => {}} />,
  )
  assert.match(html, /folder-skill/)
  assert.match(html, /the folder itself/)
  assert.match(html, />folder skill</)
  assert.match(html, />link</)

  const linked = renderToStaticMarkup(
    <ProjectFolderSkillRow skill={{ ...skill, linked: true, linkName: 'folder-skill' }} busy={false} onLink={() => {}} />,
  )
  assert.match(linked, />linked</)
  assert.doesNotMatch(linked, />link</)
})

test('a platform source row tags every state and offers link only when available', () => {
  const base: ProjectSourceSkill = {
    source: 'qoder',
    aliases: ['qoder-cn'],
    name: 'source-skill',
    target: '/p/.qoder/skills/source-skill',
    skillFile: '/p/.qoder/skills/source-skill/SKILL.md',
    description: 'from qoder',
    valid: true,
    linkable: true,
    state: 'available',
    linked: false,
    disabled: false,
    linkName: null,
  }

  const available = renderToStaticMarkup(
    <ProjectSourceSkillRow skill={base} busy={false} onLink={() => {}} />,
  )
  assert.match(available, />source skill</)
  assert.match(available, /from qoder/)
  assert.match(available, />link</)

  const invalidFrontmatter = renderToStaticMarkup(
    <ProjectSourceSkillRow
      skill={{ ...base, valid: false }}
      busy={false}
      onLink={() => {}}
    />,
  )
  assert.match(invalidFrontmatter, /invalid frontmatter/)
  assert.match(invalidFrontmatter, />link</)

  const busy = renderToStaticMarkup(
    <ProjectSourceSkillRow skill={base} busy={true} onLink={() => {}} />,
  )
  assert.match(busy, /disabled/)

  const linked = renderToStaticMarkup(
    <ProjectSourceSkillRow
      skill={{ ...base, state: 'linked', linked: true, linkName: 'source-skill' }}
      busy={false}
      onLink={() => {}}
    />,
  )
  assert.ok(linked.includes('>linked<'))
  assert.doesNotMatch(linked, />link</)

  const disabled = renderToStaticMarkup(
    <ProjectSourceSkillRow
      skill={{ ...base, state: 'disabled', disabled: true, linkName: 'source-skill' }}
      busy={false}
      onLink={() => {}}
    />,
  )
  assert.ok(disabled.includes('>disabled<'))
  assert.doesNotMatch(disabled, />link</)

  const unusable: Array<[ProjectSourceSkill['state'], string, string]> = [
    ['collision', 'collision', 'already claims this name'],
    ['invalid', 'invalid', 'no valid name'],
    ['unsafe', 'unsafe', 'resolves outside the source directory'],
    ['unsupported-flat', 'flat .md', 'cannot be linked as directories'],
  ]
  for (const [state, label, reason] of unusable) {
    const html = renderToStaticMarkup(
      <ProjectSourceSkillRow
        skill={{ ...base, state, linkable: false, error: reason }}
        busy={false}
        onLink={() => {}}
      />,
    )
    assert.ok(html.includes(`>${label}<`), `${state} tag`)
    assert.match(html, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.doesNotMatch(html, />link</)
  }
})

test('adoptBackupNotice lifts the backup path out of the job output', () => {
  const withBackup = job('j', 'done', {
    kind: 'adopt',
    output: ['Attached github:owner/repo (main, abc1234) to "snap"', '  previous directory kept as /home/u/repos/snap.pre-adopt-1\n'],
  })
  const notice = adoptBackupNotice(withBackup)
  assert.ok(notice !== null)
  assert.match(notice, /\/home\/u\/repos\/snap\.pre-adopt-1/)
  assert.match(notice, /delete it once the new source looks right/)
  // Other jobs (and an adopt that pruned) produce no notice.
  assert.equal(adoptBackupNotice(job('j', 'done', { output: [] })), null)
})
