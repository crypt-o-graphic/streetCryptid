#!/usr/bin/env bash
# shellcheck shell=bash

# Build profiling for the `eas build --local` pipeline. Source this file; do not execute it.
#
# `eas build --local` is a ~20 minute black box in CI: scripts/eas-local-build-ci.sh discards its
# stdout and stderr because EAS serializes signing credentials into a child-process argv, and
# scripts/test-eas-ci-log-isolation.sh enforces that. So the build cannot be profiled the way a
# build normally is -- by reading its log.
#
# Instead this file collects timings from two sources that never touch EAS output:
#
#   1. Phase marks written by the scripts WE own (scripts/eas-build-pre-install.sh). Exact, and
#      every byte of them is a string this repository wrote.
#   2. A sampler over the process table, for the phases inside EAS that we do not own (prebuild,
#      pod install, Metro, xcodebuild, Gradle).
#
# THE SAMPLER IS THE PART THAT COULD LEAK, so it is safe by construction rather than by filtering:
#
#   * It reads `comm` (the executable name), never `args`. The EAS credential blob lives in a child
#     process's ARGUMENT VECTOR, which is never read here.
#   * Every observed name is mapped through sc_profile_bucket, a closed vocabulary. A name that
#     matches nothing is DROPPED -- there is no default branch that echoes what it saw. So the
#     sample file can only ever contain words that appear literally in this file.
#   * Aggregation is counting. Nothing derived from the process table is ever printed.
#
# scripts/build-report.sh re-validates every record before rendering, so the summary is protected
# even if a producer here were wrong. scripts/test-eas-ci-log-isolation.sh proves both ends by
# running the sampler while a process whose argv carries a credential sentinel is alive.

# How often the sampler looks at the process table. Every duration it reports is a multiple of
# this, so it is a resolution floor, not just a cost knob.
SC_PROFILE_SAMPLE_INTERVAL="${SC_PROFILE_SAMPLE_INTERVAL:-5}"

# Fixed location rather than a variable passed through run_eas_privately: the pre-install hook runs
# as an EAS child, from EAS's own copy of the repository under runner.temp, with an environment we
# only partly control. $HOME is the one thing both sides agree on.
sc_profile_dir() {
  printf '%s' "${SC_BUILD_PROFILE_DIR:-$HOME/.cache/streetcryptid/build-profile}"
}

sc_profile_phase_file() { printf '%s/phases.tsv' "$(sc_profile_dir)"; }
sc_profile_sample_file() { printf '%s/samples.tsv' "$(sc_profile_dir)"; }
sc_profile_meta_file() { printf '%s/meta.tsv' "$(sc_profile_dir)"; }
sc_profile_pid_file() { printf '%s/sampler.pid' "$(sc_profile_dir)"; }

# Phase names reach a PUBLIC job summary, so they are constrained to the same shape the renderer
# will accept. A caller passing anything else is a bug, and is dropped here rather than carried on.
sc_profile_valid_name() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]]
}

sc_profile_reset() {
  local dir
  dir="$(sc_profile_dir)"
  rm -rf -- "$dir"
  mkdir -p -- "$dir"
}

# Record that <phase> took <seconds>. Both fields are validated: the phase against the name shape
# above, the duration as a plain integer. Profiling never fails a build, so every write is
# best-effort.
sc_profile_mark() {
  local phase="$1" seconds="$2" dir

  sc_profile_valid_name "$phase" || return 0
  [[ "$seconds" =~ ^[0-9]{1,9}$ ]] || return 0

  dir="$(sc_profile_dir)"
  mkdir -p -- "$dir" 2>/dev/null || return 0
  printf '%s\t%s\n' "$phase" "$seconds" >> "$(sc_profile_phase_file)" 2>/dev/null || true
}

# A note's value must be an integer or one of a fixed set of outcome tokens, optionally carrying a
# lowercase-hex digest.
#
# This started out as a general "short alphanumeric token" rule, and scripts/test-build-profile-
# isolation.sh rejected it on the first run: a base64 credential IS a short alphanumeric token, so
# that rule would have published one. The vocabulary is closed instead. Adding a new kind of note
# means extending this expression, which is the friction it is here to create.
SC_PROFILE_NOTE_VALUE_RE='^([0-9]{1,12}|(reused|built|skipped|hit|miss)(-[0-9a-f]{6,40})?)$'

# Record a non-timing fact about the run (which native artifacts were reused, sampler bounds).
sc_profile_note() {
  local key="$1" value="$2" dir

  sc_profile_valid_name "$key" || return 0
  [[ "$value" =~ $SC_PROFILE_NOTE_VALUE_RE ]] || return 0

  dir="$(sc_profile_dir)"
  mkdir -p -- "$dir" 2>/dev/null || return 0
  printf '%s\t%s\n' "$key" "$value" >> "$(sc_profile_meta_file)" 2>/dev/null || true
}

# Run a command, recording how long it took under <phase>. The command's own output is untouched:
# this wrapper logs nothing of its own, so a caller that was discarding output stays that way.
sc_profile_run() {
  local phase="$1"
  shift
  local start status=0
  start="$(date +%s)"
  "$@" || status=$?
  sc_profile_mark "$phase" "$(( $(date +%s) - start ))"
  return "$status"
}

# The closed vocabulary. Every branch assigns a literal written here; an unrecognized name clears
# the result and returns non-zero. Nothing reaches the caller that did not come from this list.
#
# It reports through a variable rather than stdout so the sampler does not need a command
# substitution per process. That is not micro-optimization: a fork for each of several hundred
# processes, every few seconds, for twenty minutes would measurably disturb the build this is
# supposed to be measuring.
#
# Linux's `comm` is truncated to 15 characters, so nothing longer is matched there; the JVM-based
# Android toolchain all reports as `java` anyway. macOS reports a full path, hence the ${1##*/}.
sc_profile_bucket() {
  case "${1##*/}" in
    xcodebuild | XCBBuildService | xcbuild) SC_PROFILE_BUCKET='xcodebuild' ;;
    swift-frontend | swiftc | swift-driver) SC_PROFILE_BUCKET='swift' ;;
    clang | clang++ | cc1 | cc1plus | gcc | cc) SC_PROFILE_BUCKET='clang' ;;
    ld | ld64 | ld64.lld | lld | ld.lld | libtool | ar) SC_PROFILE_BUCKET='link' ;;
    cargo) SC_PROFILE_BUCKET='cargo' ;;
    rustc) SC_PROFILE_BUCKET='rustc' ;;
    pod | ruby | xcodeproj) SC_PROFILE_BUCKET='cocoapods' ;;
    java | kotlin-compiler | kotlinc | gradle) SC_PROFILE_BUCKET='gradle' ;;
    node | bun) SC_PROFILE_BUCKET='node' ;;
    hermesc | hermes-compiler) SC_PROFILE_BUCKET='hermes' ;;
    aapt2 | d8 | r8 | zipalign | apksigner | dx) SC_PROFILE_BUCKET='androidtools' ;;
    *)
      SC_PROFILE_BUCKET=''
      return 1
      ;;
  esac
}

# One pass over the process table. Emits, for the current instant:
#
#   c<TAB><bucket>   once per matching PROCESS  -- summed, this is tool CPU-seconds
#   w<TAB><bucket>   once per bucket PRESENT    -- summed, this is tool WALL-seconds
#
# The ratio of the two is how many cores a phase actually kept busy, which is the number that
# answers "would parallel compilation help here".
# Deliberately no associative array for the present-this-instant set: the iOS build job runs these
# scripts on a macOS runner, whose /bin/bash is 3.2 (Apple never shipped a GPLv3 bash), and
# `local -A` is a bash 4 feature that fails there with a syntax error. `sort -u` over a plain
# accumulated string does the same job everywhere.
sc_profile_sample_once() {
  local name seen='' newline=$'\n'

  while IFS= read -r name; do
    sc_profile_bucket "$name" || continue
    printf 'c\t%s\n' "$SC_PROFILE_BUCKET"
    seen="$seen$SC_PROFILE_BUCKET$newline"
  done < <(ps -Ao comm= 2>/dev/null || true)

  [[ -n "$seen" ]] || return 0
  printf '%s' "$seen" | sort -u | while IFS= read -r name; do
    printf 'w\t%s\n' "$name"
  done
}

# Start sampling in the background. Never fails the caller: a profiler that can break a release
# build is worse than no profiler.
sc_profile_sampler_start() {
  local dir
  dir="$(sc_profile_dir)"
  mkdir -p -- "$dir" 2>/dev/null || return 0

  sc_profile_note 'sampler_interval_s' "$SC_PROFILE_SAMPLE_INTERVAL"
  sc_profile_note 'sampler_started_at' "$(date +%s)"

  (
    while :; do
      sc_profile_sample_once >> "$(sc_profile_sample_file)" 2>/dev/null || true
      sleep "$SC_PROFILE_SAMPLE_INTERVAL"
    done
  ) &

  printf '%s\n' "$!" > "$(sc_profile_pid_file)" 2>/dev/null || true
  return 0
}

# Harvest `cargo build --timings`, which is cargo's own profiler and knows things sampling never
# can: the cost of each crate, and the shape of the dependency graph that serializes them.
#
# The HTML itself is read and discarded, never copied anywhere that gets published: it is raw tool
# output, and scripts/build-report.sh explains why only validated rows leave this machine. The
# parser reduces it to one row per crate, which is the same information.
sc_profile_collect_cargo_timings() {
  local timings="${CARGO_TARGET_DIR:-}/cargo-timings/cargo-timing.html"
  local dir
  dir="$(sc_profile_dir)"

  [[ -f "$timings" ]] || return 0
  mkdir -p -- "$dir" 2> /dev/null || return 0

  command -v node > /dev/null 2>&1 || return 0
  node "$(sc_profile_repo_root)/scripts/parse-cargo-timings.mjs" "$timings" \
    >> "$dir/crates.tsv" 2> /dev/null || true
  return 0
}

sc_profile_repo_root() {
  printf '%s' "${SC_PROFILE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
}

sc_profile_sampler_stop() {
  local pidfile pid
  pidfile="$(sc_profile_pid_file)"
  [[ -s "$pidfile" ]] || return 0

  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [[ "$pid" =~ ^[0-9]+$ ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -f -- "$pidfile" 2>/dev/null || true
  sc_profile_note 'sampler_stopped_at' "$(date +%s)"
  return 0
}

# A runner that dies cannot report on itself. Every Android store build since the SDK 58 merge
# (2026-10-29) ended in "The runner has received a shutdown signal" 10-32 minutes into
# `eas build --local`, with nothing in the log between the step starting and the kill, and the
# profile above is published by a later step that a dead runner never reaches. So this one prints
# straight into the build step's own log, which GitHub streams while the step runs: whatever the
# runner ran out of, the last lines before the kill say so.
#
# Numbers only, read from /proc/meminfo and `df`, never from the process table: the output cannot
# carry anything EAS wrote. Linux only (the macOS iOS runner has no /proc), and it never fails the
# caller.
SC_RESOURCE_INTERVAL="${SC_RESOURCE_INTERVAL:-30}"

sc_resource_line() {
  local mem_avail swap_total swap_free root_avail mnt_avail='-' load
  mem_avail="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null)"
  swap_total="$(awk '/^SwapTotal:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null)"
  swap_free="$(awk '/^SwapFree:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null)"
  root_avail="$(df -Pk / 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }')"
  if mountpoint -q /mnt 2>/dev/null; then
    mnt_avail="$(df -Pk /mnt 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }')"
  fi
  load="$(awk '{ print $1 }' /proc/loadavg 2>/dev/null)"
  printf 'resources: mem_avail_mb=%s swap_used_mb=%s disk_root_avail_mb=%s disk_mnt_avail_mb=%s load1=%s\n' \
    "${mem_avail:--}" "$(( ${swap_total:-0} - ${swap_free:-0} ))" "${root_avail:--}" "$mnt_avail" "${load:--}"
}

# --- Why a build stopped -------------------------------------------------------
#
# A failed `eas build --local` says only that it failed: its output is withheld, for the reason at
# the top of this file. On 2026-12-01 four Android builds in a row died that way, and the task log
# could not even say which task failed, because the Gradle daemon looked killed rather than failed
# (several tasks started and none of them ever finished). So after a failure the runner is asked
# the questions that tell those apart -- did the kernel kill something for memory, did the Gradle
# JVM run out of heap, did a JVM crash, which task threw -- and only the ANSWERS are kept.
#
# Same rules as the sampler. Logs are read with fixed patterns and never copied: each pattern that
# matches contributes a word written in this file. Process names go through sc_profile_bucket. The
# one value taken from a log, a failed task's path, must match the same shape the renderer holds
# Gradle task paths to. Everything is best-effort and returns 0.

# Every word sc_failure_collect can record. The renderer re-checks against this.
SC_FAILURE_VALUE_RE='^([0-9]{1,6}|heap-exhausted|java-oom|metaspace|node-heap-oom|ninja-stopped|implicit-dependency|dependency-resolution|dependency-not-found|no-matching-variant|no-matching-version|repository-status|repository-unreachable|network-timeout|tls-handshake|artifact-transform|configuration-mutated|configuration-cache|file-not-found|corrupt-archive|lock-timeout|disk-full|delete-failed|null-pointer|illegal-state|concurrent-modification|class-not-found|no-such-method|jdk-mismatch|duplicate-class|lint-errors|xcodebuild|swift|clang|link|cargo|rustc|cocoapods|gradle|node|hermes|androidtools|other)$'

# What a Gradle failure looks like in the daemon's log, as <fixed string>|<word>. Only whether each
# string appears is read; the word is what is recorded. A string can appear in a build that went on
# to pass (a warning, a retried download), so these say what the log CONTAINED, and the task's
# exception classes (gradle-causes.tsv) say what actually threw.
SC_FAILURE_GRADLE_SIGNALS='without declaring an explicit or implicit dependency|implicit-dependency
Could not resolve all|dependency-resolution
Could not resolve |dependency-resolution
Could not find any version that matches|no-matching-version
Could not find any matches for|no-matching-version
No matching variant of|no-matching-variant
ModuleVersionNotFoundException|dependency-not-found
Received status code|repository-status
Could not GET |repository-status
Could not HEAD |repository-status
UnknownHostException|repository-unreachable
java.net.ConnectException|repository-unreachable
NoRouteToHostException|repository-unreachable
SocketTimeoutException|network-timeout
Read timed out|network-timeout
Connect timed out|network-timeout
SSLHandshakeException|tls-handshake
Failed to transform|artifact-transform
Could not isolate value|artifact-transform
after it has been resolved|configuration-mutated
Cannot change dependencies of dependency configuration|configuration-mutated
Cannot change attributes of dependency configuration|configuration-mutated
Configuration cache problems found|configuration-cache
FileNotFoundException|file-not-found
NoSuchFileException|file-not-found
ZipException|corrupt-archive
zip END header not found|corrupt-archive
Timeout waiting to lock|lock-timeout
No space left on device|disk-full
Unable to delete directory|delete-failed
Unable to delete file|delete-failed
java.lang.NullPointerException|null-pointer
java.lang.IllegalStateException|illegal-state
ConcurrentModificationException|concurrent-modification
ClassNotFoundException|class-not-found
NoClassDefFoundError|class-not-found
NoSuchMethodError|no-such-method
Unsupported class file major version|jdk-mismatch
Duplicate class |duplicate-class
Lint found errors|lint-errors'

# An exception class the Gradle profiler named (gradle-causes.tsv), held to the same rule as the
# init script: a runtime's or build tool's package, lowercase package segments of at most 24
# characters, a class of at most 48, at most three nested classes, 200 characters in all.
# Everything else the profiler writes as `other`.
# shellcheck disable=SC2034 # read by scripts/build-report.sh
SC_FAILURE_CLASS_RE='^(java|javax|jdk|sun|kotlin|kotlinx|groovy|org\.gradle|org\.jetbrains\.kotlin|org\.apache|com\.android|com\.google\.common|com\.facebook\.react)(\.[a-z][a-z0-9_]{0,23}){0,10}\.[A-Z][A-Za-z0-9_]{0,47}(\$[A-Za-z0-9_]{1,48}){0,3}$'

sc_failure_file() { printf '%s/failure.tsv' "$(sc_profile_dir)"; }
sc_failure_tasks_file() { printf '%s/gradle-failed.tsv' "$(sc_profile_dir)"; }
sc_failure_marker() { printf '%s/build-start.marker' "$(sc_profile_dir)"; }

# A Gradle task path, held to the renderer's shape: up to eight `:segment`s, each an identifier of
# at most 40 characters with an optional bracketed ABI. Far too tight for a credential blob.
sc_profile_task_path_ok() {
  [[ "$1" =~ ^(:[A-Za-z][A-Za-z0-9_.-]{0,39}(\[[A-Za-z0-9_-]{1,20}\])?){1,8}$ ]]
}

# The kernel's running count of OOM kills. A number, from a file that holds only numbers.
sc_failure_oom_count() {
  awk '$1 == "oom_kill" { print $2 }' /proc/vmstat 2> /dev/null || true
}

# Call before the build: everything sc_failure_collect looks at is judged against this moment.
sc_failure_begin() {
  local dir count
  dir="$(sc_profile_dir)"
  mkdir -p -- "$dir" 2> /dev/null || return 0
  : > "$(sc_failure_marker)" 2> /dev/null || true
  count="$(sc_failure_oom_count)"
  if [[ "$count" =~ ^[0-9]{1,12}$ ]]; then
    sc_profile_note 'oom_kill_baseline' "$count"
  fi
  return 0
}

sc_failure_record() {
  local key="$1" value="$2"
  sc_profile_valid_name "$key" || return 0
  [[ "$value" =~ $SC_FAILURE_VALUE_RE ]] || return 0
  printf '%s\t%s\n' "$key" "$value" >> "$(sc_failure_file)" 2> /dev/null || true
  printf 'build stopped: %s=%s\n' "$key" "$value" >&2
}

# Call after a failed build. Prints what it found to stderr (the failed step's own log, which is
# where anyone looks first) and leaves it for scripts/build-report.sh.
sc_failure_collect() {
  local dir marker baseline now name logs log_count crashes task found=0
  dir="$(sc_profile_dir)"
  marker="$(sc_failure_marker)"
  [[ -d "$dir" && -f "$marker" ]] || return 0
  rm -f -- "$(sc_failure_file)" "$(sc_failure_tasks_file)" 2> /dev/null || true

  # 1. The kernel. The counter says HOW MANY; the ring buffer says WHO, as a bucket. A runner is a
  # fresh VM per job, so every kill in its ring buffer belongs to this job.
  now="$(sc_failure_oom_count)"
  baseline=''
  if [[ -f "$(sc_profile_meta_file)" ]]; then
    while IFS=$'\t' read -r name task; do
      if [[ "$name" == 'oom_kill_baseline' ]]; then
        baseline="$task"
      fi
    done < "$(sc_profile_meta_file)"
  fi
  if [[ "$now" =~ ^[0-9]{1,12}$ && "$baseline" =~ ^[0-9]{1,12}$ ]]; then
    sc_failure_record 'kernel_oom_kills' "$((now - baseline))"
    ((now > baseline)) && found=1
  fi
  while IFS= read -r name; do
    if sc_profile_bucket "$name"; then
      sc_failure_record 'oom_killed' "$SC_PROFILE_BUCKET"
    else
      sc_failure_record 'oom_killed' 'other'
    fi
    found=1
  done < <(
    sudo -n dmesg 2> /dev/null |
      grep -oE 'Killed process [0-9]+ \([^)]{1,64}\)' |
      sed -E 's/^Killed process [0-9]+ \((.*)\)$/\1/' |
      sort -u
  )

  # 2. The Gradle daemon's own logs, from this build only. Read with grep -q and fixed strings:
  # what is in them is never printed, only whether each known failure is there.
  logs="$(find "${GRADLE_USER_HOME:-$HOME/.gradle}/daemon" -type f -name 'daemon-*.out.log' \
    -newer "$marker" 2> /dev/null || true)"
  log_count=0
  if [[ -n "$logs" ]]; then
    log_count="$(printf '%s\n' "$logs" | wc -l | tr -d ' ')"
  fi
  sc_failure_record 'gradle_daemon_logs' "$log_count"
  if [[ -n "$logs" ]]; then
    sc_failure_grep "$logs" 'Expiring Daemon because JVM heap space is exhausted' 'heap-exhausted' &&
      found=1
    sc_failure_grep "$logs" 'java.lang.OutOfMemoryError' 'java-oom' && found=1
    sc_failure_grep "$logs" 'OutOfMemoryError: Metaspace' 'metaspace' && found=1
    sc_failure_grep "$logs" 'JavaScript heap out of memory' 'node-heap-oom' && found=1
    sc_failure_grep "$logs" 'ninja: build stopped' 'ninja-stopped' && found=1
    # Kinds of failure, each recorded once however many strings name it.
    local needle word seen=' '
    while IFS='|' read -r needle word; do
      [[ -n "$needle" && "$seen" != *" $word "* ]] || continue
      if sc_failure_grep "$logs" "$needle" "$word"; then
        seen+="$word "
        found=1
      fi
    done <<< "$SC_FAILURE_GRADLE_SIGNALS"

    # The one value copied out of a log, so it is shape-checked twice (here and in the renderer).
    while IFS= read -r task; do
      sc_profile_task_path_ok "$task" || continue
      printf '%s\n' "$task" >> "$(sc_failure_tasks_file)" 2> /dev/null || true
      printf 'build stopped: failed_task=%s\n' "$task" >&2
      found=1
    done < <(
      printf '%s\n' "$logs" | while IFS= read -r log; do
        grep -ohE "Execution failed for task '[^']{1,200}'" "$log" 2> /dev/null
      done | sed -E "s/^Execution failed for task '(.*)'$/\\1/" | sort -u | awk 'NR <= 5'
    )
  fi

  # 3. A JVM that crashed writes hs_err_pid<N>.log into its working directory.
  crashes="$(find "${GRADLE_USER_HOME:-$HOME/.gradle}" "${TMPDIR:-/tmp}" \
    ${EAS_LOCAL_BUILD_WORKINGDIR:+"$EAS_LOCAL_BUILD_WORKINGDIR"} -maxdepth 8 -type f \
    -name 'hs_err_pid*.log' -newer "$marker" 2> /dev/null | wc -l | tr -d ' ' || true)"
  if [[ "$crashes" =~ ^[0-9]+$ ]]; then
    sc_failure_record 'jvm_crash_logs' "$crashes"
    ((crashes > 0)) && found=1
  fi

  if ((found == 0)); then
    printf 'build stopped: no OOM kill, JVM crash, Gradle memory error or failed task was found\n' >&2
  fi
  return 0
}

# Whether any of the newline-separated files contains <fixed string>; records <word> if so.
sc_failure_grep() {
  local logs="$1" needle="$2" word="$3" log
  while IFS= read -r log; do
    if grep -qF -- "$needle" "$log" 2> /dev/null; then
      sc_failure_record 'gradle_signal' "$word"
      return 0
    fi
  done <<< "$logs"
  return 1
}

sc_resource_monitor_start() {
  [[ -r /proc/meminfo ]] || return 0
  (
    while :; do
      sc_resource_line >&2 || true
      sleep "$SC_RESOURCE_INTERVAL"
    done
  ) &
  SC_RESOURCE_MONITOR_PID=$!
  return 0
}

sc_resource_monitor_stop() {
  if [[ "${SC_RESOURCE_MONITOR_PID:-}" =~ ^[0-9]+$ ]]; then
    kill "$SC_RESOURCE_MONITOR_PID" 2>/dev/null || true
    wait "$SC_RESOURCE_MONITOR_PID" 2>/dev/null || true
  fi
  SC_RESOURCE_MONITOR_PID=''
  return 0
}
