# Opt-in whole-Bazel typecheck timing

This fixture measures end-to-end `bazel build` latency, not TypeScript-only or worker-only
time. It is not part of `bazel test` and does not assert a speedup. On Darwin arm64, use
the patched Bazel binary with clone-private worker support and a **fresh** output base:

```sh
node ts/test/clone_private_perf/run.js \
  --bazel=/absolute/path/to/patched/bazel-dev \
  --output-base=/private/tmp/clone-private-perf-new-output-base \
  --results="$PWD/ts/test/clone_private_perf/results-local.json"
```

Results must be a new file directly in this directory. The runner records the Bazel
binary SHA-256 (verified before each invocation and after the last), per-invocation
whole-Bazel wall time, exit status, diagnostics, source-copy wall time, and
execution-log runner in JSON; raw Bazel execution logs remain in the output base.
It primes both identical typecheck targets, then edits **only `case.ts` here** six times,
changing the final array value from `3` to `4` through `9` so the valid TypeScript
values and computed total change in every warm pair. Each edit has a distinct source
SHA-256, and both targets are built after each edit. It alternates order
with each arm running first three times, then tests one edited TS2322 diagnostic case.
The first arm after each edit also runs the shared source-copy action; this work is
recorded separately and balanced across arms, not attributed to the typecheck action.
Every pair must match exit status and
normalized diagnostics. The script requires an executed `TsProjectCheck` (not a cached
action) in each invocation, rejects remote cache hits, checks the clone success marker,
and restores the original source in `finally`. If forcibly killed before cleanup,
restore `case.ts` to its two baseline lines before rerunning. Do not edit the
fixture concurrently. No repo files outside this directory are changed; Bazel
convenience links are redirected to the supplied output base.

Runs are bounded to 120 seconds per Bazel command and four concurrent jobs. Use the
same host, binary, and fresh output base per paired run; compare medians across multiple
independent runs rather than treating these small-sample numbers as a benchmark result.
