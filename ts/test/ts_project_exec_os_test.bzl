"UnitTests for ts_project on Windows and non-Windows execution platforms"

load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")
load("@bazel_skylib//rules:write_file.bzl", "write_file")
load("//ts:defs.bzl", "ts_project")

def _fake_tool_impl(ctx):
    executable = ctx.actions.declare_file(ctx.label.name + ".exe")
    ctx.actions.write(executable, "", is_executable = True)
    return [DefaultInfo(executable = executable)]

_fake_tool = rule(
    implementation = _fake_tool_impl,
    executable = True,
)

def _tsc_executable(env):
    actions = [action for action in analysistest.target_actions(env) if action.mnemonic == "TsProject"]
    asserts.equals(env, 1, len(actions))
    return actions[0].argv[0]

_EXEC_PLATFORMS = {
    "//command_line_option:extra_execution_platforms": [
        "@platforms//host",
        str(Label("//ts/test:linux_exec")),
        str(Label("//ts/test:windows_exec")),
    ],
}

def _windows_exec_test_impl(ctx):
    env = analysistest.begin(ctx)
    executable = _tsc_executable(env)
    asserts.true(env, executable.endswith("/fake_tsc.exe"), "expected workers to be disabled, got " + executable)
    return analysistest.end(env)

_windows_exec_test = analysistest.make(_windows_exec_test_impl, config_settings = _EXEC_PLATFORMS)

def _linux_exec_test_impl(ctx):
    env = analysistest.begin(ctx)
    executable = _tsc_executable(env)
    asserts.true(env, executable.endswith("/fake_tsc_worker.exe"), "expected workers to be enabled, got " + executable)
    return analysistest.end(env)

_linux_exec_test = analysistest.make(_linux_exec_test_impl, config_settings = _EXEC_PLATFORMS)

def ts_project_exec_os_test_suite(name):
    """Tests that ts_project disables workers based on the execution platform of the action, not the host.

    Args:
        name: name of the test suite
    """
    _fake_tool(
        name = "fake_tsc",
        tags = ["manual"],
    )
    _fake_tool(
        name = "fake_tsc_worker",
        tags = ["manual"],
    )

    for os, test in [("linux", _linux_exec_test), ("windows", _windows_exec_test)]:
        write_file(
            name = "workers_on_{}_exec_src".format(os),
            out = "workers_on_{}_exec.ts".format(os),
            content = ["export const a = 1;"],
            tags = ["manual"],
        )
        ts_project(
            name = "workers_on_{}_exec".format(os),
            srcs = ["workers_on_{}_exec.ts".format(os)],
            exec_compatible_with = ["@platforms//os:" + os],
            supports_workers = 1,
            tags = ["manual"],
            tsc = ":fake_tsc",
            tsc_worker = ":fake_tsc_worker",
            tsconfig = {"compilerOptions": {"declaration": True}},
        )
        test(
            name = "workers_on_{}_exec_test".format(os),
            target_under_test = ":workers_on_{}_exec".format(os),
        )

    native.test_suite(
        name = name,
        tests = [
            ":workers_on_linux_exec_test",
            ":workers_on_windows_exec_test",
        ],
    )
