/**
 * bash completion template for `dsh-skills-nexus completions --shell bash`.
 *
 * A plain list of ASCII lines joined on demand — deliberately NOT a template
 * literal: the script is full of `${...}` and `$(...)` that would be
 * interpolated. Keep every line a single-quoted TS string (the script uses no
 * apostrophes) and keep the content pure ASCII, so the emitted bytes match on
 * every platform and encoding.
 *
 * Three layers, mirroring what the shell knows at each point:
 *   1. subcommand      — `COMP_CWORD` 1
 *   2. flags           — the current word starts with `-`, filtered per command
 *   3. installed skill names — before the first positional argument of the
 *      name-taking commands, obtained by shelling out to `list --names`
 *
 * bash includes an empty word for a trailing space, so the word being typed is
 * always present and no in-progress-token accounting is needed.
 *
 * "First positional" counts the words before the cursor that do not start with
 * `-`, instead of comparing the word index: `remove --yes <TAB>` must still
 * offer names, because `--yes` is accepted before the names. The value-taking
 * flags those commands accept (`--project-root`, `--skill`) have their values
 * skipped explicitly so a path or skill name can never be miscounted as an
 * entry name. `export` and `adopt` also take a positional (a name), but each
 * has value-taking flags (`--out`, `--url`), so they are deliberately outside
 * that branch.
 *
 * Layer 3 goes through the CLI rather than reading `manifest.json`, so an
 * internal schema change cannot silently break completion — the isolation git
 * gets by calling `for-each-ref` instead of reading `.git/refs/`.
 *
 * No bash-completion dependency: only `compgen`/`COMPREPLY`/`COMP_WORDS` are
 * used, so this works with a bare bash as well.
 *
 * Unlike PowerShell, bash completes a bare `--` normally: `doctor --` lists all
 * three flags. PowerShell 5.1 never invokes any argument completer for a lone
 * `-`/`--` (measured against `git` as a control), so there the flags appear only
 * once a real character follows the dashes.
 *
 * The subcommand and flag lists are duplicated from `src/cli/index.ts`; keep
 * them in sync when a command or flag is added.
 */
export const bashTemplate = [
    '# bash completion for dsh-skills-nexus - enable with:',
    '#   eval "$(dsh-skills-nexus completions --shell bash)"',
    '_dsh_skills_nexus() {',
    '  local cur cmd prev flags skills i nargs skip',
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    '',
    '  local cmds="add list ls update pull rollback diff export import adopt switch-version link remove rm enable disable doctor purge help completions"',
    '  if [ "$COMP_CWORD" -eq 1 ]; then',
    '    COMPREPLY=( $(compgen -W "$cmds" -- "$cur") )',
    '    return 0',
    '  fi',
    '',
    '  cmd="${COMP_WORDS[1]}"',
    '  case "$cmd" in',
    '    add)         flags="--name --ref --subdir --yes --json" ;;',
    '    list|ls)     flags="--names --json --filter --project --project-root --all --sources" ;;',
    '    update|pull|rollback) flags="--json" ;;',
    '    diff)        flags="--stat" ;;',
    '    remove|rm)   flags="--yes --json --group --project --project-root" ;;',
    '    enable|disable) flags="--group --json --project --files --project-root --skill" ;;',
    '    link)        flags="--dry-run --group --source-dir --trae-cn-dir --force --json --project --project-root --from" ;;',
    '    export)      flags="--all --out" ;;',
    '    import)      flags="--dry-run --subdir --each --force --locked --no-remote --no-net-check --name --yes" ;;',
    '    adopt)       flags="--url --ref --subdir --force --prune" ;;',
    '    doctor)      flags="--json --updates --quiet --project --project-root" ;;',
    '    purge)       flags="--yes --json" ;;',
    '    switch-version) flags="--type" ;;',
    '    completions) flags="--shell" ;;',
    '    *)           flags="" ;;',
    '  esac',
    '',
    '  if [[ "$cur" == -* ]]; then',
    '    COMPREPLY=( $(compgen -W "$flags" -- "$cur") )',
    '    return 0',
    '  fi',
    '',
    '  if [ "$cmd" = "completions" ] && [ "$prev" = "--shell" ]; then',
    '    COMPREPLY=( $(compgen -W "bash zsh fish powershell" -- "$cur") )',
    '    return 0',
    '  fi',
    '',
    '  case "$cmd" in',
    '    update|pull|rollback|diff|remove|rm|enable|disable)',
    '      # export and adopt take names too, but they are the commands with',
    '      # value-taking flags (--out, --url), so they stay out of this branch',
    '      # instead of making the positional count flag-value aware.',
    '      # Positional arguments typed so far, ignoring flags.',
    '      nargs=0',
    '      skip=0',
    '      i=2',
    '      while [ "$i" -lt "$COMP_CWORD" ]; do',
    '        if [ "$skip" -eq 1 ]; then skip=0; i=$((i + 1)); continue; fi',
    '        case "${COMP_WORDS[i]}" in',
    '          --project-root|--skill) skip=1 ;;',
    '          -*) ;;',
    '          *) nargs=$((nargs + 1)) ;;',
    '        esac',
    '        i=$((i + 1))',
    '      done',
    '      if [ "$nargs" -eq 0 ]; then',
    '        skills="$(dsh-skills-nexus list --names 2>/dev/null)"',
    '        COMPREPLY=( $(compgen -W "$skills" -- "$cur") )',
    '      fi',
    '      ;;',
    '  esac',
    '  return 0',
    '}',
    'complete -F _dsh_skills_nexus dsh-skills-nexus',
].join('\n') + '\n';
//# sourceMappingURL=bash.js.map