#!/bin/sh
set -e

wrapper="$(dirname "$0")/../run-script.sh"
wrapper_with_refused_settings=$(sed \
  -e 's#> /proc/self/oom_score_adj#> /dev/null/refused#' \
  -e 's#ulimit -d .*data_limit_in_kib"#ulimit -d refused#' \
  "$wrapper")

exec sh -c "$wrapper_with_refused_settings" "$wrapper"
