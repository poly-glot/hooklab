#!/bin/sh
set -e

heap_limit_in_mib=64
first_to_be_killed=1000
no_writable_storage=/dev/null/none

echo "$first_to_be_killed" > /proc/self/oom_score_adj || true

export DENO_DIR="$no_writable_storage"
export DENO_EMIT_CACHE_MODE=disable
export LD_LIBRARY_PATH="$DENO_LIBRARY_PATH"
export TMPDIR="$no_writable_storage"

exec nice -n 10 deno run \
  --no-config \
  --no-lock \
  --no-npm \
  --no-prompt \
  --no-remote \
  --v8-flags="--max-old-space-size=$heap_limit_in_mib" \
  "$(dirname "$0")/script-process.ts"
