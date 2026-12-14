"UnitTests for ts_proto_library"

load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")
load("//ts/private:ts_proto_library.bzl", "ts_proto_library")

_PLUGIN = "--plugin=protoc-gen-es="

def _fake_tool_impl(ctx):
    executable = ctx.actions.declare_file(ctx.label.name + ".exe")
    ctx.actions.write(executable, "", is_executable = True)
    return [DefaultInfo(executable = executable)]

_fake_tool = rule(
    implementation = _fake_tool_impl,
    executable = True,
)

def _plugin_path(env):
    actions = [action for action in analysistest.target_actions(env) if action.mnemonic == "ProtocGenEs"]
    asserts.equals(env, 1, len(actions))
    plugins = [arg[len(_PLUGIN):] for arg in actions[0].argv if arg.startswith(_PLUGIN)]
    asserts.equals(env, 1, len(plugins))
    return plugins[0]

_EXEC_PLATFORMS = {
    "//command_line_option:extra_execution_platforms": [
        "@platforms//host",
        str(Label("//ts/test:linux_exec")),
        str(Label("//ts/test:windows_exec")),
    ],
}

def _windows_exec_test_impl(ctx):
    env = analysistest.begin(ctx)
    path = _plugin_path(env)
    asserts.true(env, "\\" in path and "/" not in path, "expected a Windows plugin path, got " + path)
    return analysistest.end(env)

_windows_exec_test = analysistest.make(_windows_exec_test_impl, config_settings = _EXEC_PLATFORMS)

def _linux_exec_test_impl(ctx):
    env = analysistest.begin(ctx)
    path = _plugin_path(env)
    asserts.true(env, "/" in path and "\\" not in path, "expected a Unix plugin path, got " + path)
    return analysistest.end(env)

_linux_exec_test = analysistest.make(_linux_exec_test_impl, config_settings = _EXEC_PLATFORMS)

def ts_proto_library_test_suite(name):
    """Tests that the protoc plugin path follows the execution platform of the action, not the host.

    Args:
        name: name of the test suite
    """
    _fake_tool(
        name = "fake_protoc",
        tags = ["manual"],
    )
    _fake_tool(
        name = "fake_protoc_gen_es",
        tags = ["manual"],
    )

    # Each case compiles a different proto, since the outputs are declared next to the proto sources.
    for os, proto, test in [("linux", "bar", _linux_exec_test), ("windows", "foo", _windows_exec_test)]:
        ts_proto_library(
            name = "proto_on_{}_exec".format(os),
            exec_compatible_with = ["@platforms//os:" + os],
            proto = "//ts/test/ts_proto_library:{}_proto".format(proto),
            protoc = ":fake_protoc",
            protoc_gen_es = ":fake_protoc_gen_es",
            tags = ["manual"],
        )
        test(
            name = "plugin_path_on_{}_exec_test".format(os),
            target_under_test = ":proto_on_{}_exec".format(os),
        )

    native.test_suite(
        name = name,
        tests = [
            ":plugin_path_on_linux_exec_test",
            ":plugin_path_on_windows_exec_test",
        ],
    )
