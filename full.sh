#!/usr/bin/env bash
# Keep automation and service commands on the original Codex executable.
set -eu
base=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
codex_bin=${CODEX_HUD_CODEX:-$(type -P codex || :)}
if [[ ! -x "$codex_bin" || "$codex_bin" -ef "$base/codex-hud" ]]; then
  echo 'Set CODEX_HUD_CODEX to the path of the original Codex CLI.' >&2
  exit 127
fi
export CODEX_HUD_ACTIVE=1
raw() { exec "$codex_bin" "$@"; }
if [[ ! -t 0 || ! -t 1 || ${TERM:-dumb} == dumb || ${CODEX_HUD_DISABLE:-0} == 1 ]]; then
  raw "$@"
fi

# Only examine the command position. A prompt or an option value may itself say "exec".
value=0
positional=0
mode=${CODEX_HUD_MODE:-full}
for arg in "$@"; do
  if ((value)); then value=0; continue; fi
  case "$arg" in
    --) break ;;
    --no-alt-screen) mode=native; continue ;;
    --remote|--remote=*|--cloud|-h|--help|-V|--version) raw "$@" ;;
    -c|--config|--enable|--disable|--env|-i|--image|-m|--model|--local-provider|-p|--profile|-s|--sandbox|-C|--cd|--add-dir|-a|--ask-for-approval) value=1; continue ;;
    -*) continue ;;
  esac
  if (( ! positional )); then
    case "$arg" in
      exec|e|review|login|logout|mcp|plugin|app-server|remote-control|completion|update|doctor|sandbox|debug|queue|archive|delete|migrate-rollouts|migrate-nfs-db|unarchive|exec-server|features|help) raw "$@" ;;
    esac
    positional=1
  fi
done
# Scope MCP registration and the status line selector to this invocation.
# TOML basic strings require escaped backslashes and double quotes.
node_bin=$(type -P node) || raw "$@"
toml_string() {
  local s=$1
  [[ ! $s =~ [[:cntrl:]] ]] || return 1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$s"
}
node_toml=$(toml_string "$node_bin") || raw "$@"
provider=$(toml_string "$base/provider.mjs") || raw "$@"
common=(-c "mcp_servers.weekly-hud.command=$node_toml"
        -c 'tui.status_line_provider={server="weekly-hud",tool="statusline"}')
native() {
  exec "$codex_bin" "${common[@]}" -c "mcp_servers.weekly-hud.args=[\"--disable-warning=ExperimentalWarning\",$provider,\"--native\"]" "$@"
}
if [[ "$mode" == native ]]; then native "$@"; fi
tmux_bin=${CODEX_HUD_TMUX:-$(type -P tmux || :)}
[[ -x "$tmux_bin" ]] || native "$@"
read -r height width < <(stty size) || native "$@"
if (( height < 15 || width < 24 )); then native "$@"; fi
if (( $# == 0 )); then export CODEX_HUD_DEFAULT_LAUNCH=1; else unset CODEX_HUD_DEFAULT_LAUNCH; fi
work=$(mktemp -d /tmp/codex-hud-XXXXXXXX) || native "$@"
socket=$work/panel.sock
unset TMUX TMUX_PANE
server="hud-native-$UID-$$"
tm=("$tmux_bin" -L "$server" -f /dev/null)
attached=0
cleanup() {
  if ((attached)) && [[ $("${tm[@]}" display-message -p -t "$main" '#{pane_id}' 2>/dev/null || :) == "$main" ]]; then
    printf '会话仍在运行，可用 %q -L %q attach -t codex 重新连接。\n' "$tmux_bin" "$server" >&2
    return
  fi
  "${tm[@]}" kill-server >/dev/null 2>&1 || :
  [[ ! -S "$socket" ]] || unlink "$socket" 2>/dev/null || :
  rmdir "$work" 2>/dev/null || :
}
trap cleanup EXIT
args="[\"--disable-warning=ExperimentalWarning\",$provider,\"--panel\",\"$socket\"]"
# tmux treats a trailing semicolon as a command separator, even in an argv element.
forward=()
for arg in "$@"; do
  if [[ "$arg" == *';' ]]; then arg="${arg%;}\\;"; fi
  forward+=("$arg")
done
main=$("${tm[@]}" new-session -d -P -F '#{pane_id}' -x "$width" -y "$height" -c "$PWD" -s codex \
  "$codex_bin" "${common[@]}" -c "mcp_servers.weekly-hud.args=$args" "${forward[@]}") || native "$@"
# Batch the pane setup. The renderer and Codex start independently.
"${tm[@]}" set-option -g status off \; \
  set-option -g pane-border-style 'fg=colour240' \; \
  set-option -g pane-active-border-style 'fg=colour240' \; \
  set-option -g mouse off \; \
  split-window -d -v -l 3 -c "$PWD" -t "$main" "$node_bin" "$base/panel-main.mjs" "$socket" "$tmux_bin" "$main"
attached=1
"${tm[@]}" attach-session -t codex
