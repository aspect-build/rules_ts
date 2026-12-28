# Copyright 2017 The Bazel Authors. All rights reserved.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#    http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"tsconfig.json files using extends"

load("@aspect_rules_js//js:libs.bzl", "js_lib_helpers")
load("@aspect_rules_js//js:providers.bzl", "JsInfo", "js_info")
load("@bazel_lib//lib:copy_to_bin.bzl", "COPY_FILE_TO_BIN_TOOLCHAINS", "copy_file_to_bin_action", "copy_files_to_bin_actions")
load("@bazel_lib//lib:paths.bzl", "relative_file")
load(":compiler_inputs.bzl", "CompilerInputsInfo", "gather_npm_sources", "gather_types", "without_declaration_maps")
load(":ts_lib.bzl", _lib = "lib")

TsConfigInfo = provider(
    doc = """Provides TypeScript configuration, in the form of a tsconfig.json file
        along with any transitively referenced tsconfig.json files chained by the
        "extends" feature""",
    fields = {
        "deps": "all tsconfig.json files needed to configure TypeScript",
    },
)

def _ts_config_impl(ctx):
    files = [copy_file_to_bin_action(ctx, ctx.file.src)]

    # The src may be a target carrying tsconfig dependencies of its own, such as another
    # ts_config, so gather from it as well as the direct deps.
    dep_targets = [ctx.attr.src] + ctx.attr.deps

    # Deps can include both plain files (e.g. package.json) and targets that carry JsInfo or
    # TsConfigInfo. Only the plain files belong to this target's own JsInfo sources/types; files
    # of provider-backed deps (another ts_config's tsconfig, a ts_project's outputs, an npm
    # package) reach consumers through the transitive and npm fields gathered below.
    # TypeScript still needs every dep file as a compile input, whatever provides it.
    all_dep_files = copy_files_to_bin_actions(ctx, ctx.files.deps)
    plain_dep_files = {
        f: True
        for dep in ctx.attr.deps
        if JsInfo not in dep and TsConfigInfo not in dep
        for f in dep[DefaultInfo].files.to_list()
    }
    dep_files = [
        copied
        for f, copied in zip(ctx.files.deps, all_dep_files)
        if f in plain_dep_files
    ]
    sources = files + dep_files

    # TypeScript reads package.json ("types"/"typings", "exports", "imports") while resolving
    # modules, so it is a type input too. Other plain files are sources only.
    types = [f for f in dep_files if f.basename == "package.json"]

    transitive_deps = [
        depset(all_dep_files),
        js_lib_helpers.gather_files_from_js_infos(
            targets = dep_targets,
            include_sources = True,
            include_types = True,
            include_transitive_sources = True,
            include_transitive_types = True,
            include_npm_sources = True,
        ),
    ]

    # TODO: now that ts_config.bzl provides a JsInfo, we should be able to remove TsConfigInfo in the future
    # since transitive files will now be passed through transitive_sources in JsInfo
    for dep in dep_targets:
        if TsConfigInfo in dep:
            transitive_deps.append(dep[TsConfigInfo].deps)

    transitive_sources = js_lib_helpers.gather_transitive_sources(sources, dep_targets)

    transitive_types = js_lib_helpers.gather_transitive_types(types, dep_targets)

    npm_sources = js_lib_helpers.gather_npm_sources(
        srcs = [],
        deps = dep_targets,
    )

    npm_package_store_infos = js_lib_helpers.gather_npm_package_store_infos(
        targets = dep_targets,
    )

    files_depset = depset(files)

    # tsconfig.json file won't be needed at runtime
    runfiles = js_lib_helpers.gather_runfiles(
        ctx = ctx,
        deps = dep_targets,
    )

    tsconfig_deps = depset(files, transitive = transitive_deps)

    return [
        DefaultInfo(
            files = files_depset,
            runfiles = runfiles,
        ),
        js_info(
            target = ctx.label,
            sources = depset(sources),
            types = depset(types),
            transitive_sources = transitive_sources,
            transitive_types = transitive_types,
            npm_sources = npm_sources,
            npm_package_store_infos = npm_package_store_infos,
        ),
        TsConfigInfo(deps = tsconfig_deps),
        CompilerInputsInfo(
            types = depset(types, transitive = [gather_types(dep_targets)]),
            npm_sources = gather_npm_sources(dep_targets),
            tsconfig_deps = without_declaration_maps(tsconfig_deps),
        ),
    ]

ts_config = rule(
    implementation = _ts_config_impl,
    attrs = {
        "deps": attr.label_list(
            doc = """Additional files TypeScript reads to configure the compilation.

            Typically tsconfig.json files referenced via `extends` (or `ts_config` targets
            providing them), and package.json files whose fields such as "type", "exports" or
            "imports" affect module resolution. Plain files become part of this target's
            `JsInfo.sources` (and package.json files also `JsInfo.types`); targets providing `JsInfo`,
            such as npm packages, are propagated through the transitive and npm fields.""",
            allow_files = True,
        ),
        "src": attr.label(
            doc = """The tsconfig.json file passed to the TypeScript compiler""",
            allow_single_file = True,
            mandatory = True,
        ),
    },
    doc = """Allows a tsconfig.json file to extend another file.

Normally, you just give a single `tsconfig.json` file as the tsconfig attribute
of a `ts_library` or `ts_project` rule. However, if your `tsconfig.json` uses the `extends`
feature from TypeScript, then the Bazel implementation needs to know about that
extended configuration file as well, to pass them both to the TypeScript compiler.
""",
    toolchains = COPY_FILE_TO_BIN_TOOLCHAINS,
)

def _bin_dir_path(file):
    # The short_path of a file in another repository is "../repo/file", but its path in the
    # bin directory is "external/repo/file".
    if file.short_path.startswith("../"):
        return "external/" + file.short_path.removeprefix("../")
    return file.short_path

def _relative_to(tsconfig, file):
    """The path of a file for use in the tsconfig, starting with "./" or "../"."""
    path = relative_file(_bin_dir_path(file), _bin_dir_path(tsconfig))
    return path if path.startswith("../") else "./" + path

def _write_tsconfig_rule(ctx):
    # TODO: is it useful to expand Make variables in the content?
    content = ctx.attr.content
    if ctx.attr.extends:
        # Unlike other paths in the tsconfig file, the "extends" property
        # is documented: "The path may use Node.js style resolution."
        # https://www.typescriptlang.org/tsconfig#extends
        # That means that we must start with explicit "./" segment.
        content = content.replace("__extends__", _relative_to(ctx.outputs.out, ctx.file.extends))

    # Compute the list of source files with paths relative to the generated tsconfig file.
    allow_js = ctx.attr.allow_js
    resolve_json_module = ctx.attr.resolve_json_module
    src_files = []
    for f in ctx.files.files:
        # Only include typescript source files
        if not _lib.is_ts_src(f.basename, allow_js, resolve_json_module, True):
            continue

        src_files.append(_relative_to(ctx.outputs.out, f))

    content = content.replace("\"__files__\"", str(src_files))
    ctx.actions.write(
        output = ctx.outputs.out,
        content = content,
    )
    return [DefaultInfo(files = depset([ctx.outputs.out]))]

write_tsconfig_rule = rule(
    implementation = _write_tsconfig_rule,
    attrs = {
        "content": attr.string(),
        "extends": attr.label(allow_single_file = True),
        "files": attr.label_list(allow_files = True),
        "out": attr.output(),
        "allow_js": attr.bool(),
        "resolve_json_module": attr.bool(),
    },
)

# Syntax sugar around skylib's write_file
def write_tsconfig(name, config, files, out, extends = None, allow_js = None, resolve_json_module = None, **kwargs):
    """Wrapper around bazel_skylib's write_file which understands tsconfig paths

    Args:
        name: name of the resulting write_file rule
        config: tsconfig dictionary
        files: list of input .ts files to put in the files[] array
        out: the file to write
        extends: a label for a tsconfig.json file to extend from, if any
        allow_js: value of the allowJs tsconfig property
        resolve_json_module: value of the resolveJsonModule tsconfig property
        **kwargs: Other common named parameters such as `tags` or `visibility`
    """
    if out.find("/") >= 0:
        fail("tsconfig should be generated in the package directory, to make relative pathing simple")

    if extends:
        config["extends"] = "__extends__"

    amended_config = struct(
        files = "__files__",
        **config
    )
    write_tsconfig_rule(
        name = name,
        files = files,
        extends = extends,
        content = json.encode(amended_config),
        out = out,
        allow_js = allow_js,
        resolve_json_module = resolve_json_module,
        **kwargs
    )
