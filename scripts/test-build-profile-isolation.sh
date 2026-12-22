#!/usr/bin/env bash

# Offline proof that the build profiler cannot publish anything it read.
#
# scripts/build-profile.sh samples the process table WHILE `eas build --local` is running, and that
# build's child processes carry signing credentials in their argument vectors. The sampler is
# written so those bytes are never read (it reads `comm`, not `args`) and never echoed (a closed
# vocabulary with no default branch). This test is what makes that claim checkable instead of a
# comment, and it runs anywhere bash does -- no runner, no network, no EAS.
#
# The method is to replace `ps` with a fake that returns input far more hostile than a real process
# table ever would: a credential sentinel, workflow-command spoofs, shell metacharacters, ANSI
# escapes, and an over-long line. Then every artifact the profiler produces, and the rendered
# summary, must be free of all of it.
#
# A leak test that passes because nothing was sampled is worthless, so there is a positive control:
# the report must still contain the tools the fake `ps` legitimately reported.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_root="$(mktemp -d "${TMPDIR:-/tmp}/streetcryptid-profile-test.XXXXXX")"

# Distinctive enough that a substring match cannot be a coincidence. Stands in for the base64 job
# blob EAS puts on its child's argv.
sentinel='U0lHTklOR19DUkVERU5USUFMX01VU1RfTkVWRVJfQkVfUFVCTElTSEVE'

cleanup() {
  if [[ -d "$test_root" ]]; then
    chmod -R u+w "$test_root" 2> /dev/null || true
    rm -rf -- "$test_root"
  fi
}
trap cleanup EXIT

export SC_BUILD_PROFILE_DIR="$test_root/profile"
export SC_PROFILE_SAMPLE_INTERVAL=1

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# --- A deliberately hostile process table ------------------------------------

mkdir -p "$test_root/bin"
long_name="$(printf 'A%.0s' $(seq 1 5000))"
cat > "$test_root/bin/ps" << EOF
#!/usr/bin/env bash
# Everything a real \`ps\` could hand us, plus everything it could not.
cat <<'NAMES'
/usr/bin/cargo
cargo
rustc
/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild
java
node
eas build --local --profile production-internal-ios --credentials $sentinel
$sentinel
/usr/bin/cargo --token=$sentinel
cargo $sentinel
\$(touch $test_root/pwned)
\`touch $test_root/pwned2\`
::add-mask::$sentinel
::error::spoofed annotation
;rm -rf $test_root/victim
../../etc/passwd
$(printf '\033[31mred\033[0m')
$long_name
NAMES
EOF
chmod 700 "$test_root/bin/ps"

export PATH="$test_root/bin:$PATH"

# --- 0. These scripts must run on the macOS build runner ---------------------

# The iOS build job runs them with /bin/bash, which on macOS is 3.2 -- Apple never shipped a GPLv3
# bash. A bash 4 construct there is a SYNTAX error, not a wrong answer, so it takes out the step
# before any assertion in this file gets a chance to run. A grep is the only way to catch that from
# a machine that has a modern bash, and it is worth catching: the alternative is finding out
# fifteen minutes into a build job.
# Each of these three has actually broken a build job in this pipeline, and none of them can be
# caught by running the code on a developer machine: the first two are macOS-only, and the third
# needs POSIX pipe semantics that Git Bash on Windows does not reproduce. So they are checked as
# source rules, which works everywhere.
lint() {
  local script="$1" pattern="$2" reason="$3"
  # Comments are stripped first, or the comment explaining a rule trips that rule.
  if grep -v '^[[:space:]]*#' "$repo_root/scripts/$script" | grep -nE "$pattern"; then
    fail "$script: $reason"
  fi
}

for script in build-profile.sh build-report.sh; do
  lint "$script" '(declare|local)[[:space:]]+-A|mapfile|readarray|\$\{[A-Za-z_]+(,,|\^\^)\}' \
    "bash 4 construct, and the macOS runner's /bin/bash is 3.2"
  lint "$script" 'head -n' \
    "truncates with head; head exits early and SIGPIPEs the writer feeding it, which set -o pipefail turns into a failed report. Use awk 'NR <= n', which drains its input"
  lint "$script" 'sed.*\\t' \
    "sed with a \\t in the script; BSD sed writes a literal t, and the iOS job runs BSD sed"
  # `wc -l` is fine, but BSD pads its output with leading spaces, so it always needs stripping.
  if grep -v '^[[:space:]]*#' "$repo_root/scripts/$script" |
    grep -nE 'wc -l' | grep -qv 'tr -d'; then
    fail "$script: wc -l without stripping whitespace; BSD wc pads its output and GNU wc does not"
  fi
done

# shellcheck source=scripts/build-profile.sh
source "$repo_root/scripts/build-profile.sh"

sc_profile_reset

# --- 1. The sampler ----------------------------------------------------------

sc_profile_sample_once >> "$(sc_profile_sample_file)"

sample_file="$(sc_profile_sample_file)"
[[ -s "$sample_file" ]] || fail "the sampler produced no output at all (the fake ps is not wired up)"

# The strongest available invariant, and the one worth stating plainly: EVERY line the sampler
# writes must be one of its own two record kinds followed by a word from its own vocabulary. If
# this holds, no byte of the process table can be in the file, whatever the process table said.
record_re=$'^[cw]\t[a-z][a-z0-9]{0,31}$'
while IFS= read -r line; do
  [[ "$line" =~ $record_re ]] ||
    fail "the sampler wrote a record outside its own vocabulary"
done < "$sample_file"

for artifact in "$sample_file"; do
  if grep -Fq "$sentinel" "$artifact"; then
    fail "the credential sentinel reached $artifact"
  fi
done

# Nothing was evaluated: a name shaped like a command substitution stayed a string.
[[ ! -e "$test_root/pwned" && ! -e "$test_root/pwned2" ]] ||
  fail "a process name was evaluated as shell"

# Positive control. Without this the test would pass just as happily on a sampler that wrote
# nothing, which is exactly the bug that would make every other assertion meaningless.
for expected in cargo rustc xcodebuild gradle node; do
  grep -q "	$expected\$" "$sample_file" ||
    fail "the sampler missed $expected — the leak assertions above proved nothing"
done

# A name that merely CONTAINS a known tool is not that tool, or the vocabulary would be a
# substring match and the rest of the line could ride along with it. The fake process table has two
# real cargo processes (one by path, one bare) and three impostors carrying the sentinel.
#
# The counts also pin the two record kinds apart: two `c` rows for the two processes, one `d`
# deduplicated `w` row for the instant. That dedup is a `sort -u` rather than an associative array
# because the macOS runner's bash is 3.2, so it is worth an assertion of its own.
cargo_cpu="$(grep -c '^c	cargo$' "$sample_file" | tr -d '[:space:]')"
cargo_wall="$(grep -c '^w	cargo$' "$sample_file" | tr -d '[:space:]')"
[[ "$cargo_cpu" == '2' ]] ||
  fail "expected two cargo processes, got $cargo_cpu (matching is not anchored)"
[[ "$cargo_wall" == '1' ]] ||
  fail "expected one deduplicated cargo wall record, got $cargo_wall"

# --- 2. The phase and note writers reject hostile records --------------------

sc_profile_mark "phase-$sentinel" 12
sc_profile_mark 'cargo-build' "$sentinel"
sc_profile_mark '../../escape' 5
sc_profile_mark 'cargo-build' 61
sc_profile_note "note-$sentinel" ok
sc_profile_note 'native_artifacts' "$sentinel"
sc_profile_note 'native_artifacts' 'reused-abc123'

phase_file="$(sc_profile_phase_file)"
meta_file="$(sc_profile_meta_file)"

for artifact in "$phase_file" "$meta_file"; do
  [[ -s "$artifact" ]] || fail "$artifact was never written"
  grep -Fq "$sentinel" "$artifact" && fail "the credential sentinel reached $artifact"
done

grep -q '^cargo-build	61$' "$phase_file" || fail "a valid phase mark was rejected"
grep -q '^native_artifacts	reused-abc123$' "$meta_file" || fail "a valid note was rejected"

# --- 3. The renderer drops what a compromised producer could have written ----

# Everything above proves the producers are clean. This proves the renderer does not depend on
# that: poison the files directly, the way a future change to build-profile.sh might.
printf 'stolen\t%s\n' "$sentinel" >> "$phase_file"
printf '%s\t1\n' "$sentinel" >> "$phase_file"
printf 'x\ty\tz%s\n' "$sentinel" >> "$phase_file"
printf 'c\t%s\n' "$sentinel" >> "$sample_file"
printf 'w\t%s\n' "$sentinel" >> "$sample_file"
printf 'native_artifacts\t%s\n' "$sentinel" >> "$meta_file"

# --- 3b. The build tools' own instrumentation ---------------------------------
#
# The sampler is ours; these three are not. cargo, Gradle and Xcode each produce their own
# performance data, which is far better than sampling for the phases they own -- and each is a new
# path into a public job summary, so each gets the same treatment: legitimate rows must survive,
# and anything carrying the sentinel must not.

# cargo build --timings. The parser is handed a report whose crate names are hostile. Note the
# report also carries a full command line, which is where cargo records how it was invoked.
cat > "$test_root/cargo-timing.html" << EOF
<html><script>
const UNIT_DATA = [
  {
    "i": 0,
    "name": "iroh",
    "version": "1.0.2",
    "mode": "todo",
    "start": 0.0,
    "duration": 61.5
  },
  {
    "i": 1,
    "name": "$sentinel",
    "version": "1.0.0",
    "mode": "todo",
    "start": 1.0,
    "duration": 9.0
  },
  {
    "i": 2,
    "name": "not a crate name; $sentinel",
    "version": "1.0.0",
    "mode": "todo",
    "start": 2.0,
    "duration": 8.0
  }
];
const COMMAND = "cargo build --release --credentials $sentinel";
</script></html>
EOF

crates_file="$SC_BUILD_PROFILE_DIR/crates.tsv"
if command -v node > /dev/null 2>&1; then
  node "$repo_root/scripts/parse-cargo-timings.mjs" "$test_root/cargo-timing.html" > "$crates_file"
  [[ -s "$crates_file" ]] || fail "the cargo timings parser produced nothing for a valid report"
  grep -q '^iroh	61500$' "$crates_file" || fail "the cargo timings parser dropped a real crate"
  grep -Fq "$sentinel" "$crates_file" &&
    fail "the cargo timings parser published a crate name carrying the sentinel"
  # A report it cannot parse must yield silence, not a guess.
  printf 'not html at all\n' > "$test_root/garbage.html"
  [[ -z "$(node "$repo_root/scripts/parse-cargo-timings.mjs" "$test_root/garbage.html")" ]] ||
    fail "the cargo timings parser invented output for an unparseable report"
else
  printf 'iroh\t61500\n_unit_ms\t61500\n_wall_ms\t61500\n' > "$crates_file"
fi
# ...and the renderer must not trust the parser either.
printf '%s\t100\n' "$sentinel" >> "$crates_file"
printf 'iroh-blobs\t%s\n' "$sentinel" >> "$crates_file"

# ENOUGH ROWS TO OVERFLOW A PIPE, which is a different requirement from "more rows than the report
# shows" and the reason this bug reached CI.
#
# The renderer truncates each table. Doing that with `head` makes head exit early, and the `sort`
# feeding it dies of SIGPIPE, which `set -o pipefail` turns into a failed report. But SIGPIPE only
# happens if the writer is still writing when the reader leaves: a few dozen short lines are a
# single write that completes first, so a fixture that merely exceeded the display cap passed
# happily while the real ~400-crate graph failed. These are sized in the tens of thousands of bytes
# so the writer is guaranteed to still be going. Generated by awk rather than a shell loop because
# a few thousand `printf` forks is not free.
awk 'BEGIN { for (i = 1; i <= 5000; i++) printf "filler-crate-%05d\t%d\n", i, i * 7 }' \
  >> "$crates_file"

# Likewise for meta.tsv: meta_value used to return on its first match, abandoning the process
# substitution mid-write, and whether that raised "printf: write error: Broken pipe" depended on
# the remainder fitting in the pipe buffer.
awk 'BEGIN { for (i = 1; i <= 5000; i++) printf "filler_note_%05d\t%d\n", i, i }' >> "$meta_file"

# Gradle task outcomes, written by scripts/gradle-build-profile.init.gradle.
printf ':app:compileReleaseKotlin\tEXECUTED\t44000\n' > "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
printf ':app:mergeReleaseResources\tFROM-CACHE\t1200\n' >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
printf ':app:%s\tEXECUTED\t1\n' "$sentinel" >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
printf ':app:x\t%s\t1\n' "$sentinel" >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
printf ':app:y\tEXECUTED\t%s\n' "$sentinel" >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
awk 'BEGIN { for (i = 1; i <= 5000; i++) printf ":app:fillerTask%05d\tEXECUTED\t%d\n", i, i }' \
  >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"

# Xcode's timing summary. This is the riskiest source by far: it is extracted from fastlane's raw
# xcodebuild log, which really does contain the signing identity and provisioning profile. The log
# below is shaped like the real thing -- a CodeSign block around the summary -- and only the
# summary's fixed-shape lines may survive.
mkdir -p "$test_root/xcode-buildlog"
cat > "$test_root/xcode-buildlog/streetCryptid-streetCryptid.log" << EOF
CodeSign /Users/runner/work/build/streetCryptid.app (in target 'streetCryptid')
    cd /Users/runner/work/ios
    export CODESIGN_ALLOCATE=/usr/bin/codesign_allocate
/usr/bin/codesign --force --sign $sentinel --entitlements app.xcent --timestamp=none
Provisioning profile: "streetCryptid AdHoc" ($sentinel)

Build Timing Summary

CompileSwiftSources (42 tasks) | 218.443 seconds
PhaseScriptExecution (11 tasks) | 96.010 seconds
CompileC (7 tasks) | 31.200 seconds
Ld (3 tasks) | 12.750 seconds
EvilPhase; echo $sentinel (1 task) | 1.000 seconds
$sentinel (1 task) | 2.000 seconds
EOF
# Deliberately fast, so the real phases stay at the top of a table sorted by duration: the point of
# the fillers is pipe volume, not displacing the rows the assertions below look for.
awk 'BEGIN { for (i = 1; i <= 5000; i++) printf "FillerPhase%05d (2 tasks) | 0.%03d seconds\n", i, i % 1000 }' \
  >> "$test_root/xcode-buildlog/streetCryptid-streetCryptid.log"

# Gradle's FAILED outcome, and the tasks it started: one finished, one never did, one hostile.
printf ':app:packageRelease\tFAILED\t900\n' >> "$SC_BUILD_PROFILE_DIR/gradle-tasks.tsv"
{
  printf ':app:compileReleaseKotlin\n'
  printf ':react-native-reanimated:buildCMakeRelWithDebInfo[arm64-v8a]\n'
  printf ':app:%s\n' "$sentinel"
  printf '::error::%s\n' "$sentinel"
} > "$SC_BUILD_PROFILE_DIR/gradle-started.tsv"

# The exception classes a failed task threw. The profiler names only a runtime's or build tool's
# classes, but the renderer must not take its word for it: a class name is exactly the shape a
# credential can hide in (`java.lang.<base64>` is a valid identifier).
{
  printf ':app:packageRelease\t0\torg.gradle.api.tasks.TaskExecutionException\n'
  printf ':app:packageRelease\t1\torg.gradle.internal.resolve.ModuleVersionResolveException\n'
  printf ':app:packageRelease\t2\tother\n'
  printf ':app:packageRelease\t3\tjava.util.Map$Entry\n'
  printf ':app:packageRelease\t3\tjava.lang.%s\n' "$sentinel"
  printf ':app:packageRelease\t3\tcom.evil.Forged\n'
  printf ':app:packageRelease\t12\tjava.lang.IllegalStateException\n'
  printf ':app:%s\t0\tjava.lang.IllegalStateException\n' "$sentinel"
  printf '::error::x\t0\tjava.lang.IllegalStateException\n'
} > "$SC_BUILD_PROFILE_DIR/gradle-causes.tsv"

# The profiler and the renderer hold class names to one rule, written twice (Groovy and bash).
profiler_class_re="$(sed -n 's|^ *def namedClass = ~/\(.*\)/$|\1|p' \
  "$repo_root/scripts/gradle-build-profile.init.gradle")"
[[ -n "$profiler_class_re" && "$profiler_class_re" == "$SC_FAILURE_CLASS_RE" ]] ||
  fail "the Gradle profiler and build-profile.sh disagree on which exception classes may be named"

# --- 3c. Why a failed build stopped ---------------------------------------------
#
# sc_failure_collect reads two things that can hold anything: the kernel's ring buffer (process
# names) and the Gradle daemon's log (the whole build's output, signing included). Both are faked
# with the sentinel all over them, and only the collector's own words and a shape-checked task path
# may come out -- on stderr, which is the failed step's public log, and in the files it writes.
cat > "$test_root/bin/sudo" << EOF
#!/usr/bin/env bash
cat <<'DMESG'
[ 812.1] Out of memory: Killed process 4242 (java) total-vm:9000000kB
[ 813.5] Out of memory: Killed process 77 ($sentinel) total-vm:1kB
[ 814.0] Killed process 78 (::error::spoofed) total-vm:1kB
DMESG
EOF
chmod 700 "$test_root/bin/sudo"

export GRADLE_USER_HOME="$test_root/gradle-home"
mkdir -p "$GRADLE_USER_HOME/daemon/9.1"
sc_failure_begin
# -newer is strict, and a fast machine writes the log within the marker's timestamp.
touch -t 202001010000 "$(sc_failure_marker)"
cat > "$GRADLE_USER_HOME/daemon/9.1/daemon-4242.out.log" << EOF
signingConfig storePassword=$sentinel keyAlias=$sentinel
::error::$sentinel
Expiring Daemon because JVM heap space is exhausted
Execution failed for task ':app:buildCMakeRelWithDebInfo[arm64-v8a]'.
Execution failed for task ':app:x; echo $sentinel'.
Execution failed for task '$sentinel'.
Could not resolve all files for configuration ':app:releaseRuntimeClasspath' $sentinel
> Could not resolve com.example:$sentinel:1.0.
Received status code 403 from server: $sentinel
java.lang.NullPointerException: $sentinel
EOF
failure_err="$test_root/failure.err"
sc_failure_collect 2> "$failure_err"

grep -Fq "$sentinel" "$failure_err" && fail "the failure collector printed the sentinel to the step log"
grep -q '::error::' "$failure_err" && fail "the failure collector could forge a workflow command"
grep -Fq "$sentinel" "$(sc_failure_file)" "$(sc_failure_tasks_file)" &&
  fail "the failure collector wrote the sentinel to its files"
grep -q '^build stopped: gradle_signal=heap-exhausted$' "$failure_err" ||
  fail "the failure collector missed the Gradle heap signal — the assertions above proved nothing"
grep -Fq 'build stopped: failed_task=:app:buildCMakeRelWithDebInfo[arm64-v8a]' "$failure_err" ||
  fail "the failure collector missed the failed task"
grep -q '^build stopped: oom_killed=gradle$' "$failure_err" ||
  fail "the failure collector missed the OOM-killed JVM"
grep -q '^build stopped: oom_killed=other$' "$failure_err" ||
  fail "an unrecognized OOM-killed process was not reported as other"
grep -q '^build stopped: gradle_daemon_logs=1$' "$failure_err" ||
  fail "the failure collector did not count the daemon log it read"
for signal in dependency-resolution repository-status null-pointer; do
  grep -q "^build stopped: gradle_signal=$signal\$" "$failure_err" ||
    fail "the failure collector missed the $signal signal"
done
[[ "$(grep -c '^build stopped: gradle_signal=dependency-resolution$' "$failure_err")" == 1 ]] ||
  fail "a failure kind named by two strings was recorded twice"
grep -q 'gradle_signal=disk-full' "$failure_err" &&
  fail "the failure collector reported a signal that is not in the log"
unset GRADLE_USER_HOME

# ...and the renderer must not trust the collector either.
printf 'gradle_signal\t%s\n' "$sentinel" >> "$(sc_failure_file)"
printf '%s\tjava-oom\n' "$sentinel" >> "$(sc_failure_file)"
printf ':app:%s\n' "$sentinel" >> "$(sc_failure_tasks_file)"
printf '::error::%s\n' "$sentinel" >> "$(sc_failure_tasks_file)"

report="$test_root/report.md"
report_err="$test_root/report.err"
SC_BUILD_SECONDS=1277 \
  SC_CACHE_JS_HIT=true \
  SC_CACHE_CARGO_HIT=false \
  SC_CACHE_NATIVE_HIT="$sentinel" \
  SC_CACHE_GRADLE_HIT=true \
  bash "$repo_root/scripts/build-report.sh" android > "$report" 2> "$report_err" ||
  fail "the renderer exited non-zero: $(cat "$report_err")"

# Silence on stderr is an assertion in its own right. The renderer runs under `set -o pipefail`,
# where a truncating `head` or an abandoned process substitution shows up first as broken-pipe
# noise and then as a failed step -- which is exactly how this reached CI once.
if [[ -s "$report_err" ]]; then
  fail "the renderer wrote to stderr: $(cat "$report_err")"
fi

grep -Fq "$sentinel" "$report" && fail "the credential sentinel reached the rendered summary"

# The summary is published to a public run page, so it must also not be able to forge the workflow
# commands the runner parses, or an escape sequence that hides content from a reader.
grep -q '^::' "$report" && fail "the summary could forge a workflow command"
grep -q $'\033' "$report" && fail "the summary carried an ANSI escape"

# The renderer must SAY it dropped things rather than silently swallowing them: a summary that
# quietly discards malformed records hides the very tampering it is guarding against.
grep -q 'malformed profile record' "$report" ||
  fail "the renderer discarded poisoned records without reporting it"

# An unrecognized cache value is reported as unknown, never echoed.
grep -q 'unknown' "$report" || fail "a hostile cache value was not reported as unknown"

# Positive control again: the report has to be a real report.
grep -q 'cargo-build' "$report" || fail "the report lost its measured phases"
grep -q '1m 01s' "$report" || fail "the report did not format a measured duration"
grep -q '21m 17s' "$report" || fail "the report did not format the build duration"

# ...including everything the build tools reported about themselves.
grep -q 'iroh' "$report" || fail "the report lost the cargo timings"
grep -q 'FROM-CACHE' "$report" || fail "the report lost the Gradle task outcomes"
grep -q 'compileReleaseKotlin' "$report" || fail "the report lost the slowest Gradle task"

# ...and why the build stopped.
grep -q 'Why the build stopped' "$report" || fail "the report lost the failure section"
grep -q 'heap-exhausted' "$report" || fail "the report lost the Gradle heap signal"
grep -Fq ':app:buildCMakeRelWithDebInfo[arm64-v8a]' "$report" || fail "the report lost the failed task"
grep -Fq ':react-native-reanimated:buildCMakeRelWithDebInfo[arm64-v8a]' "$report" ||
  fail "the report lost the task that started and never finished"
grep -q '`FAILED`' "$report" || fail "the report lost the FAILED task outcome"
grep -q 'ModuleVersionResolveException' "$report" || fail "the report lost the task's exception classes"
grep -Fq 'java.util.Map$Entry' "$report" || fail "the report dropped a nested exception class"
grep -q '| `other` |' "$report" || fail "the report lost an unnamed exception class"
grep -q 'com.evil' "$report" && fail "the report named a class outside the allowed packages"
grep -q '| 12 |' "$report" && fail "the report accepted an out-of-range cause depth"
unfinished_section="$(awk '/never finished/ { on = 1 } on' "$report")"
grep -q 'compileReleaseKotlin' <<< "$unfinished_section" &&
  fail "a task that finished was listed as unfinished"

# --- 4. The iOS report, where Xcode's build log is read ----------------------

ios_report="$test_root/report-ios.md"
bundle="$test_root/bundle-ios"
# Raw cargo output sitting in the collection directory, to prove the bundle step refuses it.
cp "$test_root/cargo-timing.html" "$SC_BUILD_PROFILE_DIR/cargo-timing.html"
SC_BUILD_SECONDS=985 \
  SC_CACHE_JS_HIT=true \
  SC_CACHE_CARGO_HIT=true \
  SC_CACHE_NATIVE_HIT=true \
  SC_CACHE_PODS_HIT=false \
  SC_XCODE_BUILDLOG_DIR="$test_root/xcode-buildlog" \
  SC_PROFILE_BUNDLE_DIR="$bundle" \
  bash "$repo_root/scripts/build-report.sh" ios > "$ios_report" 2> "$report_err" ||
  fail "the iOS renderer exited non-zero: $(cat "$report_err")"

if [[ -s "$report_err" ]]; then
  fail "the iOS renderer wrote to stderr: $(cat "$report_err")"
fi

# The signing identity and the provisioning profile UUID sat three lines above the data that WAS
# extracted. If the extractor were line-loose in any way, this is where it would show.
grep -Fq "$sentinel" "$ios_report" &&
  fail "the credential sentinel reached the rendered summary from the Xcode build log"
grep -q 'codesign\|Provisioning' "$ios_report" &&
  fail "the Xcode build log's signing lines reached the rendered summary"
grep -q '^::' "$ios_report" && fail "the iOS summary could forge a workflow command"

grep -q 'CompileSwiftSources' "$ios_report" ||
  fail "the Xcode timing summary was not extracted — the assertions above proved nothing"
grep -q '3m 38s' "$ios_report" || fail "the Xcode phase duration was not formatted"
grep -q 'EvilPhase' "$ios_report" && fail "a malformed Xcode phase line was accepted"

# --- 5. The uploaded artifact ------------------------------------------------
#
# The job summary is not the only thing published: the workflow uploads a bundle. The renderer
# being careful is no help if the upload walks around it, which is what the first version of this
# change did -- it uploaded the collection directory itself. So the bundle is asserted on its own
# terms: built from validated rows, and containing no raw tool output.
[[ -d "$bundle" ]] || fail "no upload bundle was produced"
if grep -rFq "$sentinel" "$bundle" 2> /dev/null; then
  fail "the credential sentinel reached the uploaded artifact bundle"
fi
[[ -f "$bundle/cargo-timing.html" ]] &&
  fail "raw cargo output was copied into the uploaded bundle"
for expected in phases.tsv crates.tsv gradle-tasks.tsv xcode-phases.tsv failure.tsv \
  gradle-failed.tsv gradle-unfinished.tsv gradle-causes.tsv; do
  [[ -s "$bundle/$expected" ]] ||
    fail "the bundle is missing $expected — the assertions above proved nothing"
done
grep -q '^iroh	61500$' "$bundle/crates.tsv" || fail "the bundle lost the cargo timings"
grep -q 'FROM-CACHE' "$bundle/gradle-tasks.tsv" || fail "the bundle lost the Gradle outcomes"
grep -q '^CompileSwiftSources	42	218$' "$bundle/xcode-phases.tsv" ||
  fail "the bundle lost the Xcode phases (a BSD/GNU split in the extractor would look like this)"

echo "Build profiling published only its own vocabulary: the sampler wrote no byte of the process table, the writers rejected hostile records, and the renderer dropped and reported poisoned ones."
