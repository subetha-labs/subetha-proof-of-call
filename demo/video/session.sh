# Shell setup for recording the demo video. Source it once in each terminal, OFF camera (bash or zsh):
#
#   source demo/video/session.sh requester <run dir> <env file> [<overrides file>]     # left terminal
#   source demo/video/session.sh worker    <run dir> <env file>     # right terminal
#
# <env file> is the private file that exports the demo variables (see demo/README.md). It is read, never printed.
#   requester: the whole file is loaded.
#   worker:    ONLY the zkTLS lab variables are taken from it; the Router credentials and the funding key are not.
#              Use a fresh terminal: variables it already holds are not removed. The worker PROCESS is started with
#              `env -i` in any case and receives PATH, HOME, its home, the hand-off directory and the lab variables.
#
# It defines the commands typed on camera and a short prompt:
#   requester …   the requester tool (the same entry point as `npm run requester --`)
#   worker …      the worker tool, started with an EMPTY environment except the lab variables, exactly as
#                 demo/run-demo.sh starts it
#   brief         compact view of a command's JSON output (demo/video/brief.mjs)
#   $NET, $USDC   Base Sepolia and its test USDC contract (public constants), to keep the mandate command short
#
# Both terminals must be given the same <run dir>; use a new one for every take.

_poc_role="${1:-}"
_poc_run="${2:-}"
_poc_env="${3:-}"
if { [ "$_poc_role" != "requester" ] && [ "$_poc_role" != "worker" ]; } || [ -z "$_poc_run" ] || [ ! -r "$_poc_env" ]; then
  echo "usage: source demo/video/session.sh requester|worker <run dir> <env file>" >&2
  return 2
fi
_poc_repo="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)"
_poc_env="$(cd "$(dirname "$_poc_env")" && pwd)/$(basename "$_poc_env")"
cd "$_poc_repo" || return 1
mkdir -p "$_poc_run" && chmod 700 "$_poc_run"
_poc_run="$(cd "$_poc_run" && pwd)"

export AGENT_HANDOFF_DIR="$_poc_run/handoff"
brief() { node "$_poc_repo/demo/video/brief.mjs"; }

if [ "$_poc_role" = "requester" ]; then
  # shellcheck disable=SC1090
  . "$_poc_env"
  # Optional 4th argument: a second file sourced after the first, to point the demo at another API
  # (DEMO_PROFILE, DEMO_API_HOST, DEMO_API_PATH, DEMO_UPSTREAM_PAY_TO).
  # shellcheck disable=SC1090
  if [ -n "${4:-}" ]; then . "$4" || return 1; fi
  export AGENT_REQUESTER_HOME="$_poc_run/requester"
  export NET="eip155:84532"
  export USDC="0x036CbD53842c5426634e7929541eC2318f3dCF7e"
  requester() { npx tsx "$_poc_repo/agents/requester/src/cli.ts" "$@"; }
  # BaseScan links of a call's two payments, read from its saved verdict: `txlinks 1`. For the browser scene.
  txlinks() {
    jq -r '.router | (.inboundTxRef, .outboundTxRef) | select(. != null) | "https://sepolia.basescan.org/tx/" + .' \
      "$AGENT_REQUESTER_HOME/calls/${1:-1}/verdict.json"
  }
else
  # Take the three lab variables out of the env file in a subshell; nothing else reaches this terminal.
  # shellcheck disable=SC1090
  eval "$( (. "$_poc_env" >/dev/null 2>&1
    for _n in SUBETHA_ZKTLS_SRS_DAT SUBETHA_ZKTLS_LAB_DIR SUBETHA_ZKTLS_DELIVERY_BIN; do
      eval "_v=\${$_n:-}"
      if [ -n "$_v" ]; then printf 'export %s=%q\n' "$_n" "$_v"; fi
    done) )"
  export AGENT_WORKER_HOME="$_poc_run/worker"
  worker() {
    # shellcheck source=demo/worker-env.sh
    . "$_poc_repo/demo/worker-env.sh"
    env -i "${worker_env[@]}" npx tsx "$_poc_repo/agents/worker/src/cli.ts" "$@"
  }
fi

PS1="${_poc_role} \$ "
PROMPT="${_poc_role} \$ "
clear
