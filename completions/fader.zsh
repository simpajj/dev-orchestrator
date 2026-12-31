#compdef fader
# fader — composable developer orchestration: zsh completion
# Install: source this file from ~/.zshrc (after compinit):
#   source /path/to/fader/completions/fader.zsh

_fader_slugs() {
  local -a slugs
  local line_id
  for line_id in ${(f)"$(fader __slugs 2>/dev/null)"}; do
    local id="${line_id%%:*}"
    local st="${line_id#*:}"
    [[ -n "$id" ]] && slugs+=("$id:[$st]")
  done
  if (( ${#slugs} )); then
    _describe -t slugs 'task' slugs
  else
    _message 'no tasks'
  fi
}

_fader() {
  local -a commands
  commands=(
    'init:Detect dependencies and write ~/.fader/config.json'
    'new:Create isolated worktree + task'
    'start:Launch session (rex/tmux) + interactive Pi agent'
    'spawn:Fire-and-forget headless worker'
    'plan:Print or edit a saved plan (--plan spawn)'
    'approve:Approve a saved plan and launch the implementation worker'
    'answer:Answer a waiting worker and resume it'
    'retry:Re-run the last headless worker with its original prompt'
    'wait:Block until the worker (or workflow) exits'
    'status:Show tasks; --deep probes live agent state'
    'logs:Tail the agent pane output'
    'report:Print the saved Markdown report from a read-only worker'
    'restart:Relaunch agent in live session, resuming the pi conversation'
    'edit:Edit task inputs (context dirs)'
    'attach:Focus the task (Rex app) or attach this terminal (tmux)'
    'detach:End agent, keep the Rex session'
    'stop:End agent + destroy Rex session'
    'diff:Review commits + working-tree changes'
    'walkthrough:Read the diff in review order; ask cited questions'
    'merge:Local merge; nothing is ever pushed'
    'review:Show review status + findings'
    'challenge:Adversarial verification: attack tests + mutation testing'
    'sync-pr:Pull PR review comments and failed CI into a worker'
    'audit:Verify the tamper-evident merge audit log'
    'doctor:Diagnose lifecycle problems across all projects'
    'sandbox:Manage the local MITM CA trusted by the sandbox'
    'watch:Live monitor (events + completion waiters)'
    'cost:Token/cost totals across all projects'
    'retro:Recurring friction patterns from cleaned-run telemetry'
    'list:All tasks, all projects'
    'ui:Interactive dashboard for tasks, previews and actions'
    'clean:Remove worktree + branch + task'
    'help:Show help'
  )

  local curcontext="$curcontext" state line
  _arguments -C \
    '1:command:->command' \
    '*::arg:->args'

  case $state in
    command)
      _describe 'command' commands
      ;;
    args)
      local cmd="${words[1]}"
      case $cmd in
        init)
          _arguments \
            '--yes[skip questions and use existing/default values]'
          ;;
        start)
          _arguments \
            '--backend[terminal backend]:backend:(auto rex tmux)' \
            '--context[read-only context dirs]:dir:' \
            '--model[model id]:model:' \
            '--thinking[thinking level]:(off minimal low medium high xhigh max)' \
            '--review[enable implementation → review workflow]' \
            '--sandbox[sandboxing]:mode:(off)' \
            '--fresh[start a fresh pi conversation]' \
            '--from-review[seed the latest review blocking findings as the next turn]' \
            '--only[with --from-review, keep these finding numbers]:numbers:' \
            '--ignore[with --from-review, drop these finding numbers]:numbers:' \
            '1:task id:_fader_slugs'
          ;;
        spawn)
          _arguments \
            '--backend[terminal backend]:backend:(auto rex tmux)' \
            '--base[base ref]:ref:' \
            '--model[model id]:model:' \
            '--thinking[thinking level]:(off minimal low medium high xhigh max)' \
            '--prompt[prompt text]:text:' \
            '--prompt-file[prompt file]:file:_files' \
            '--repos[colon-separated repo paths]:repos:' \
            '--context[read-only related work path]:dir:_directories' \
            '--sandbox[sandboxing]:mode:(off)' \
            '--review[enable implementation → review workflow]' \
            '--adversarial[run fader challenge automatically after implementation]' \
            '--plan[plan-only run: read-only worktree; saves the plan for review]' \
            '--read-only[read-only investigation: no writes; saves a Markdown report]' \
            '--raw[do not append commit instructions]' \
            '--profile[workflow profile from ~/.fader/config.json]:profile:' \
            '*--param[profile parameter key=value (repeatable)]:key=value:' \
            '--issue[Linear issue id — derives the task slug]:issue:' \
            '--fallback-model[model for escalated recoveries]:model:' \
            '--fallback-thinking[thinking level for escalated recoveries]:level:(off minimal low medium high xhigh max)' \
            '--monitor[execution monitoring]:mode:(off)' \
            '--dry-run[print the resolved settings and composed prompt; create nothing]' \
            '1:task id:_fader_slugs'
          ;;
        plan)
          _arguments \
            '--edit[open the plan in $EDITOR]' \
            '1:task id:_fader_slugs'
          ;;
        approve)
          _arguments '1:task id:_fader_slugs'
          ;;
        answer)
          _arguments \
            '1:task id:_fader_slugs' \
            '2:response (omit for an interactive prompt):'
          ;;
        new)
          _arguments \
            '--base[base ref]:ref:' \
            '--dry-run[print commands only]' \
            '1:task id:_fader_slugs'
          ;;
        wait)
          _arguments \
            '--timeout[seconds]:seconds:' \
            '--impl-only[stop after implementation]' \
            '1:task id:_fader_slugs'
          ;;
        status)
          _arguments \
            '--deep[probe live agent state]' \
            '1:task id:_fader_slugs'
          ;;
        logs)
          _arguments \
            '--lines[lines]:number:' \
            '1:task id:_fader_slugs'
          ;;
        report)
          _arguments '1:task id:_fader_slugs'
          ;;
        attach)
          _arguments \
            '--no-attach[focus the pane without taking over the terminal]' \
            '1:task id:_fader_slugs'
          ;;
        restart)
          _arguments \
            '--sandbox[sandboxing]:mode:(off)' \
            '--fresh[start a fresh pi conversation]' \
            '--from-review[seed the latest review blocking findings as the next turn]' \
            '--only[with --from-review, keep these finding numbers]:numbers:' \
            '--ignore[with --from-review, drop these finding numbers]:numbers:' \
            '1:task id:_fader_slugs'
          ;;
        retry)
          _arguments \
            '--fresh[start a fresh pi conversation]' \
            '--from-review[re-enter the worker with the latest review blocking findings]' \
            '--only[with --from-review, keep these finding numbers]:numbers:' \
            '--ignore[with --from-review, drop these finding numbers]:numbers:' \
            '--from-challenge[re-enter the worker with challenge failing tests and mutants]' \
            '--model[model id]:model:' \
            '--thinking[thinking level]:(off minimal low medium high xhigh max)' \
            '--sandbox[sandboxing]:mode:(off)' \
            '1:task id:_fader_slugs'
          ;;
        edit)
          _arguments \
            '--add-context[append context dirs]:dir:' \
            '--rm-context[remove context dirs]:dir:' \
            '--context[replace context dirs]:dir:' \
            '1:task id:_fader_slugs'
          ;;
        detach|stop|diff)
          _arguments '1:task id:_fader_slugs'
          ;;
        walkthrough)
          _arguments \
            '--refresh[regenerate even when HEAD has not moved]' \
            '--json[print raw JSON: summary, steps and diff patches]' \
            '--color[ANSI colors for titles and diff lines]' \
            '--diffs[diff context]:mode:(full summary)' \
            '--expand-diffs[diff indices to expand]:indices:' \
            '--collapse-diffs[diff indices to collapse]:indices:' \
            '--ask[ask a cited reviewer question]:question:' \
            '--width[wrap the terminal rendering at N columns]:columns:' \
            '--cached[print only the cached walkthrough]' \
            '1:task id:_fader_slugs'
          ;;
        merge)
          _arguments \
            '--into[target ref]:ref:' \
            '--yes[skip confirmation]' \
            '1:task id:_fader_slugs'
          ;;
        review)
          _arguments \
            '--retry[relaunch a failed review]' \
            '--force[launch a review now, bypassing implementation state]' \
            '--wait[block until the review worker exits and print findings]' \
            '--timeout[wait budget in seconds]:seconds:' \
            '1:task id:_fader_slugs'
          ;;
        challenge)
          _arguments \
            '--focus[prioritize a risk area]:area:' \
            '--mode[challenge techniques]:mode:(all attack mutate)' \
            '--model[model id]:model:' \
            '--thinking[thinking level]:(off minimal low medium high xhigh max)' \
            '1:task id:_fader_slugs'
          ;;
        sync-pr)
          _arguments \
            '--ci-only[pull failed GitHub Actions checks only]' \
            '--comments-only[pull unresolved review comments only]' \
            '--fresh[start a fresh pi conversation]' \
            '--dry-run[print the composed prompt without launching a worker]' \
            '1:task id:_fader_slugs'
          ;;
        clean)
          _arguments \
            '--yes[skip confirmation]' \
            '--force[discard uncommitted changes]' \
            '1:task id:_fader_slugs'
          ;;
        doctor)
          _arguments \
            '--fix[apply safe repairs]' \
            '1:task id:_fader_slugs'
          ;;
        sandbox)
          _arguments \
            '1:subcommand:(trust)' \
            '--install[trust the local MITM CA in the login keychain]' \
            '--remove[revoke the local MITM CA trust]' \
            '--json[print trust status as JSON]'
          ;;
        watch)
          _arguments '1:task id:_fader_slugs'
          ;;
        cost)
          # cost takes no arguments
          _arguments
          ;;
        retro)
          _arguments \
            '--last[most recent N records]:count:' \
            '--repo[filter by repository path]:dir:_directories' \
            '--json[print aggregated metrics as JSON]' \
            '--analyze[cluster friction patterns with a read-only Pi worker]'
          ;;
        audit)
          _arguments '--verify[fail on tampering]'
          ;;
        list|ls)
          _arguments '1:pattern:'
          ;;
        ui)
          _arguments \
            '--repo[project directory]:dir:_directories'
          ;;
        *)
          _arguments '*:file:_files'
          ;;
      esac
      ;;
  esac
}

compdef _fader fader
