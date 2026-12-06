#!/bin/sh
# LOCAL DEVELOPMENT ONLY. Starts, stops and shows the local witness, worker service and quick tunnel of
# live/dev-local/README.md. No secret is read, printed or copied here: the worker reads its key file itself
# (WORKER_SIGNER_KEY_FILE is a path).
#
#   live/dev-local/run.sh start  witness|tunnel|worker
#   live/dev-local/run.sh stop   witness|tunnel|worker|all
#   live/dev-local/run.sh status
#
# Run state: $DEV_LOCAL_RUN (default: $TMPDIR/subetha-poc-dev-local, else /tmp/subetha-poc-dev-local): <name>.env
# (inputs), <name>.pid, logs/<name>.log, tunnel.url.
# Each process (cloudflared included) starts from an EMPTY environment (PATH and HOME only), the Node services plus
# their env file, so nothing of the calling shell (a Router token, a payer key, ...) reaches it; the worker refuses to
# start if such a name is set. The tunnel targets only the worker's WORKER_PORT (worker.env) and refuses any port the
# witness env file configures.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
# Default run dir: under the system temp directory ($TMPDIR on macOS is per user). Set DEV_LOCAL_RUN to keep it
# elsewhere; ens-register.sh uses the same default, so set it the same way for both.
TMP_BASE=${TMPDIR:-/tmp}
RUN=${DEV_LOCAL_RUN:-${TMP_BASE%/}/subetha-poc-dev-local}
TSX="$REPO/node_modules/.bin/tsx"
mkdir -p "$RUN/logs"
chmod 700 "$RUN"

# A port number written canonically: decimal, no sign, no leading zero, 1..65535.
canonical_port() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 5 ] && [ "$1" -le 65535 ]
}

# THE ONE ENV-FILE FORMAT, used both by the tunnel guard and to start the services (env files are NEVER sourced).
# A file may hold only: empty lines, lines starting with `#` (comments), and `NAME=value` lines, where NAME is
# [A-Za-z_][A-Za-z0-9_]* (not PATH or HOME, each at most once) and value is everything after the first `=`, taken
# LITERALLY: spaces and commas are part of the value, nothing is unquoted or expanded. A value may not contain
# `$`, a backtick, a single or double quote, a backslash, `<` or `>` (so nothing in it looks like shell that would
# be evaluated, and an unfilled `<...>` placeholder of a template is refused). Anything else (`export X=1`, a
# leading space, a quoted value) is refused with the file and line number.
check_env_file() { # file; returns 1 after printing the first problem
  file=$1
  n=0
  seen=" "
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in "" | "#"*) continue ;; esac
    key=${line%%=*}
    value=${line#*=}
    problem=""
    if [ "$key" = "$line" ]; then problem="not a NAME=value line"
    else
      case "$key" in "" | [0-9]* | *[!A-Za-z0-9_]*) problem="not a NAME=value line (NAME is [A-Za-z_][A-Za-z0-9_]*; no export, no spaces)" ;; PATH | HOME) problem="$key is set by run.sh, not by the env file" ;; esac
      case "$value" in *'$'* | *'`'* | *'"'* | *"'"* | *'\'* | *'<'* | *'>'*) problem="${problem:-value contains \$, a backtick, a quote, a backslash, < or > (values are literal; fill in the placeholders)}" ;; esac
      case "$seen" in *" $key "*) problem="${problem:-$key is set twice}" ;; esac
    fi
    if [ -n "$problem" ]; then echo "$file:$n: $problem" >&2; return 1; fi
    seen="$seen$key "
  done <"$file"
}

# The value of NAME in a checked env file (empty when absent).
env_value() { # file name
  check_env_file "$1" || return 1
  sed -n "s/^$2=//p" "$1"
}

# The tunnel exposes the WORKER only: its target is the worker's WORKER_PORT from <run dir>/worker.env, and it must
# not be any port the witness env file configures (gateway, drain/status read, Router facts listener), because the
# witness here runs with its containment check replaced. DEV_LOCAL_TUNNEL_PORT, if set at all, must equal it.
tunnel_port() {
  [ -f "$RUN/worker.env" ] || { echo "missing $RUN/worker.env: the tunnel's port is the worker's WORKER_PORT" >&2; return 1; }
  [ -f "$RUN/witness.env" ] || { echo "missing $RUN/witness.env: needed to rule out the witness and Router ports" >&2; return 1; }
  wport=$(env_value "$RUN/worker.env" WORKER_PORT) || return 1
  canonical_port "$wport" || { echo "WORKER_PORT in worker.env must be a canonical port number (1..65535, no leading zero)" >&2; return 1; }
  if [ -n "${DEV_LOCAL_TUNNEL_PORT+set}" ] && [ "$DEV_LOCAL_TUNNEL_PORT" != "$wport" ]; then
    echo "DEV_LOCAL_TUNNEL_PORT=$DEV_LOCAL_TUNNEL_PORT is not the worker's WORKER_PORT ($wport): the tunnel is for the worker only" >&2; return 1
  fi
  for var in WITNESS_PORT WITNESS_SESSION_STATUS_PORT WITNESS_ROUTER_FACTS_PORT; do
    value=$(env_value "$RUN/witness.env" "$var") || return 1
    if [ -z "$value" ]; then
      # The drain/status listener is optional in the witness; the gateway and the Router facts port are required here.
      [ "$var" = WITNESS_SESSION_STATUS_PORT ] && continue
      echo "$var missing in witness.env (required, so the tunnel can be checked against it)" >&2; return 1
    fi
    canonical_port "$value" || { echo "$var in witness.env must be a canonical port number" >&2; return 1; }
    [ "$value" != "$wport" ] || { echo "WORKER_PORT $wport equals the witness's $var: refusing to tunnel it" >&2; return 1; }
  done
  echo "$wport"
}

running() {
  [ -f "$RUN/$1.pid" ] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null
}

start_node() { # name entry
  name=$1
  entry=$2
  envfile="$RUN/$name.env"
  [ -f "$envfile" ] || { echo "missing $envfile (copy live/dev-local/$name.env.template)"; exit 2; }
  if running "$name"; then echo "$name already running (pid $(cat "$RUN/$name.pid"))"; exit 1; fi
  check_env_file "$envfile" || exit 2
  tunnel_url=""
  if [ "$name" = worker ] && [ -f "$RUN/tunnel.url" ]; then
    tunnel_url=$(cat "$RUN/tunnel.url")
    case "$tunnel_url" in https://*.trycloudflare.com) ;; *) echo "$RUN/tunnel.url is not a trycloudflare https URL"; exit 2 ;; esac
  fi
  # The service's environment: exactly the checked pairs, as literal NAME=value arguments of `env -i`.
  set --
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "" | "#"*) continue ;; esac
    key=${line%%=*}
    value=${line#*=}
    # WORKER_ENDPOINT=@TUNNEL@/mcp in the env file: filled from the quick tunnel of this run.
    if [ "$key" = WORKER_ENDPOINT ]; then
      case "$value" in @TUNNEL@*)
        [ -n "$tunnel_url" ] || { echo "no tunnel.url: start the tunnel first"; exit 2; }
        value="$tunnel_url${value#@TUNNEL@}" ;;
      esac
    fi
    # The worker run root must exist (and be empty) before the executor becomes ready.
    if [ "$key" = WORKER_RUN_DIR ] && [ -n "$value" ]; then mkdir -p "$value" && chmod 700 "$value"; fi
    set -- "$@" "$key=$value"
  done <"$envfile"
  cd "$REPO"
  env -i PATH="$PATH" HOME="$HOME" "$@" nohup "$TSX" "$entry" >>"$RUN/logs/$name.log" 2>&1 &
  echo $! >"$RUN/$name.pid"
  echo "$name started (pid $(cat "$RUN/$name.pid"), log $RUN/logs/$name.log)"
}

start_tunnel() {
  if running tunnel; then echo "tunnel already running (pid $(cat "$RUN/tunnel.pid")): $(cat "$RUN/tunnel.url" 2>/dev/null)"; exit 1; fi
  TUNNEL_PORT=$(tunnel_port) || exit 2
  rm -f "$RUN/tunnel.url"
  : >"$RUN/logs/tunnel.log"
  # From an empty environment (PATH and HOME only), like the Node services: nothing of the calling shell reaches it.
  env -i PATH="$PATH" HOME="$HOME" nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$TUNNEL_PORT" >>"$RUN/logs/tunnel.log" 2>&1 &
  echo $! >"$RUN/tunnel.pid"
  i=0
  while [ $i -lt 60 ]; do
    url=$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$RUN/logs/tunnel.log" | head -n 1 || true)
    if [ -n "$url" ]; then echo "$url" >"$RUN/tunnel.url"; echo "tunnel started (pid $(cat "$RUN/tunnel.pid")): $url -> 127.0.0.1:$TUNNEL_PORT"; return 0; fi
    # cloudflared exits at once when trycloudflare refuses (for example 429: retry after a minute).
    if ! running tunnel; then rm -f "$RUN/tunnel.pid"; echo "tunnel: cloudflared exited: $(tail -n 1 "$RUN/logs/tunnel.log")"; exit 1; fi
    sleep 1; i=$((i + 1))
  done
  echo "tunnel: no URL after 60 s; see $RUN/logs/tunnel.log"; exit 1
}

stop_one() {
  name=$1
  if ! running "$name"; then echo "$name not running"; rm -f "$RUN/$name.pid"; return 0; fi
  pid=$(cat "$RUN/$name.pid")
  # tsx forwards the signal to its node child; the witness drains admitted executions before exiting.
  kill -TERM "$pid"
  i=0
  while kill -0 "$pid" 2>/dev/null && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
  if kill -0 "$pid" 2>/dev/null; then echo "$name (pid $pid) still running after 30 s; not killed - look at it"; return 1; fi
  rm -f "$RUN/$name.pid"
  [ "$name" = tunnel ] && rm -f "$RUN/tunnel.url"
  echo "$name stopped"
}

case "${1:-} ${2:-}" in
  "start witness") start_node witness live/dev-local/witness.ts ;;
  "start worker") start_node worker agents/worker-service/src/main.ts ;;
  "start tunnel") start_tunnel ;;
  "stop witness" | "stop worker" | "stop tunnel") stop_one "$2" ;;
  "stop all") stop_one worker; stop_one tunnel; stop_one witness ;;
  "status "*)
    for n in witness worker tunnel; do
      if running "$n"; then echo "$n: running (pid $(cat "$RUN/$n.pid"))"; else echo "$n: stopped"; fi
    done
    [ -f "$RUN/tunnel.url" ] && echo "tunnel url: $(cat "$RUN/tunnel.url")"
    true ;;
  *) echo "usage: $0 start witness|tunnel|worker | stop witness|tunnel|worker|all | status"; exit 2 ;;
esac
