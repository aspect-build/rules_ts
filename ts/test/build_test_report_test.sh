#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail

# Run the build_test's script as Bazel would; keep its JUnit XML out of this test's own report.
report="$TEST_TMPDIR/build_test_reports.xml"
XML_OUTPUT_FILE="$report" TEST_TARGET='//pkg:a&b<"c">' "$TEST_SRCDIR/$TEST_WORKSPACE/$1"

expected='<testcase name="//pkg:a&amp;b&lt;&quot;c&quot;&gt;" status="run"></testcase>'
if ! grep -qF "$expected" "$report"; then
  echo >&2 "expected a passing testcase in the JUnit XML. Got:"
  cat >&2 "$report"
  exit 1
fi
