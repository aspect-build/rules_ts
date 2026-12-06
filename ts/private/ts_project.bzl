"ts_project rule"

load("@aspect_rules_js//js:libs.bzl", "js_binary_lib", "js_lib_helpers")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@bazel_lib//lib:copy_file.bzl", "copy_file_action")
load("@bazel_lib//lib:copy_to_bin.bzl", "COPY_FILE_TO_BIN_TOOLCHAINS", "copy_file_to_bin_action", "copy_files_to_bin_actions")
load("@bazel_lib//lib:paths.bzl", "to_output_relative_path")
load("@bazel_lib//lib:resource_sets.bzl", "resource_set", "resource_set_attr")
load("@bazel_skylib//lib:dicts.bzl", "dicts")
load(":compiler_inputs.bzl", "CompilerInputsInfo", "gather_npm_sources", "gather_types", "without_declaration_maps")
load(":options.bzl", "OptionsInfo", "transpiler_selection_required")
load(":ts_config.bzl", "TsConfigInfo")
load(":ts_lib.bzl", "COMPILER_OPTION_ATTRS", "OUTPUT_ATTRS", "STD_ATTRS", _lib = "lib")
load(":ts_validate_options.bzl", _validate_lib = "lib")

_NODE_TOOLCHAIN_TYPE = "@rules_nodejs//nodejs:toolchain_type"

def _tsconfig_deps(target):
    return target[CompilerInputsInfo].tsconfig_deps if CompilerInputsInfo in target else without_declaration_maps(target[TsConfigInfo].deps)

def _gather_transitive_typecheck_from_output_group_infos(typecheck_outs, targets):
    files_depsets = [
        target[OutputGroupInfo].transitive_typecheck
        for target in targets
        if OutputGroupInfo in target and "transitive_typecheck" in target[OutputGroupInfo]
    ]
    return depset(typecheck_outs, transitive = files_depsets)

def _gather_tsconfig_deps(ctx):
    tsconfig = copy_file_to_bin_action(ctx, ctx.file.tsconfig)

    deps = []
    if TsConfigInfo in ctx.attr.tsconfig:
        deps.append(_tsconfig_deps(ctx.attr.tsconfig))

    config_npm_sources = gather_npm_sources([ctx.attr.tsconfig])
    deps.append(depset(transitive = [gather_types([ctx.attr.tsconfig]), config_npm_sources]))

    # When TypeScript builds a composite project, our compilation will want to read the tsconfig.json of
    # composite projects we reference.
    # Otherwise we'd get an error like
    # examples/project_references/lib_b/tsconfig.json(5,9): error TS6053:
    # File 'execroot/aspect_rules_ts/bazel-out/k8-fastbuild/bin/examples/project_references/lib_a/tsconfig.json' not found.
    if ctx.attr.composite:
        deps.extend([
            _tsconfig_deps(dep)
            for dep in ctx.attr.deps
            if TsConfigInfo in dep
        ])

    return tsconfig, depset([tsconfig], transitive = deps), config_npm_sources

def _ts_project_impl(ctx):
    """Creates the action which spawns `tsc`.

    This function has two extra arguments that are particular to how it's called
    within build_bazel_rules_nodejs and @bazel/typescript npm package.
    Other TS rule implementations wouldn't need to pass these:

    Args:
        ctx: starlark rule execution context

    Returns:
        list of providers
    """
    options = ctx.attr._options[OptionsInfo]

    for src in ctx.files.srcs:
        if src.is_directory:
            fail("srcs of a ts_project should be files not directories")

    srcs_inputs = copy_files_to_bin_actions(ctx, ctx.files.srcs)
    tsconfig, tsconfig_transitive_deps, config_npm_sources = _gather_tsconfig_deps(ctx)

    srcs = _lib.files_relative_to_package(ctx, srcs_inputs)

    srcs_deps = ctx.attr.srcs + ctx.attr.deps
    compiler_types = gather_types(srcs_deps)
    compiler_npm_sources = gather_npm_sources(srcs_deps)

    # tsconfig_transitive_deps are already outputs of copy-to-bin actions (see _gather_tsconfig_deps),
    # so there is no need to pass them through copy_files_to_bin_actions again.
    tsc_inputs_depset = depset(srcs_inputs, transitive = [tsconfig_transitive_deps])
    tsc_transitive_inputs_depset = depset(srcs_inputs, transitive = [
        compiler_types,
        compiler_npm_sources,
        tsconfig_transitive_deps,
    ])

    # Recalculate outputs inside the rule implementation.
    # The outs are first calculated in the macro in order to try to predetermine outputs so they can be declared as
    # outputs on the rule. This provides the benefit of being able to reference an output file with a label.
    # However, it is not possible to evaluate files in outputs of other rules such as filegroup, therefore the outs are
    # recalculated here.
    typings_out_dir = ctx.attr.declaration_dir or ctx.attr.out_dir

    outs = _lib.calculate_outs(
        srcs = srcs,
        out_dir = ctx.attr.out_dir,
        typings_out_dir = typings_out_dir,
        root_dir = ctx.attr.root_dir,
        allow_js = ctx.attr.allow_js,
        resolve_json_module = ctx.attr.resolve_json_module,
        preserve_jsx = ctx.attr.preserve_jsx,
        emit_declaration_only = ctx.attr.emit_declaration_only,
        source_map = ctx.attr.source_map,
        declaration = ctx.attr.declaration,
        composite = ctx.attr.composite,
        declaration_map = ctx.attr.declaration_map,
        emit_js = not ctx.attr.no_emit and ctx.attr.transpile != 0,
        emit_dts = not ctx.attr.no_emit and not ctx.attr.declaration_transpile,
    )

    # js+map file outputs
    js_outs = _lib.declare_outputs(ctx, outs.js_outs)
    map_outs = _lib.declare_outputs(ctx, outs.map_outs)

    # dts+map file outputs
    typings_outs = _lib.declare_outputs(ctx, outs.typings_outs)
    typing_maps_outs = _lib.declare_outputs(ctx, outs.typing_maps_outs)

    validation_outs = []
    if ctx.attr.validate:
        validation_outs.extend(_validate_lib.validation_action(ctx, tsconfig, tsconfig_transitive_deps))
        _lib.validate_tsconfig_dirs(ctx.attr.root_dir, ctx.attr.out_dir, typings_out_dir)

    typecheck_outs = []

    executable = ctx.executable.tsc
    clone_typecheck = ctx.attr.clone_private_typecheck
    clone_node = None
    if clone_typecheck:
        if not ctx.file.clone_private_typecheck_typescript:
            fail("clone_private_typecheck requires a direct TypeScript .js tool")
        clone_node = ctx.executable.clone_private_typecheck_node
        if not clone_node:
            node_toolchain = ctx.toolchains[_NODE_TOOLCHAIN_TYPE]
            if node_toolchain and hasattr(node_toolchain, "nodeinfo") and hasattr(node_toolchain.nodeinfo, "node"):
                clone_node = node_toolchain.nodeinfo.node
        if type(clone_node) != "File" or clone_node.basename != "node":
            fail("clone_private_typecheck requires a direct Node binary named node via clone_private_typecheck_node or the rules_nodejs toolchain's NodeInfo.node; wrappers and path-only toolchains are not supported")

    common_args = []

    # Add all arguments from options first to allow users override them via args.
    common_args.extend(options.args)

    # Add user specified arguments *before* rule supplied arguments
    common_args.extend(ctx.attr.args)

    if ctx.attr.out_dir or ctx.attr.root_dir:
        # TODO: add validation that excludes is non-empty in this case, as passing the --outDir or --declarationDir flag
        # to TypeScript causes it to set a default for excludes such that it won't find our sources that were copied-to-bin.
        # See https://github.com/microsoft/TypeScript/issues/59036 and https://github.com/aspect-build/rules_ts/issues/644
        common_args.extend([
            "--outDir",
            _lib.join(ctx.label.workspace_root, ctx.label.package, ctx.attr.out_dir),
        ])

        if len(typings_outs) > 0:
            common_args.extend([
                "--declarationDir",
                _lib.join(ctx.label.workspace_root, ctx.label.package, typings_out_dir),
            ])

    tsconfig_path = to_output_relative_path(tsconfig)
    common_args.extend([
        "--project",
        tsconfig_path,
        "--rootDir",
        _lib.calculate_root_dir(ctx),
    ])

    assets_outs = []
    asset_paths = _lib.files_relative_to_package(ctx, ctx.files.assets)
    for a, a_path in zip(ctx.files.assets, asset_paths):
        a_out = _lib.to_out_path(a_path, ctx.attr.out_dir, ctx.attr.root_dir)
        if a.is_source or a_path != a_out:
            asset = ctx.actions.declare_file(a_out)
            copy_file_action(ctx, a, asset)
            assets_outs.append(asset)
        else:
            assets_outs.append(a)

    outputs = js_outs + map_outs + typings_outs + typing_maps_outs
    if ctx.outputs.buildinfo_out:
        common_args.extend(["--tsBuildInfoFile", to_output_relative_path(ctx.outputs.buildinfo_out)])
        outputs.append(ctx.outputs.buildinfo_out)

    should_generate_tsc_trace = options.generate_tsc_trace or ctx.attr.generate_trace

    output_sources = js_outs + map_outs + assets_outs + ctx.files.pretranspiled_js
    output_types = typings_outs + typing_maps_outs + ctx.files.pretranspiled_dts

    # Add JS inputs that collide with outputs (see #250).
    #
    # Unfortunately this duplicates logic in ts_lib.calculate_outs:
    # files collide iff the following conditions are met:
    # - They are files not renamed when transpiled (ext in [js, json])
    # - out_dir == root_dir
    #
    # The duplication is hard to avoid, since calculate_outs works on path strings
    # (so it also works in the macro), but we need Files here.
    if ctx.attr.out_dir == ctx.attr.root_dir:
        for s in srcs_inputs:
            if _lib.is_js_src(s.path, ctx.attr.allow_js, ctx.attr.resolve_json_module):
                output_sources.append(s)

    # Add .d.ts inputs which are never emitted by tsc.
    for s in srcs_inputs:
        if _lib.is_typings_src(s.path):
            output_types.append(s)

    is_root_module = ctx.label.workspace_root == ""

    # Make sure the user has acknowledged that transpiling is slow for ts_project() targets in the root module.
    if is_root_module and len(outputs) > 0 and ctx.attr.transpile == -1 and not ctx.attr.emit_declaration_only and not options.default_to_tsc_transpiler:
        fail(transpiler_selection_required)

    # What tsc will be emitting
    use_tsc_for_js = len(js_outs) > 0
    use_tsc_for_dts = len(typings_outs) > 0
    if clone_typecheck and not ctx.attr.isolated_typecheck and (use_tsc_for_js or use_tsc_for_dts):
        fail("clone_private_typecheck requires a separate TsProjectCheck action")

    # Special case where there are no source outputs so we add output_types to the default outputs.
    default_outputs = output_sources if len(output_sources) else output_types

    # Use a separate non-emitting action for type-checking when:
    #  - a isolated typechecking action was explicitly requested
    #  or
    #  - not invoking tsc for output files at all
    if ctx.attr.isolated_typecheck or not (use_tsc_for_js or use_tsc_for_dts):
        typecheck_outputs = []

        # Clone-private workers publish a file from WorkResponse.inline_output.
        typecheck_output = ctx.actions.declare_file(ctx.attr.name + ".typecheck.ok") if clone_typecheck else ctx.actions.declare_directory(ctx.attr.name + ".typecheck")
        typecheck_outs.append(typecheck_output)
        typecheck_outputs.append(typecheck_output)

        typecheck_arguments = ctx.actions.args()
        typecheck_arguments.add_all(common_args)

        typecheck_arguments.add("--noEmit")

        if should_generate_tsc_trace:
            tsc_trace_dir = ctx.actions.declare_directory(ctx.attr.name + "_trace")
            typecheck_outputs.append(tsc_trace_dir)
            typecheck_arguments.add_all(["--generateTrace", to_output_relative_path(tsc_trace_dir)])

        progress_message = ctx.attr.isolated_typecheck_progress_message.format(
            label = ctx.label,
            tsconfig_path = tsconfig_path,
        )

        if clone_typecheck:
            if should_generate_tsc_trace or ctx.outputs.buildinfo_out:
                fail("clone_private_typecheck cannot generate trace or build-info outputs")
            adapter_tool = ctx.actions.declare_file(ctx.attr.name + "_clone_worker.js")
            typescript_tool = ctx.actions.declare_file(ctx.attr.name + "_typescript/lib/typescript.js")
            copy_args = ctx.actions.args()
            copy_args.add(ctx.file._clone_private_typecheck_adapter.path)
            copy_args.add(adapter_tool.path)
            copy_args.add(ctx.file.clone_private_typecheck_typescript.path)
            copy_args.add(typescript_tool.path)
            lib_tools = []
            lib_names = {"typescript.js": True}
            for lib in ctx.files.clone_private_typecheck_libs:
                if lib.basename in lib_names:
                    fail("clone_private_typecheck_libs output collides with another TypeScript tool: " + lib.basename)
                lib_names[lib.basename] = True
                lib_tool = ctx.actions.declare_file(ctx.attr.name + "_typescript/lib/" + lib.basename)
                copy_args.add(lib.path)
                copy_args.add(lib_tool.path)
                lib_tools.append(lib_tool)
            ctx.actions.run(
                executable = clone_node,
                inputs = [ctx.file._clone_private_typecheck_adapter, ctx.file.clone_private_typecheck_typescript] + ctx.files.clone_private_typecheck_libs,
                outputs = [adapter_tool, typescript_tool] + lib_tools,
                arguments = [
                    "-e",
                    """\
const fs = require("fs");
const path = require("path");
for (let i = 1; i < process.argv.length; i += 2) {
  const output = process.argv[i + 1];
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(process.argv[i], output);
}
""",
                    "--",
                    copy_args,
                ],
                mnemonic = "TsProjectCopyTools",
            )
            manifest = ctx.actions.declare_file(ctx.attr.name + ".clone_typecheck.json")
            ctx.actions.write(manifest, json.encode({
                "bindir": ctx.bin_dir.path,
                "typescript": typescript_tool.path,
                "output": typecheck_output.path,
                "args": common_args + ["--noEmit"],
            }))
            request_args = ctx.actions.args()
            request_args.add("--project=" + tsconfig.path)
            request_args.add("--output=" + typecheck_output.path)
            request_args.use_param_file("@%s", use_always = True)
            request_args.set_param_file_format("multiline")
            ctx.actions.run(
                executable = clone_node,
                tools = [adapter_tool, typescript_tool] + lib_tools,
                inputs = depset([manifest], transitive = [tsc_transitive_inputs_depset]),
                outputs = [typecheck_output],
                arguments = [
                    "--preserve-symlinks-main",
                    adapter_tool.path,
                    "--imports",
                    "--cohort=" + str(ctx.label),
                    "--manifest=" + manifest.path,
                    "--inline-output",
                    "--private-input-root=../../inputs",
                    request_args,
                ],
                env = {"BAZEL_BINDIR": ".", "TMPDIR": "/tmp"},
                mnemonic = "TsProjectCheck",
                execution_requirements = {
                    "supports-workers": "1",
                    "requires-worker-protocol": "proto",
                    "supports-darwin-clone-private-worker-bootstrap": "1",
                    "supports-darwin-clone-private-input-namespace": "1",
                    "supports-darwin-clone-private-sparse-typecheck": "1",
                    "no-remote": "1",
                },
                resource_set = resource_set(ctx.attr),
                progress_message = progress_message,
            )
        else:
            js_binary_lib.run_binary_action(
                ctx = ctx,
                executable = executable,
                inputs = tsc_transitive_inputs_depset,
                arguments = [typecheck_arguments],
                outputs = typecheck_outputs,
                mnemonic = "TsProjectCheck",
                execution_requirements = {"supports-path-mapping": "1"},
                resource_set = resource_set(ctx.attr),
                progress_message = progress_message,
                use_default_shell_env = True,
            )
    else:
        # When tsc emits js but no dts, js_outs are the only artifact proving tsc ran and type-checked.
        typecheck_outs.extend(output_types if output_types else js_outs)

    if use_tsc_for_js or use_tsc_for_dts:
        tsc_emit_arguments = ctx.actions.args()
        tsc_emit_arguments.add_all(common_args)

        # Type-checking is done async as a separate action and can be skipped.
        if ctx.attr.isolated_typecheck:
            tsc_emit_arguments.add("--noCheck")
            tsc_emit_arguments.add("--skipLibCheck")
            tsc_emit_arguments.add("--noResolve")

        if not use_tsc_for_js:
            # Not emitting js
            tsc_emit_arguments.add("--emitDeclarationOnly")

        elif not use_tsc_for_dts:
            # Not emitting declarations
            tsc_emit_arguments.add("--declaration", "false")

        if should_generate_tsc_trace and not ctx.attr.isolated_typecheck:
            tsc_trace_dir = ctx.actions.declare_directory(ctx.attr.name + "_trace")
            outputs.append(tsc_trace_dir)
            tsc_emit_arguments.add_all(["--generateTrace", to_output_relative_path(tsc_trace_dir)])

        inputs_depset = tsc_inputs_depset if ctx.attr.isolated_typecheck else tsc_transitive_inputs_depset

        progress_message = ctx.attr.build_progress_message.format(
            label = ctx.label,
            tsconfig_path = tsconfig_path,
            # Internal replacement for the default message; mentioning what is being emitted if not both
            emit_part = "" if use_tsc_for_dts and use_tsc_for_js else " (dts)" if use_tsc_for_dts else " (js)",
            # Internal replacement for the default message; mention type-checking if done in this action
            type_check_part = " & type-checking" if not ctx.attr.isolated_typecheck else "",
        )

        js_binary_lib.run_binary_action(
            ctx = ctx,
            executable = executable,
            inputs = inputs_depset,
            arguments = [tsc_emit_arguments],
            outputs = outputs,
            mnemonic = "TsProjectEmit" if ctx.attr.isolated_typecheck else "TsProject",
            execution_requirements = {"supports-path-mapping": "1"},
            resource_set = resource_set(ctx.attr),
            progress_message = progress_message,
            use_default_shell_env = True,
        )

    transitive_sources = js_lib_helpers.gather_transitive_sources(output_sources, srcs_deps)

    transitive_types = js_lib_helpers.gather_transitive_types(output_types, srcs_deps)

    transitive_typecheck = _gather_transitive_typecheck_from_output_group_infos(typecheck_outs, ctx.attr.deps)

    npm_sources = js_lib_helpers.gather_npm_sources(
        srcs = ctx.attr.srcs + [ctx.attr.tsconfig],
        deps = ctx.attr.deps,
    )

    npm_package_store_infos = js_lib_helpers.gather_npm_package_store_infos(
        targets = ctx.attr.srcs + ctx.attr.data + ctx.attr.deps,
    )

    output_types_depset = depset(output_types)
    output_sources_depset = depset(output_sources)

    if options.validation_typecheck:
        validation_outs.extend(typecheck_outs)

    # Align runfiles config with rules_js js_library() to align behaviour, do not set attributes
    # unless explicitly overriding the rules_js defaults.
    # See https://github.com/aspect-build/rules_js/blob/v2.1.0/js/private/js_library.bzl#L241-L254
    runfiles = js_lib_helpers.gather_runfiles(
        ctx = ctx,
        data = ctx.attr.data,
        deps = srcs_deps,
        data_files = ctx.files.data,
        copy_data_files_to_bin = True,  # NOTE: configurable (default true) in js_library()
        no_copy_to_bin = [],  # NOTE: configurable (default []) in js_library()
    ).merge(ctx.runfiles(transitive_files = depset(transitive = [output_sources_depset])))

    providers = [
        DefaultInfo(
            files = depset(default_outputs),
            runfiles = runfiles,
        ),
        js_info(
            target = ctx.label,
            sources = output_sources_depset,
            types = output_types_depset,
            transitive_sources = transitive_sources,
            transitive_types = transitive_types,
            npm_sources = npm_sources,
            npm_package_store_infos = npm_package_store_infos,
        ),
        CompilerInputsInfo(
            types = depset(transitive = [without_declaration_maps(depset(output_types)), compiler_types]),
            npm_sources = depset(transitive = [compiler_npm_sources, config_npm_sources]),
            tsconfig_deps = tsconfig_transitive_deps,
        ),
        TsConfigInfo(deps = tsconfig_transitive_deps),
        OutputGroupInfo(
            types = output_types_depset,
            typecheck = depset(typecheck_outs),
            transitive_typecheck = transitive_typecheck,
            # make the inputs to the tsc action available for analysis testing
            _action_inputs = tsc_transitive_inputs_depset,
            # https://bazel.build/extending/rules#validations_output_group
            # "hold the otherwise unused outputs of validation actions"
            _validation = validation_outs,
        ),
        coverage_common.instrumented_files_info(
            ctx,
            source_attributes = ["srcs"],
            dependency_attributes = ["deps"],
            extensions = ["ts", "tsx"],
        ),
    ]

    return providers

lib = struct(
    implementation = _ts_project_impl,
    attrs = dicts.add(COMPILER_OPTION_ATTRS, STD_ATTRS, OUTPUT_ATTRS, resource_set_attr),
)

ts_project = rule(
    doc = """Implementation rule behind the ts_project macro.
    Most users should use [ts_project](#function-ts_project) instead.

    This skips conveniences like validation of the tsconfig attributes, default settings
    for srcs and tsconfig, and pre-declaring output files.
    """,
    implementation = lib.implementation,
    attrs = lib.attrs,
    provides = [JsInfo],
    toolchains = COPY_FILE_TO_BIN_TOOLCHAINS + [config_common.toolchain_type(_NODE_TOOLCHAIN_TYPE, mandatory = False)],
)
