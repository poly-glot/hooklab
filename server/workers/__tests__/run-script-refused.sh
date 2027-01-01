#!/bin/sh
set -e

wrapper="$(dirname "$0")/../run-script.sh"
wrapper_with_refused_setting=$(sed \
  's#> /proc/self/oom_score_adj#> /dev/null/refused#' "$wrapper")

exec sh -c "$wrapper_with_refused_setting" "$wrapper"
