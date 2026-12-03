# Sourced by run-demo.sh (and by the launcher test). Builds `worker_env`: the complete environment of the worker
# process. Only the lab variables that are actually set and non-empty are passed on, so an empty
# SUBETHA_ZKTLS_DELIVERY_BIN can never hide a configured SUBETHA_ZKTLS_LAB_DIR (or the reverse). No Router
# credential and no funding key is in the list.
worker_env=(PATH="$PATH" HOME="$HOME" SUBETHA_ZKTLS_SRS_DAT="$SUBETHA_ZKTLS_SRS_DAT"
  DELEGATE_WORKER_HOME="$DELEGATE_WORKER_HOME" DELEGATE_HANDOFF_DIR="$DELEGATE_HANDOFF_DIR")
if [ -n "${SUBETHA_ZKTLS_DELIVERY_BIN:-}" ]; then worker_env+=(SUBETHA_ZKTLS_DELIVERY_BIN="$SUBETHA_ZKTLS_DELIVERY_BIN"); fi
if [ -n "${SUBETHA_ZKTLS_LAB_DIR:-}" ]; then worker_env+=(SUBETHA_ZKTLS_LAB_DIR="$SUBETHA_ZKTLS_LAB_DIR"); fi
