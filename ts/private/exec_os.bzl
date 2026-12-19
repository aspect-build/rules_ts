"Detects the operating system of the execution platform"

ExecOsInfo = provider(
    doc = "The operating system of the platform an exec-configured dependency on `exec_os` is built for.",
    fields = {"is_windows": "Whether that platform is Windows"},
)

def _exec_os_impl(ctx):
    return [ExecOsInfo(is_windows = ctx.target_platform_has_constraint(ctx.attr._windows_constraint[platform_common.ConstraintValueInfo]))]

exec_os = rule(
    implementation = _exec_os_impl,
    doc = "Reports whether the platform it is built for is Windows, so that an exec-configured dependency on it tells a rule where its actions run.",
    attrs = {
        "_windows_constraint": attr.label(default = "@platforms//os:windows"),
    },
)
