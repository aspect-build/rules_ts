"""Fork of @bazel_skylib//rules:build_test.bzl

Workaround for https://github.com/bazelbuild/bazel-skylib/issues/480
"""

_DOC = """\
build_test is a trivial test that always passes.

It is used to force Bazel to build some of its dependencies, in the case where
`--build_tests_only` would have otherwise caused those to be skipped.
"""

# The test writes its own JUnit report. Without one, Bazel generates a report
# from the test log after the test has run, as a second spawn (generate-xml.sh)
# that is scheduled like the test itself.
_TEST_SCRIPT = """#!/usr/bin/env bash
if [[ -n "${XML_OUTPUT_FILE:-}" ]]; then
  name="$(printf '%s' "${TEST_TARGET:-}" | sed 's/&/\\&amp;/g; s/</\\&lt;/g; s/>/\\&gt;/g; s/"/\\&quot;/g')"
  cat >"$XML_OUTPUT_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="$name" tests="1" failures="0" errors="0">
    <testcase name="$name" status="run"></testcase>
  </testsuite>
</testsuites>
EOF
fi
exit 0
"""

def _build_test_impl(ctx):
    # See https://github.com/bazelbuild/bazel-skylib/blob/1.8.0/rules/build_test.bzl#L19-L34

    is_windows = ctx.target_platform_has_constraint(ctx.attr._windows_constraint[platform_common.ConstraintValueInfo])
    extension = ".bat" if is_windows else ".sh"
    content = "exit 0" if is_windows else _TEST_SCRIPT
    executable = ctx.actions.declare_file(ctx.label.name + extension)
    ctx.actions.write(
        output = executable,
        is_executable = True,
        content = content,
    )

    return DefaultInfo(
        files = depset([executable]),
        executable = executable,
        # The critical fix, so that the test inputs include the default outputs of the targets to check
        runfiles = ctx.runfiles(files = ctx.files.targets),
    )

_build_test = rule(
    doc = _DOC,
    implementation = _build_test_impl,
    attrs = {
        "targets": attr.label_list(allow_files = True),
        "_windows_constraint": attr.label(default = "@platforms//os:windows"),
    },
    test = True,
)

def build_test(name, **kwargs):
    _build_test(
        name = name,
        **kwargs
    )
