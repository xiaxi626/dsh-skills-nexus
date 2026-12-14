import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  NexusPanel,
  ProjectEntryRow,
  WorkspaceProjectView,
  WorkspaceSkillRow,
  WorkspaceSourceGroup,
} from '../src/client/panel.js'
import type {
  NexusApi,
  ProjectFileEntry,
  ProjectSkillEntry,
  ProjectSourceInfo,
  ProjectSourceSkill,
  WorkspaceProjectReport,
} from '../src/client/api.js'

/**
 * The registered-workspace block, as far as a *static* render reaches.
 *
 * Same bench as `panel-render.test.tsx`: no DOM, no effects, so the block's
 * three states (`null` before the first probe → unavailable → available) cannot
 * be advanced here. The project tab's automatic registry probe is an effect,
 * so this bench only sees the paint before it runs; the mount-time claim below
 * is about that static paint, not about the effect's runtime behaviour. What is
 * asserted is the structural contract that the plan pins down: the new block
 * comes **first**, a divider separates it from the untouched manual block, and
 * the row component only ever offers a switch.
 *
 * The interactive half — auto-probe, pick one, flip a switch, watch the
 * directory move — is the real-host acceptance walk in
 * `docs/verify-project-skills.md`.
 */

/**
 * An api whose `list()` never settles: the first render is all there is.
 * Workspace methods are declared so a future effect cannot turn into
 * "undefined is not a function" during render; no assertion depends on them.
 */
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
    projectRemove: notCalled('projectRemove'),
    projectToggle: notCalled('projectToggle'),
    workspacesList: notCalled('workspacesList'),
    workspaceSkills: notCalled('workspaceSkills'),
    workspaceToggle: notCalled('workspaceToggle'),
    workspaceProject: notCalled('workspaceProject'),
    workspaceProjectSourceLink: notCalled('workspaceProjectSourceLink'),
    workspaceProjectToggle: notCalled('workspaceProjectToggle'),
    workspaceProjectRemove: notCalled('workspaceProjectRemove'),
  } as unknown as NexusApi
}

function readySource(overrides: Partial<ProjectSourceInfo> = {}): ProjectSourceInfo {
  return {
    id: 'qoder',
    label: 'Qoder / Qoder CN',
    aliases: ['qoder-cn'],
    relativeDir: '.qoder/skills',
    dir: 'D:/repo/.qoder/skills',
    present: true,
    state: 'ready',
    ...overrides,
  }
}

function sourceSkill(overrides: Partial<ProjectSourceSkill> = {}): ProjectSourceSkill {
  return {
    source: 'qoder',
    aliases: ['qoder-cn'],
    name: 'qoder-skill',
    target: 'D:/repo/.qoder/skills/qoder-skill',
    skillFile: 'D:/repo/.qoder/skills/qoder-skill/SKILL.md',
    description: 'qoder skill',
    valid: true,
    linkable: true,
    state: 'available',
    linked: false,
    disabled: false,
    linkName: null,
    ...overrides,
  }
}

function workspaceReport(
  overrides: Partial<WorkspaceProjectReport> = {},
): WorkspaceProjectReport {
  return {
    workspace: 'D:/repo',
    projectRoot: 'D:/repo',
    folderSkills: [],
    entries: [],
    sources: [],
    sourceSkills: [],
    ...overrides,
  }
}

test('the registered workspace block sits above the untouched manual folder block', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  const workspaceAt = html.indexOf('registered workspace (.dsh)')
  const folderAt = html.indexOf('aria-label="project root"')
  assert.ok(workspaceAt > 0, 'the workspace block must render')
  assert.ok(folderAt > 0, 'the manual project root input must still render')
  assert.ok(workspaceAt < folderAt, 'the workspace block must come first')
  // A divider — not one merged list — separates the two blocks.
  assert.match(html.slice(workspaceAt, folderAt), /<hr/)
})

test('the static first paint still offers the explicit load-workspaces affordance', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  // Effects never run in a static render, so this is the paint before the
  // project tab's automatic probe: the click remains as the fallback
  // affordance and keeps the host-registry wording under test.
  assert.match(html, /load workspaces/)
  assert.match(html, /only available on the DSH web profile/)
})

test('the project tab lede describes platform sources and the read-only boundary', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /read-only platform project sources/)
  assert.match(html, /remove deletes only a project link/)
  assert.doesNotMatch(html, /Read-only unless you link or remove a link/)
})

test('the manual project folder input and its hint are untouched', () => {
  const html = renderToStaticMarkup(<NexusPanel api={mountApi()} />)
  assert.match(html, /aria-label="project root"/)
  assert.match(html, /does not have to be a registered DSH workspace/)
})

test('WorkspaceSkillRow offers only a switch for an active directory', () => {
  const entry: ProjectFileEntry = {
    name: 'alpha',
    path: 'D:/repo/.dsh/skills/alpha',
    enabled: true,
    skill: {
      name: 'alpha',
      description: 'demo',
      skillFile: 'D:/repo/.dsh/skills/alpha/SKILL.md',
      resourceBase: 'D:/repo/.dsh/skills/alpha',
      valid: true,
    },
  }
  const html = renderToStaticMarkup(
    <WorkspaceSkillRow entry={entry} busy={false} onToggle={() => undefined} />,
  )
  assert.match(html, /label="disable alpha"/)
  assert.match(html, /active dir/)
  assert.doesNotMatch(html, />remove</)
})

test('WorkspaceSkillRow offers enabling for a parked directory', () => {
  const entry: ProjectFileEntry = {
    name: 'beta',
    path: 'D:/repo/.dsh/skills-disabled/beta',
    enabled: false,
    skill: null,
  }
  const html = renderToStaticMarkup(
    <WorkspaceSkillRow entry={entry} busy={false} onToggle={() => undefined} />,
  )
  assert.match(html, /label="enable beta"/)
  assert.match(html, /disabled dir/)
  // No parsed metadata falls back to the directory path.
  assert.match(html, /D:\/repo\/.dsh\/skills-disabled\/beta/)
})

test('WorkspaceSkillRow disables the switch while another move is in flight', () => {
  const entry: ProjectFileEntry = {
    name: 'alpha',
    path: 'D:/repo/.dsh/skills/alpha',
    enabled: true,
    skill: null,
  }
  const html = renderToStaticMarkup(
    <WorkspaceSkillRow entry={entry} busy onToggle={() => undefined} />,
  )
  assert.match(html, /disabled=""/)
})

test('WorkspaceProjectView renders grouped platform sources and link only on available rows', () => {
  const report = workspaceReport({
    sources: [
      readySource(),
      readySource({
        id: 'trae',
        label: 'Trae / Trae CN',
        aliases: ['trae-cn'],
        relativeDir: '.trae/skills',
        dir: 'D:/repo/.trae/skills',
        present: false,
        state: 'missing',
      }),
    ],
    sourceSkills: [
      sourceSkill(),
      sourceSkill({
        name: 'linked-skill',
        state: 'linked',
        linked: true,
        linkName: 'linked-skill',
      }),
      sourceSkill({
        name: 'disabled-skill',
        state: 'disabled',
        disabled: true,
        linkName: 'disabled-skill',
      }),
    ],
    entries: [
      {
        name: 'my-link',
        path: 'D:/repo/.dsh/skills/my-link',
        kind: 'link',
        target: 'D:/repo/.qoder/skills/qoder-skill',
        dangling: false,
        enabled: true,
        skill: null,
      },
      {
        name: 'vendored',
        path: 'D:/repo/.dsh/skills/vendored',
        kind: 'files',
        target: null,
        dangling: false,
        enabled: false,
        skill: null,
      },
    ],
  })
  const html = renderToStaticMarkup(
    <WorkspaceProjectView
      report={report}
      busy={false}
      onLinkSource={() => undefined}
      onToggleEntry={() => undefined}
      onRemoveEntry={() => undefined}
    />,
  )
  assert.match(html, /platform sources/)
  assert.match(html, /Qoder \/ Qoder CN/)
  assert.match(html, /\.qoder\/skills/)
  assert.match(html, /Trae \/ Trae CN/)
  assert.match(html, /missing/)
  assert.match(html, /source skill/)
  assert.match(html, /from qoder/)
  assert.match(html, /linked/)
  assert.match(html, /disabled/)
  assert.equal((html.match(/<button\b[^>]*>link<\/button>/g) ?? []).length, 1)
  assert.match(html, /project skills root/)
})

test('WorkspaceProjectView gives links a Switch and remove but real entries only a Switch', () => {
  const linkEntry: ProjectSkillEntry = {
    name: 'my-link',
    path: 'D:/repo/.dsh/skills/my-link',
    kind: 'link',
    target: 'D:/repo/.qoder/skills/qoder-skill',
    dangling: false,
    enabled: true,
    skill: null,
  }
  const filesEntry: ProjectSkillEntry = {
    name: 'vendored',
    path: 'D:/repo/.dsh/skills/vendored',
    kind: 'files',
    target: null,
    dangling: false,
    enabled: false,
    skill: null,
  }
  const view = renderToStaticMarkup(
    <WorkspaceProjectView
      report={workspaceReport({ entries: [linkEntry, filesEntry] })}
      busy={false}
      onLinkSource={() => undefined}
      onToggleEntry={() => undefined}
      onRemoveEntry={() => undefined}
    />,
  )
  assert.match(view, /label="disable my-link"/)
  assert.match(view, />link</)
  assert.match(view, />remove</)
  assert.match(view, /label="enable vendored"/)
  assert.match(view, />user files</)
  assert.equal((view.match(/<button\b[^>]*>remove<\/button>/g) ?? []).length, 1)

  const linkOnly = renderToStaticMarkup(
    <ProjectEntryRow
      entry={linkEntry}
      busy={false}
      onToggle={() => undefined}
      onRemove={() => undefined}
    />,
  )
  assert.match(linkOnly, />remove</)

  const filesOnly = renderToStaticMarkup(
    <ProjectEntryRow
      entry={filesEntry}
      busy={false}
      onToggle={() => undefined}
      onRemove={() => undefined}
    />,
  )
  assert.doesNotMatch(filesOnly, />remove</)
  assert.match(filesOnly, /label="enable vendored"/)
})

test('WorkspaceProjectView shows source and skill reasons without link actions', () => {
  const unsafe = readySource({
    id: 'claude-code',
    label: 'Claude Code',
    aliases: [],
    relativeDir: '.claude/skills',
    dir: 'D:/repo/.claude/skills',
    present: true,
    state: 'unsafe',
    error: 'source directory resolves outside the project',
  })
  const collision = sourceSkill({
    name: 'clash',
    state: 'collision',
    error: 'already linked to D:/other',
  })
  const html = renderToStaticMarkup(
    <WorkspaceProjectView
      report={workspaceReport({
        sources: [readySource(), unsafe],
        sourceSkills: [collision],
      })}
      busy={false}
      onLinkSource={() => undefined}
      onToggleEntry={() => undefined}
      onRemoveEntry={() => undefined}
    />,
  )
  assert.match(html, /source directory resolves outside the project/)
  assert.match(html, /already linked to D:\/other/)
  assert.match(html, />collision</)
  assert.match(html, />unsafe</)
  assert.doesNotMatch(html, /<button\b[^>]*>link<\/button>/)

  const group = renderToStaticMarkup(
    <WorkspaceSourceGroup source={unsafe} skills={[]} busy={false} onLink={() => undefined} />,
  )
  assert.match(group, />unsafe</)
  assert.match(group, /source directory resolves outside the project/)
})
