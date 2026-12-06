# Clone-private typecheck integration gate

Run from the rules_ts workspace root on Darwin arm64, with a patched Bazel that supports
`--experimental_darwin_sandbox_clone_private_workers` and its sparse typecheck protocol.
Use a **new, nonexistent** output base for each run; the gate refuses a reused base.

```sh
node ts/test/ts_project_worker/bazel_typecheck_gate.js \
  --bazel=/absolute/path/to/patched/bazel-dev \
  --output-base=/private/tmp/rules-ts-clone-typecheck-gate-fresh
```

The script bounds each Bazel command to 120 seconds, limits jobs to four, and leaves the
output base intact for inspection. It disables lockfile updates and does not edit test
sources or workspace convenience links. This is a separate command, **not** a `bazel test`
target: starting another Bazel server inside a sandboxed test would not test the normal
build path reliably.

The gate builds filegroup markers (not just `ts_project` default outputs) to force real
`TsProjectCheck` actions. It requires both stock and opt-in clone-private builds of the
same invalid TS project to fail with matching normalized file/line/column/TS2322 text,
and checks that neither publishes a successful output (stock may leave an empty output
directory). It then requires the clone action to reject
`--watch` and a tsconfig with `incremental: true`, without publishing markers. Finally,
it builds valid projects using the direct Node toolchain and TypeScript default libs,
both with the default compiler label and an explicit compiler file,
and checks the inline marker and Bazel's worker execution count. Unexpected analysis,
strategy, dependency, or infrastructure failures fail the gate rather than being
interpreted as expected type errors. These are separate targets; the final build proves
recovery on valid input, not hot-reload of the same source file in one action.

On a case-insensitive host volume, the gate also builds paired stock/clone actions for
`./CASE` importing declared `case.ts`. Both must succeed with no diagnostics and their
respective empty-directory/inline-file markers. A second pair imports host-present but
undeclared `./SECRET`; both must fail with exactly the same TS2307 diagnostic and no
successful marker. These four builds are skipped on case-sensitive host volumes.

The existing `clone_private_typecheck_test` covers the adapter's wire protocol and
in-process behavior separately; it is not a substitute for this Bazel integration gate.
