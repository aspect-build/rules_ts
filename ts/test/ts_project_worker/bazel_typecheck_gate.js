'use strict';

// Run from the workspace root, outside Bazel: a nested Bazel server in a Bazel test is not hermetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const packagePath = 'ts/test/ts_project_worker';
const workspace = path.resolve(__dirname, '../../..');
const flags = new Map(process.argv.slice(2).map(arg => {
    const match = /^--(bazel|output-base)=(.+)$/.exec(arg);
    if (!match) throw new Error(`Unknown argument: ${arg}`);
    return [match[1], match[2]];
}));
assert.equal(flags.size, 2, 'Pass --bazel=/absolute/path and --output-base=/fresh/absolute/path');
const bazel = flags.get('bazel');
const outputBase = flags.get('output-base');
assert(path.isAbsolute(bazel) && fs.statSync(bazel).isFile(), 'Bazel must be an absolute file path');
assert(path.isAbsolute(outputBase) && !fs.existsSync(outputBase),
    'The output base must be an absolute, fresh path (never reuse a cached success)');
assert(!outputBase.startsWith(workspace + path.sep), 'Keep the output base outside the workspace');

const symlinkPrefix = path.join(outputBase, 'links/bazel-');
fs.mkdirSync(path.dirname(symlinkPrefix), { recursive: true });
const startup = [`--output_base=${outputBase}`];
const buildFlags = ['--jobs=4', '--color=no', '--curses=no', '--lockfile_mode=off',
    `--symlink_prefix=${symlinkPrefix}`, '--experimental_darwin_sandbox_clone_private_workers'];
function bazelCommand(command, args) {
    const result = spawnSync(bazel, [...startup, command, ...args], {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 120000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.signal) throw new Error(`Bazel ${command} did not finish: ${result.error || result.signal}`);
    return { status: result.status, stdout: result.stdout, log: result.stdout + result.stderr };
}

const info = bazelCommand('info', ['--lockfile_mode=off', `--symlink_prefix=${symlinkPrefix}`, 'bazel-bin']);
assert.equal(info.status, 0, info.log);
const bin = info.stdout.trim().split('\n').at(-1);
assert(bin.startsWith(outputBase + path.sep), `Unexpected bazel-bin: ${bin}`);

function build(name, { succeeds, message } = {}) {
    const result = bazelCommand('build', [...buildFlags, '--', `//${packagePath}:${name}_marker`]);
    const marker = path.join(bin, packagePath, `${name}.typecheck${name.startsWith('stock_') ? '' : '.ok'}`);
    assert.equal(result.status === 0, succeeds, `${name}: unexpected exit ${result.status}\n${result.log}`);
    if (succeeds) {
        if (name.startsWith('stock_')) {
            assert(fs.statSync(marker).isDirectory(), `${name}: missing stock typecheck marker`);
            assert.deepEqual(fs.readdirSync(marker), [], `${name}: stock typecheck emitted files`);
        } else {
            assert.match(result.log, /1 worker\b/, `${name}: expected a real worker action`);
            assert.equal(fs.readFileSync(marker, 'utf8'), 'typecheck ok\n');
        }
    } else {
        assert.match(result.log, /failed: [^\n]*TsProjectCheck\b/, `${name}: expected a check action failure`);
        if (message) assert.match(result.log, message, `${name}: wrong failure`);
        if (name.startsWith('stock_')) {
            // Stock tsc creates its declared tree artifact before reporting diagnostics.
            if (fs.existsSync(marker)) assert.deepEqual(fs.readdirSync(marker), [], `${name}: emitted outputs on failure`);
        } else {
            assert.equal(fs.existsSync(marker), false, `${name}: published a failed marker`);
        }
    }
    console.log(`${name}: exit ${result.status}, ${name.startsWith('stock_') ? 'output empty' :
        `marker ${succeeds ? 'present' : 'absent'}`}`);
    return result.log;
}

// Compare every compiler diagnostic, not Bazel's sandbox paths or rule target names.
function diagnostics(log) {
    return log.split('\n').flatMap(line => {
        const located = /([^/\\\s]+\.tsx?)\((\d+),(\d+)\): error (TS\d+): (.+)$/.exec(line);
        if (located) {
            return [`${located[1]}:${located[2]}:${located[3]} ${located[4]}: ${located[5].trim()}`];
        }
        const unlocated = /^error (TS\d+): (.+)$/.exec(line.trim());
        return unlocated ? [`${unlocated[1]}: ${unlocated[2].trim()}`] : [];
    });
}

const stock = build('stock_typecheck_bad', { succeeds: false, message: /TS2322/ });
const clone = build('clone_private_typecheck_bad', { succeeds: false, message: /TS2322/ });
assert.deepEqual(diagnostics(stock), ['clone_private_typecheck_bad.ts:1:7 TS2322: Type \'number\' is not assignable to type \'string\'.'],
    `Unexpected stock diagnostics:\n${stock}`);
assert.deepEqual(diagnostics(clone), diagnostics(stock), `Clone diagnostics differ:\n${clone}`);
console.log(`stock/clone diagnostics match: ${diagnostics(clone).join(', ')}`);

if (fs.existsSync(path.join(workspace, packagePath, 'CASE.ts'))) {
    assert(fs.existsSync(path.join(workspace, packagePath, 'SECRET.ts')),
        'Negative fixture requires a host-only secret.ts');
    const stockCase = build('stock_case_import', { succeeds: true });
    const cloneCase = build('clone_private_case_import', { succeeds: true });
    assert.deepEqual(diagnostics(stockCase), [], `Unexpected stock case diagnostics:\n${stockCase}`);
    assert.deepEqual(diagnostics(cloneCase), diagnostics(stockCase),
        `Clone case diagnostics differ:\n${cloneCase}`);

    const stockUndeclared = build('stock_case_undeclared', { succeeds: false, message: /TS2307/ });
    const cloneUndeclared = build('clone_private_case_undeclared', { succeeds: false, message: /TS2307/ });
    const missing = diagnostics(stockUndeclared);
    assert.equal(missing.length, 1, `Unexpected stock undeclared diagnostics:\n${stockUndeclared}`);
    assert.match(missing[0], /^case_undeclared\.ts:\d+:\d+ TS2307: Cannot find module '\.\/SECRET'/);
    assert.deepEqual(diagnostics(cloneUndeclared), missing,
        `Clone exposed an undeclared path or changed diagnostics:\n${cloneUndeclared}`);
    console.log('stock/clone case import and undeclared-path diagnostics match');
} else {
    console.log('Skipping case import action parity on a case-sensitive host filesystem');
}

build('clone_private_typecheck_unsupported_arg', {
    succeeds: false, message: /Unsupported typecheck option: --watch/,
});
build('clone_private_typecheck_unsupported_config', {
    succeeds: false, message: /Unsupported typecheck config: incremental/,
});
build('clone_private_typecheck_default_libs', { succeeds: true });
build('clone_private_typecheck_explicit_ts_libs', { succeeds: true });
console.log('clone-private Bazel typecheck gate passed');
