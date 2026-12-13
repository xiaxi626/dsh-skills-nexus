/**
 * PowerShell completion template for
 * `dsh-skills-nexus completions --shell powershell`.
 *
 * A plain list of ASCII lines joined on demand — deliberately NOT a template
 * literal, and every line is a double-quoted TS string while the script itself
 * uses only single-quoted PS strings, so nothing needs escaping. ASCII-only
 * matters here: PowerShell 5.1 redirects output as UTF-16LE, and keeping the
 * script byte-clean avoids any encoding surprise in generated files.
 *
 * Registered with `-Native`: measured on PS 5.1, this fires for the npm `.ps1`
 * shim (the command resolves to an ExternalScript), while a non-native
 * registration receives a mangled signature and is useless.
 *
 * Slot arithmetic is measured, not assumed. On PS 5.1 `CommandElements`
 * contains the finished tokens plus, only when it is non-empty, the token under
 * the cursor — a trailing space adds NO element. So `$done` is the number of
 * finished tokens and `$done - 2` goes negative exactly while the subcommand
 * itself is being typed. Treating a trailing space as an element would shift
 * that by one and offer subcommands while the user is typing an argument.
 *
 * The first positional argument is counted as "words before the cursor that do
 * not start with `-`", not as a fixed slot: `remove --yes <TAB>` must still
 * offer names, because `--yes` is accepted before the names. The value-taking
 * flags those commands accept (`--project-root`, `--skill`) have their values
 * skipped explicitly so a path or skill name can never be miscounted as an
 * entry name. `export` and `adopt` also take a positional (a name), but each
 * has value-taking flags (`--out`, `--url`), so both are deliberately outside
 * it.
 *
 * Layer 3 shells out to `list --names` instead of reading `manifest.json`, so
 * an internal schema change cannot silently break completion.
 *
 * When the script has no candidate for the current word, PowerShell falls back
 * to file-name completion. That is engine behaviour, not something this
 * template can suppress.
 *
 * A lone `-` or `--` is never completed. Measured on PS 5.1 with `git`
 * registered as a control: while the word under the cursor is exactly `-` or
 * `--`, the engine invokes no argument completer at all, so `doctor --` yields
 * no candidates (and falls back to file names) no matter what this script does.
 * One more character — `doctor --j` — reaches this completer normally. bash
 * has no such restriction, so there `doctor --` lists every flag; see bash.ts.
 *
 * The subcommand and flag lists are duplicated from `src/cli/index.ts`; keep
 * them in sync when a command or flag is added.
 */
export const powershellTemplate = [
    "# PowerShell completion for dsh-skills-nexus - enable with:",
    "#   dsh-skills-nexus completions --shell powershell | Out-String | Invoke-Expression",
    "Register-ArgumentCompleter -Native -CommandName dsh-skills-nexus -ScriptBlock {",
    "  param($wordToComplete, $commandAst, $cursorPosition)",
    "",
    "  $cmds = 'add','list','ls','update','pull','rollback','diff','export','import','adopt','switch-version','link','remove','rm','enable','disable','doctor','purge','help','completions'",
    "",
    "  # CommandElements holds the finished tokens plus, when it is non-empty, the",
    "  # token under the cursor; a trailing space adds no element (measured on",
    "  # PS 5.1). $done counts finished tokens, so the slot being typed is $done-2.",
    "  $els = @($commandAst.CommandElements | ForEach-Object { $_.ToString() })",
    "  $done = $els.Count",
    "  if ($done -gt 0 -and $els[$done - 1] -eq $wordToComplete) { $done = $done - 1 }",
    "  $slot = $done - 2",
    "",
    "  $candidates = @()",
    "  if ($slot -lt 0) {",
    "    # Subcommand.",
    "    $candidates = $cmds",
    "  } else {",
    "    $cmd = $els[1]",
    "    $prev = $els[$done - 1]",
    "    # Positional arguments typed so far, ignoring flags. --project-root and",
    "    # --skill consume their values, which must not be counted as a name.",
    "    $nargs = 0",
    "    if ($done -gt 2) {",
    "      $skip = $false",
    "      foreach ($token in @($els[2..($done - 1)])) {",
    "        if ($skip) { $skip = $false; continue }",
    "        if ($token -eq '--project-root' -or $token -eq '--skill') { $skip = $true; continue }",
    "        if ($token -notlike '-*') { $nargs = $nargs + 1 }",
    "      }",
    "    }",
    "    if ($wordToComplete -like '-*') {",
    "      # Flags, filtered by subcommand; update/pull/enable/disable take only",
    "      # the machine-report flag.",
    "      $candidates = switch ($cmd) {",
    "        'add'         { '--name','--ref','--subdir','--yes','--json' }",
    "        'list'        { '--names','--json','--filter','--project','--project-root','--all','--sources' }",
    "        'ls'          { '--names','--json','--filter','--project','--project-root','--all','--sources' }",
    "        'update'      { '--json' }",
    "        'pull'        { '--json' }",
    "        'rollback'    { '--json' }",
    "        'diff'        { '--stat' }",
    "        'remove'      { '--yes','--json','--group','--project','--project-root' }",
    "        'rm'          { '--yes','--json','--group','--project','--project-root' }",
    "        'enable'      { '--group','--json','--project','--files','--project-root','--skill' }",
    "        'disable'     { '--group','--json','--project','--files','--project-root','--skill' }",
    "        'export'      { '--all','--out' }",
    "        'import'      { '--dry-run','--subdir','--each','--force','--locked','--no-remote','--no-net-check','--name','--yes' }",
    "        'adopt'       { '--url','--ref','--subdir','--force','--prune' }",
    "        'switch-version' { '--type' }",
    "        'link'        { '--dry-run','--group','--source-dir','--trae-cn-dir','--force','--json','--project','--project-root','--from' }",
    "        'doctor'      { '--json','--updates','--quiet','--project','--project-root' }",
    "        'purge'       { '--yes','--json' }",
    "        'completions' { '--shell' }",
    "        default       { @() }",
    "      }",
    "    } elseif ($cmd -eq 'completions' -and $prev -eq '--shell') {",
    "      $candidates = 'bash','zsh','fish','powershell'",
    "    } elseif ($nargs -eq 0 -and $cmd -in 'update','pull','rollback','diff','remove','rm','enable','disable') {",
    "      # export and adopt take names too, but they are the commands with",
    "      # value-taking flags (--out, --url), so they stay out of this branch",
    "      # rather than making the positional count flag-value aware.",
    "      # Installed skill names - shell out to the CLI, the isolation git gets",
    "      # by calling for-each-ref rather than reading .git/refs/.",
    "      $candidates = @(& dsh-skills-nexus list --names 2>$null)",
    "    }",
    "  }",
    "",
    "  $candidates | Where-Object { $_ -like ($wordToComplete + '*') } | ForEach-Object {",
    "    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    "  }",
    "}",
].join("\n") + "\n";
//# sourceMappingURL=powershell.js.map