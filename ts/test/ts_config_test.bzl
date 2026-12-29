"UnitTests for ts_project and ts_config/tsconfig/extends"

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")
load("@bazel_skylib//rules:write_file.bzl", "write_file")
load("//ts:defs.bzl", "ts_config", "ts_project")
load("//ts/private:compiler_inputs.bzl", "CompilerInputsInfo")

def ts_config_test_suite(name):
    """Test suite including all tests and data

    Args:
        name: Target name of the test_suite target.
    """

    # A simple source file to compile
    write_file(
        name = "src_ts",
        out = "src_ts.ts",
        content = ["console.log(1)"],
        tags = ["manual"],
    )

    # A simple tsconfig file.
    # NB: fixture tsconfigs pin `files` so tsc only compiles the intended
    # sources. Without it tsc includes every .ts it can see, which is
    # non-hermetic on hosts without sandboxing (e.g. Windows) where files
    # generated for sibling targets (such as typeerror.ts) are also visible.
    write_file(
        name = "src_tsconfig",
        out = "src_tsconfig.json",
        content = ["""{"files": ["src_ts.ts"], "compilerOptions": {"declaration": true, "outDir": "outdir"}}"""],
        tags = ["manual"],
    )
    write_file(
        name = "src_tsconfig2",
        out = "src_tsconfig2.json",
        content = ["""{"files": ["src_ts.ts"], "compilerOptions": {"declaration": true, "outDir": "outdir2"}}"""],
        tags = ["manual"],
    )

    # An extending tsconfig file
    write_file(
        name = "src_tsconfig_extending",
        out = "src_tsconfig_extending.json",
        content = ["""{"extends": "./src_tsconfig.json", "compilerOptions": {"outDir": "extending-outdir"}}"""],
        tags = ["manual"],
    )

    ts_config(
        name = "tsconfig",
        src = "src_tsconfig.json",
    )
    ts_config(
        name = "tsconfig_extending",
        src = "src_tsconfig_extending.json",
        deps = [":tsconfig"],
    )

    # A package.json that ts_config should accept as a non-tsconfig dep so
    # TypeScript can read its "type"/"exports" fields during module
    # resolution (e.g. nodenext + verbatimModuleSyntax requires a sibling
    # `"type": "module"` to classify a .ts file as ESM).
    write_file(
        name = "src_package_json",
        out = "package.json",
        content = ["""{"name": "pkg", "version": "0.0.0", "type": "module"}"""],
        tags = ["manual"],
    )

    # ts_config receiving a package.json via deps. Uses a dedicated tsconfig
    # so the consuming ts_project below can declare a unique `out_dir` that
    # matches the tsconfig's `outDir` (rules_ts validates these agree).
    write_file(
        name = "src_tsconfig_pkgjson",
        out = "src_tsconfig_pkgjson.json",
        content = ["""{"files": ["src_ts.ts"], "compilerOptions": {"declaration": true, "outDir": "pkgjson-outdir"}}"""],
        tags = ["manual"],
    )
    ts_config(
        name = "tsconfig_with_package_json_dep",
        src = "src_tsconfig_pkgjson.json",
        deps = [":src_package_json"],
    )
    ts_project(
        name = "use_tsconfig_with_package_json_dep",
        srcs = [":src_ts"],
        declaration = True,
        out_dir = "pkgjson-outdir",
        tsconfig = ":tsconfig_with_package_json_dep",
    )

    # A ts_config extending the one above, to check that the package.json still shows up in
    # the JsInfo of consumers further down the chain.
    ts_config(
        name = "tsconfig_extending_package_json_dep",
        src = "src_tsconfig_extending.json",
        deps = [":tsconfig_with_package_json_dep"],
    )

    # A ts_config whose deps carry JsInfo: a first-party library and an npm package.
    # Their files must reach consumers through the transitive and npm fields only, not
    # as this ts_config's own sources.
    write_file(
        name = "src_dep_lib_dts",
        out = "dep_lib.d.ts",
        content = ["export declare const x: number;"],
        tags = ["manual"],
    )
    write_file(
        name = "src_dep_lib_js",
        out = "dep_lib.js",
        content = ["export const x = 1;"],
        tags = ["manual"],
    )
    js_library(
        name = "dep_lib",
        srcs = [":src_dep_lib_js"],
        types = [":src_dep_lib_dts"],
        tags = ["manual"],
    )
    _fake_npm_package(
        name = "fake_npm_package",
        tags = ["manual"],
    )
    ts_config(
        name = "tsconfig_with_provider_deps",
        src = "src_tsconfig.json",
        deps = [
            ":dep_lib",
            ":fake_npm_package",
        ],
    )

    # A ts_config target used as the tsconfig of a ts_project that also passes
    # `extends`. The macro wraps both in another ts_config, which must not drop
    # the deps of the tsconfig target it wraps.
    write_file(
        name = "src_tsconfig_pkgjson_extending",
        out = "src_tsconfig_pkgjson_extending.json",
        content = ["""{"files": ["src_ts.ts"], "compilerOptions": {"declaration": true, "outDir": "pkgjson-extending-outdir"}}"""],
        tags = ["manual"],
    )
    ts_config(
        name = "tsconfig_with_package_json_dep_extending",
        src = "src_tsconfig_pkgjson_extending.json",
        deps = [":src_package_json"],
    )
    ts_project(
        name = "use_tsconfig_target_with_extends",
        srcs = [":src_ts"],
        declaration = True,
        extends = ":tsconfig",
        out_dir = "pkgjson-extending-outdir",
        tsconfig = ":tsconfig_with_package_json_dep_extending",
    )

    # ts_config whose src is another ts_config target (mirrors the
    # examples/package_json_usage/parent_src pattern, where a child
    # ts_config consumes a parent ts_config's bin-tree-copied tsconfig.json
    # via `src`). The package.json dep should still flow through to tsc.
    write_file(
        name = "src_tsconfig_wrapparent",
        out = "src_tsconfig_wrapparent.json",
        content = ["""{"files": ["src_ts.ts"], "compilerOptions": {"declaration": true, "outDir": "wrap-outdir"}}"""],
        tags = ["manual"],
    )
    ts_config(
        name = "tsconfig_wrap_parent",
        src = "src_tsconfig_wrapparent.json",
    )
    ts_config(
        name = "tsconfig_wrapping_ts_config",
        src = ":tsconfig_wrap_parent",
        deps = [":src_package_json"],
    )
    ts_project(
        name = "use_tsconfig_wrapping_ts_config",
        srcs = [":src_ts"],
        declaration = True,
        out_dir = "wrap-outdir",
        tsconfig = ":tsconfig_wrapping_ts_config",
    )

    # Referencing a ts_config target
    ts_project(
        name = "use_tsconfig_target",
        srcs = [":src_ts"],
        declaration = True,
        out_dir = "outdir",
        tsconfig = ":tsconfig",
    )
    _ts_project_outputs_only_srcs_types_test(
        name = "outputs_tsconfig_target_test",
        target_under_test = "use_tsconfig_target",
    )

    # a dict() extending a tsconfig target
    ts_project(
        name = "use_tsconfig_dict",
        srcs = [":src_ts"],
        tsconfig = {"compilerOptions": {"declaration": True, "outDir": "dict-outdir"}},
        extends = ":tsconfig",
    )
    _ts_project_outputs_only_srcs_types_test(
        name = "outputs_tsconfig_dict_test",
        target_under_test = "use_tsconfig_dict",
    )

    # Referencing a config file
    ts_project(
        name = "use_tsconfig_file",
        srcs = [":src_ts"],
        declaration = True,
        out_dir = "outdir2",
        tsconfig = "src_tsconfig2.json",
    )
    _ts_project_outputs_only_srcs_types_test(
        name = "outputs_tsconfig_file_test",
        target_under_test = "use_tsconfig_file",
    )

    # a ts_config target with transitive deps
    ts_project(
        name = "use_extending_tsconfig_target",
        srcs = [":src_ts"],
        declaration = True,
        out_dir = "extending-outdir",
        tsconfig = ":tsconfig_extending",
    )
    _ts_project_outputs_only_srcs_types_test(
        name = "outputs_use_extending_tsconfig_target_test",
        target_under_test = "use_extending_tsconfig_target",
    )

    # a tsconfig dict() extending a ts_config()
    ts_project(
        name = "use_dict_extending_tsconfig_target",
        srcs = [":src_ts"],
        tsconfig = {"compilerOptions": {"declaration": True, "outDir": "dict-extending-outdir"}},
        extends = ":tsconfig_extending",
    )
    _ts_project_outputs_only_srcs_types_test(
        name = "outputs_use_dict_extending_tsconfig_target_test",
        target_under_test = "use_dict_extending_tsconfig_target",
    )

    _ts_project_sees_package_json_in_tsc_inputs_test(
        name = "tsconfig_with_package_json_dep_test",
        target_under_test = "use_tsconfig_with_package_json_dep",
    )

    _ts_project_sees_package_json_in_tsc_inputs_test(
        name = "tsconfig_wrapping_ts_config_test",
        target_under_test = "use_tsconfig_wrapping_ts_config",
    )

    _ts_project_sees_package_json_in_tsc_inputs_test(
        name = "tsconfig_target_with_extends_test",
        target_under_test = "use_tsconfig_target_with_extends",
    )

    _ts_config_jsinfo_has_deps_test(
        name = "tsconfig_jsinfo_has_package_json_dep_test",
        target_under_test = "tsconfig_with_package_json_dep",
    )

    _ts_config_jsinfo_has_transitive_deps_test(
        name = "tsconfig_jsinfo_has_transitive_package_json_dep_test",
        target_under_test = "tsconfig_extending_package_json_dep",
    )

    _ts_config_jsinfo_provider_deps_test(
        name = "tsconfig_jsinfo_provider_deps_test",
        target_under_test = "tsconfig_with_provider_deps",
    )

    # The generated tsconfig of a dict() only has the options that the dict() or an attribute
    # sets, so that the others come from the extended file.
    ts_project(
        name = "use_tsconfig_dict_unset_options",
        srcs = [":src_ts"],
        extends = ":tsconfig",
        tags = ["manual"],
        tsconfig = {},
    )
    _generated_tsconfig_options_test(
        name = "tsconfig_dict_unset_options_test",
        expected = "{}",
        target_under_test = "_gen_tsconfig_use_tsconfig_dict_unset_options",
    )
    ts_project(
        name = "use_tsconfig_dict_set_options",
        srcs = [":src_ts"],
        allow_js = True,
        declaration = False,
        extends = ":tsconfig",
        resolve_json_module = False,
        source_map = True,
        tags = ["manual"],
        tsconfig = {"compilerOptions": {"outDir": "dict-set-options-outdir", "sourceMap": False}},
    )
    _generated_tsconfig_options_test(
        name = "tsconfig_dict_set_options_test",
        expected = json.encode({
            "allowJs": True,
            "declaration": False,
            "outDir": "dict-set-options-outdir",
            "resolveJsonModule": False,
            "sourceMap": False,
        }),
        target_under_test = "_gen_tsconfig_use_tsconfig_dict_set_options",
    )

    native.test_suite(
        name = name,
        tests = [
            ":outputs_tsconfig_file_test",
            ":outputs_tsconfig_dict_test",
            ":outputs_tsconfig_target_test",
            ":outputs_use_extending_tsconfig_target_test",
            ":outputs_use_dict_extending_tsconfig_target_test",
            ":tsconfig_with_package_json_dep_test",
            ":tsconfig_wrapping_ts_config_test",
            ":tsconfig_target_with_extends_test",
            ":tsconfig_jsinfo_has_package_json_dep_test",
            ":tsconfig_jsinfo_has_transitive_package_json_dep_test",
            ":tsconfig_jsinfo_provider_deps_test",
            ":tsconfig_dict_unset_options_test",
            ":tsconfig_dict_set_options_test",
        ],
    )

def _generated_tsconfig_options_test_impl(ctx):
    env = analysistest.begin(ctx)
    [write] = [a for a in analysistest.target_actions(env) if a.mnemonic == "FileWrite"]
    asserts.equals(env, json.decode(ctx.attr.expected), json.decode(write.content)["compilerOptions"])
    return analysistest.end(env)

_generated_tsconfig_options_test = analysistest.make(
    _generated_tsconfig_options_test_impl,
    attrs = {"expected": attr.string()},
)

def _ts_project_outputs_only_srcs_types_test_impl(ctx):
    env = analysistest.begin(ctx)
    target_under_test = analysistest.target_under_test(env)

    jsinfo = target_under_test[JsInfo]

    output_types = sorted([f.path for f in jsinfo.types.to_list()])
    asserts.equals(env, 1, len(output_types))
    asserts.true(env, output_types[0].find("/src_ts.d.ts") != -1)

    output_transitive_types = sorted([f.path for f in jsinfo.transitive_types.to_list()])
    asserts.equals(env, 1, len(output_transitive_types))
    asserts.true(env, output_transitive_types[0].find("/src_ts.d.ts") != -1)

    output_sources = sorted([f.path for f in jsinfo.sources.to_list()])
    asserts.equals(env, 1, len(output_sources))
    asserts.true(env, output_sources[0].find("/src_ts.js") != -1)

    output_transitive_sources = sorted([f.path for f in jsinfo.transitive_sources.to_list()])
    asserts.equals(env, 1, len(output_transitive_sources))
    asserts.true(env, output_transitive_sources[0].find("/src_ts.js") != -1)

    return analysistest.end(env)

_ts_project_outputs_only_srcs_types_test = analysistest.make(_ts_project_outputs_only_srcs_types_test_impl)

def _ts_project_sees_package_json_in_tsc_inputs_test_impl(ctx):
    """Asserts that a package.json attached to ts_config(deps=...) reaches tsc.

    For TypeScript to actually use the package.json (e.g. read "type" for
    ESM/CJS classification under nodenext + verbatimModuleSyntax, or "exports"
    for module resolution), the file must:
      1. Be part of the tsc action's input set, and
      2. Live at a path TypeScript walks — namely, alongside (or above) the
         .ts source files, since module resolution looks for the *nearest*
         package.json starting from each source file.
    """
    env = analysistest.begin(ctx)
    target_under_test = analysistest.target_under_test(env)

    action_input_paths = sorted([f.path for f in target_under_test[OutputGroupInfo]._action_inputs.to_list()])

    src_inputs = [p for p in action_input_paths if p.endswith(".ts")]
    asserts.equals(env, 1, len(src_inputs))
    src_dir = src_inputs[0].rsplit("/", 1)[0]

    expected_package_json = src_dir + "/package.json"
    asserts.true(
        env,
        expected_package_json in action_input_paths,
        "expected {} among tsc action inputs (so TypeScript's nearest-package-json walk finds it next to the source), got: {}".format(
            expected_package_json,
            action_input_paths,
        ),
    )

    return analysistest.end(env)

_ts_project_sees_package_json_in_tsc_inputs_test = analysistest.make(_ts_project_sees_package_json_in_tsc_inputs_test_impl)

def _ts_config_jsinfo_has_deps_test_impl(ctx):
    """Asserts a ts_config dep that is a plain file reaches its JsInfo.

    Non-tsconfig deps such as a package.json are tracked by TsConfigInfo, but consumers
    outside rules_ts (tsconfig_to_swcconfig, js_run_binary, ...) only read JsInfo, so the
    bin-tree copies must show up there too.
    """
    env = analysistest.begin(ctx)
    jsinfo = analysistest.target_under_test(env)[JsInfo]

    # Like js_library, .json files are also types: TypeScript reads package.json fields
    # during module resolution. CompilerInputsInfo.types caches transitive_types for
    # gather_types, so it must have the package.json too.
    for field, files in [
        ("JsInfo.sources", jsinfo.sources),
        ("JsInfo.transitive_sources", jsinfo.transitive_sources),
        ("JsInfo.types", jsinfo.types),
        ("JsInfo.transitive_types", jsinfo.transitive_types),
        ("CompilerInputsInfo.types", analysistest.target_under_test(env)[CompilerInputsInfo].types),
    ]:
        paths = [f.path for f in files.to_list()]
        asserts.true(
            env,
            len([p for p in paths if p.endswith("/package.json")]) == 1,
            "expected the package.json dep in {}, got: {}".format(field, paths),
        )

    return analysistest.end(env)

_ts_config_jsinfo_has_deps_test = analysistest.make(_ts_config_jsinfo_has_deps_test_impl)

def _ts_config_jsinfo_has_transitive_deps_test_impl(ctx):
    """Same as above, for a package.json attached to a ts_config further up the extends chain."""
    env = analysistest.begin(ctx)
    jsinfo = analysistest.target_under_test(env)[JsInfo]

    for field, files in [
        ("JsInfo.transitive_sources", jsinfo.transitive_sources),
        ("JsInfo.transitive_types", jsinfo.transitive_types),
        ("CompilerInputsInfo.types", analysistest.target_under_test(env)[CompilerInputsInfo].types),
    ]:
        paths = [f.path for f in files.to_list()]
        asserts.true(
            env,
            len([p for p in paths if p.endswith("/package.json")]) == 1,
            "expected the package.json dep in {}, got: {}".format(field, paths),
        )

    # The package.json belongs to the extended ts_config, not this one.
    paths = [f.path for f in jsinfo.sources.to_list() + jsinfo.types.to_list()]
    asserts.false(
        env,
        [p for p in paths if p.endswith("/package.json")],
        "expected no package.json in JsInfo.sources/types of the extending ts_config, got: {}".format(paths),
    )

    return analysistest.end(env)

_ts_config_jsinfo_has_transitive_deps_test = analysistest.make(_ts_config_jsinfo_has_transitive_deps_test_impl)

def _fake_npm_package_impl(ctx):
    # Stands in for a linked npm package such as //:node_modules/@tsconfig/node18: its
    # files are default outputs and npm_sources, never first-party sources.
    out = ctx.actions.declare_file(ctx.label.name + "/package.json")
    ctx.actions.write(out, """{"name": "fake"}""")
    return [
        DefaultInfo(files = depset([out])),
        js_info(
            target = ctx.label,
            npm_sources = depset([out]),
        ),
    ]

_fake_npm_package = rule(implementation = _fake_npm_package_impl)

def _ts_config_jsinfo_provider_deps_test_impl(ctx):
    """Asserts deps carrying JsInfo don't become the ts_config's own sources or types."""
    env = analysistest.begin(ctx)
    jsinfo = analysistest.target_under_test(env)[JsInfo]

    def basenames(files):
        return [f.short_path.split("/")[-1] for f in files.to_list()]

    sources = [f.short_path for f in jsinfo.sources.to_list()]
    asserts.equals(env, 1, len(sources), "expected only the tsconfig in JsInfo.sources, got: {}".format(sources))
    asserts.true(env, sources[0].endswith("/src_tsconfig.json"), sources[0])
    asserts.equals(env, [], basenames(jsinfo.types))

    asserts.true(env, "dep_lib.js" in basenames(jsinfo.transitive_sources))
    asserts.true(env, "dep_lib.d.ts" in basenames(jsinfo.transitive_types))

    npm_paths = [f.short_path for f in jsinfo.npm_sources.to_list()]
    asserts.true(
        env,
        [p for p in npm_paths if p.endswith("fake_npm_package/package.json")],
        "expected the npm package in JsInfo.npm_sources, got: {}".format(npm_paths),
    )
    for field, files in [("transitive_sources", jsinfo.transitive_sources), ("transitive_types", jsinfo.transitive_types)]:
        paths = [f.short_path for f in files.to_list()]
        asserts.false(
            env,
            [p for p in paths if "fake_npm_package" in p],
            "expected the npm package outside JsInfo.{}, got: {}".format(field, paths),
        )

    return analysistest.end(env)

_ts_config_jsinfo_provider_deps_test = analysistest.make(_ts_config_jsinfo_provider_deps_test_impl)
