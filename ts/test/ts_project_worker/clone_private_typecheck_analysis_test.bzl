"""Analysis-only checks that the clone-private marker is strictly opt-in."""

load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")

def _action_test_impl(ctx):
    env = analysistest.begin(ctx)
    target = analysistest.target_under_test(env)
    actions = analysistest.target_actions(env)
    checks = [action for action in actions if action.mnemonic == "TsProjectCheck"]
    copies = [action for action in actions if action.mnemonic == "TsProjectCopyTools"]
    asserts.equals(env, 1, len(checks))
    asserts.equals(env, 1 if ctx.attr.clone_private else 0, len(copies))
    outputs = target[OutputGroupInfo].typecheck.to_list()
    asserts.equals(env, 1, len(outputs))
    if outputs:
        asserts.equals(env, ctx.attr.clone_private, not outputs[0].is_directory)
        asserts.true(env, outputs[0].basename.endswith(".typecheck.ok" if ctx.attr.clone_private else ".typecheck"))
    if checks and ctx.attr.clone_private:
        asserts.equals(env, 1, len([f for f in checks[0].inputs.to_list() if f.basename.endswith(".clone_typecheck.json")]))
    return analysistest.end(env)

action_test = analysistest.make(
    _action_test_impl,
    attrs = {"clone_private": attr.bool()},
)
