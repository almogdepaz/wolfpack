#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

stages=(context rustfmt lint broker-build clippy broker-test audit assets typecheck unit integration bundle e2e-pr perf)
# Selected explicitly, never part of a default run: restricted-setup changes system files with sudo.
opt_in_stages=(restricted-setup restricted)
selected=()
with_audit=false
list=false
for argument in "$@"; do
  case "$argument" in
    --list) list=true ;;
    --with-audit) with_audit=true ;;
    *)
      if [[ " ${stages[*]} ${opt_in_stages[*]} " != *" $argument "* ]]; then
        printf 'ci-gate: unknown stage: %s\n' "$argument" >&2
        exit 2
      fi
      selected+=("$argument")
      ;;
  esac
done

require_broker() {
  local broker="${WOLFPACK_BROKER_BIN:-broker/target/release/wolfpack-broker}"
  if [[ ! -f "$broker" || ! -x "$broker" ]]; then
    echo 'ci-gate: broker binary missing; run scripts/ci-gate.sh broker-build' >&2
    exit 1
  fi
  export WOLFPACK_BROKER_BIN="$(cd "$(dirname "$broker")" && pwd)/$(basename "$broker")"
}

stage_context() { bun run check:context; }
stage_rustfmt() { cargo fmt --manifest-path broker/Cargo.toml --check; }
stage_lint() { bun run lint; }
# Like broker-build, Clippy requires the verified native bundle prepared at setup.
stage_clippy() {
  # Plan 005 triage found only style/API-shape reports for these rules.
  # Keep all other default Clippy diagnostics; do not allow warnings globally.
  cargo clippy --locked --manifest-path broker/Cargo.toml --all-targets -- \
    -A clippy::unnecessary_map_or -A clippy::derivable_impls \
    -A clippy::len_without_is_empty -A clippy::too_many_arguments \
    -A clippy::single_match -A clippy::vec_init_then_push \
    -A clippy::manual_pattern_char_comparison -A clippy::bool_assert_comparison \
    -A clippy::io_other_error -A clippy::type_complexity
}
stage_broker_build() { cargo build --release --locked --manifest-path broker/Cargo.toml --bin wolfpack-broker; }
stage_broker_test() { cargo test --locked --manifest-path broker/Cargo.toml --all; }
stage_audit() {
  if [[ "${CI:-}" != true && "$with_audit" != true ]]; then
    echo 'ci-gate: audit skipped (requires CI=true or --with-audit; uses the network)'
    return
  fi
  npm i --package-lock-only --ignore-scripts 2>/dev/null
  npm audit --audit-level=high
  rm -f package-lock.json
}
stage_assets() {
  bun run scripts/gen-assets.ts
}
stage_typecheck() { bun run typecheck; }
stage_unit() { bun test tests/unit/ tests/snapshot/; }
stage_integration() {
  require_broker
  local files=()
  mapfile -d '' files < <(find tests/integration -name '*.test.ts' ! -name 'auth-middleware.test.ts' -print0 | sort -z)
  test "${#files[@]}" -gt 0
  bun test "${files[@]}"
  bun test tests/integration/auth-middleware.test.ts
}
stage_bundle() { bun run check:bundle-budgets; }

# The restricted-Pi sandbox needs Bubblewrap, a system Node >= 22.19 at /usr/bin/node and unprivileged
# user namespaces, which the Ubuntu runner lacks. No apt (tests/unit/test-workflow-policy.test.ts): only
# pinned, checksum-verified downloads with bounded time. Pi is pinned to the version qualified locally; npm
# checks the registry integrity of each package, but its dependencies are not frozen by a lockfile here.
BWRAP_DEB_URL=https://archive.ubuntu.com/ubuntu/pool/main/b/bubblewrap/bubblewrap_0.9.0-1build1_amd64.deb
BWRAP_DEB_SHA256=dde30d1f24da50446d647ed504ec8dc5a714f171974d054c70a589b48ba38b48
NODE_VERSION=22.21.1
NODE_TAR_SHA256=680d3f30b24a7ff24b98db5e96f294c0070f8f9078df658da1bce1b9c9873c88
PI_PACKAGE=@earendil-works/pi-coding-agent@1.10.0
stage_restricted_setup() {
  if [[ "${CI:-}" != true ]]; then
    echo 'ci-gate: restricted-setup skipped (CI only; installs /usr/bin/bwrap and /usr/bin/node with sudo)'
    return
  fi
  local work="${RUNNER_TEMP:-/tmp}/restricted-setup" node
  mkdir -p "$work"
  curl -fsSL --retry 3 --max-time 120 -o "$work/bwrap.deb" "$BWRAP_DEB_URL"
  echo "$BWRAP_DEB_SHA256  $work/bwrap.deb" | sha256sum -c -
  dpkg-deb -x "$work/bwrap.deb" "$work/bwrap"
  sudo install -m 0755 "$work/bwrap/usr/bin/bwrap" /usr/bin/bwrap
  curl -fsSL --retry 3 --max-time 300 -o "$work/node.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
  echo "$NODE_TAR_SHA256  $work/node.tar.xz" | sha256sum -c -
  tar -xJf "$work/node.tar.xz" -C "$work"
  node="$work/node-v$NODE_VERSION-linux-x64"
  sudo install -m 0755 "$node/bin/node" /usr/bin/node
  # Ubuntu 24.04 lets AppArmor block the unprivileged user namespaces Bubblewrap needs.
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  PATH="$node/bin:$PATH" timeout 300 npm install --global --prefix "$work/pi" --ignore-scripts --no-audit --no-fund "$PI_PACKAGE"
  echo "WOLFPACK_TEST_PI_PACKAGE_DIR=$work/pi/lib/node_modules/@earendil-works/pi-coding-agent" >> "${GITHUB_ENV:?}"
}
# Restricted Pi through broker, sandbox and real Pi (offline provider, a 15 s quiet turn). Every test must
# run: a skip means the journey was not exercised, so it is listed in the job summary and fails the stage.
stage_restricted() {
  require_broker
  if [[ -z "${WOLFPACK_TEST_PI_PACKAGE_DIR:-}" ]]; then
    echo 'ci-gate: restricted needs WOLFPACK_TEST_PI_PACKAGE_DIR (CI: run restricted-setup first)' >&2
    exit 1
  fi
  local log
  log=$(mktemp)
  WOLFPACK_TEST_QUIET_MS=15000 bun test tests/integration/restricted-pi.test.ts tests/integration/restricted-plan.test.ts tests/integration/restricted-git.test.ts \
    tests/integration/isolated-copy.test.ts tests/integration/project-apply.test.ts tests/integration/copy-routes.test.ts tests/integration/copy-asks.test.ts tests/integration/pi-models.test.ts \
    tests/unit/restricted-pi.test.ts 2>&1 | tee "$log"
  # Count lines too: some environments print only the "N skip" total, not "(skip)" lines.
  if grep -q '^(skip)' "$log" || grep -Eq '^ *[1-9][0-9]* skip$' "$log"; then
    { echo '### Restricted Pi journey: skipped tests'; grep -E '^\(skip\)|^ *[0-9]+ skip$' "$log" | sed 's/^/- /'; } >> "${GITHUB_STEP_SUMMARY:-/dev/stderr}"
    echo 'ci-gate: restricted tests were skipped; the journey did not run' >&2
    exit 1
  fi
}
stage_e2e_pr() {
  require_broker
  local project_names project paths files=()
  local report_dir="${PLAYWRIGHT_JSON_OUTPUT_DIR:-artifacts/e2e-pr}"
  mkdir -p "$report_dir"
  report_dir=$(cd "$report_dir" && pwd)
  project_names=$(bun -e 'import config from "./playwright.config"; for (const project of config.projects ?? []) console.log(project.name);')
  while IFS= read -r project; do
    paths=$(bun run scripts/e2e-tiers.ts pr --project "$project")
    [[ -n "$paths" ]] || continue
    mapfile -t files <<< "$paths"
    PLAYWRIGHT_JSON_OUTPUT_NAME="$report_dir/$project.json" \
      bunx --no-install playwright test "${files[@]}" --project="$project" --reporter=json,list
  done <<< "$project_names"
}
stage_perf() {
  # CI retains its separate device steps and their existing environment blocks.
  if [[ -n "${WOLFPACK_PERF_DEVICE:-}" ]]; then
    bun run perf:terminal-load
  else
    WOLFPACK_PERF_RUNS=3 WOLFPACK_PERF_DEVICE=desktop WOLFPACK_PERF_ENFORCE_BUDGETS=1 bun run perf:terminal-load
    WOLFPACK_PERF_RUNS=3 WOLFPACK_PERF_DEVICE=mobile WOLFPACK_PERF_ENFORCE_BUDGETS=1 bun run perf:terminal-load
  fi
}

if [[ "$list" == true ]]; then
  for stage in "${stages[@]}" "${opt_in_stages[@]}"; do
    printf '\n%s\n' "$stage"
    declare -f "stage_${stage//-/_}"
  done
  exit 0
fi
if [[ ${#selected[@]} == 0 ]]; then selected=("${stages[@]}"); fi
for stage in "${selected[@]}"; do
  printf '\nci-gate: %s starting\n' "$stage"
  start=$SECONDS
  # Do not invoke the stage in an if/|| condition: Bash would disable errexit
  # inside the entire function and could hide an earlier failed command.
  set +e
  (set -e; "stage_${stage//-/_}")
  code=$?
  set -e
  printf 'ci-gate: %s exit=%s duration=%ss\n' "$stage" "$code" "$((SECONDS - start))"
  if [[ "$code" != 0 ]]; then exit "$code"; fi
done
