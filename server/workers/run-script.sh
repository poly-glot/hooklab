#!/bin/sh
set -e

data_limit_in_kib=458752
heap_limit_in_mib=64
deno_image_library_path=/usr/local/lib
first_to_be_killed=1000
no_writable_storage=/dev/null/none

runs_on_linux() {
  [ -e /proc/self/oom_score_adj ]
}

if runs_on_linux; then
  echo "$first_to_be_killed" > /proc/self/oom_score_adj
  ulimit -d "$data_limit_in_kib"
fi

export DENO_DIR="$no_writable_storage"
export DENO_EMIT_CACHE_MODE=disable
export LD_LIBRARY_PATH="$deno_image_library_path"
export TMPDIR="$no_writable_storage"

exec nice -n 10 deno run \
  --no-config \
  --no-lock \
  --no-npm \
  --no-prompt \
  --no-remote \
  --v8-flags="--max-old-space-size=$heap_limit_in_mib" \
  "$(dirname "$0")/script-process.ts"
