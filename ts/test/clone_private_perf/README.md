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
binary SHA-256 (verified before each invocation and after the last), per-invocation whole-Bazel wall time, exit status, diagnostics, and
execution-log runner in JSON; raw Bazel execution logs remain in the output base.
It primes both identical typecheck targets, then edits **only `case.ts` here** three times
with unique valid content, building each target after each edit. It alternates order
and tests one edited TS2322 diagnostic case. Every pair must match exit status and
normalized diagnostics. The script requires an executed `TsProjectCheck` (not a cached
action) in each invocation, rejects remote cache hits, checks the clone success marker,
and restores the original source in `finally`. If forcibly killed before cleanup,
restore `case.ts` to its two baseline lines before rerunning. No repo files outside
this directory are changed; Bazel writes only to the supplied output base.

Runs are bounded to 120 seconds per Bazel command and four concurrent jobs. Use the
same host, binary, and fresh output base per paired run; compare medians across multiple
independent runs rather than treating these small-sample numbers as a benchmark result.
