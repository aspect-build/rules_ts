'use strict';

// Opt-in whole-Bazel timing, not a bazel test: each measured invocation is a fresh source edit.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const relativePackage = 'ts/test/clone_private_perf';
const root = path.resolve(__dirname, '../../..');
const source = path.join(__dirname, 'case.ts');
const baseline = 'export const values: ReadonlyArray<number> = [1, 2, 3];\n' +
    'export const total: number = values.reduce((sum, value) => sum + value, 0);\n';
const options = new Map();
for (const arg of process.argv.slice(2)) {
    const match = /^--(bazel|output-base|results)=(.+)$/.exec(arg);
    if (!match) throw new Error(`Unknown argument: ${arg}`);
    if (options.has(match[1])) throw new Error(`Duplicate argument: ${match[1]}`);
    options.set(match[1], match[2]);
}

assert.equal(options.size, 3, 'Pass --bazel, --output-base, and --results as absolute paths');
const bazel = options.get('bazel');
const outputBase = options.get('output-base');
const results = options.get('results');
assert(path.isAbsolute(bazel) && fs.statSync(bazel).isFile(), 'Bazel must be an absolute binary path');
assert(path.isAbsolute(outputBase) && !fs.existsSync(outputBase), 'Use a fresh, nonexistent output base');
assert(!outputBase.startsWith(root + path.sep), 'The output base must be outside the workspace');
assert(path.isAbsolute(results) && path.dirname(results) === __dirname && !fs.existsSync(results),
    'Results must be a new file directly in this fixture directory');
assert.equal(process.platform, 'darwin', 'Clone-private timing requires Darwin');
assert.equal(process.arch, 'arm64', 'Clone-private timing requires arm64');
assert.equal(fs.readFileSync(source, 'utf8'), baseline, 'Refusing to overwrite a modified fixture source');
function bazelHash() {
    return crypto.createHash('sha256').update(fs.readFileSync(bazel)).digest('hex');
}
const binarySha256 = bazelHash();
const runId = crypto.randomUUID();
const logDir = path.join(outputBase, 'perf-logs');
const symlinkPrefix = path.join(outputBase, 'links/bazel-');
const startup = [`--output_base=${outputBase}`];
const buildFlags = ['--jobs=4', '--color=no', '--curses=no', '--lockfile_mode=off',
    `--symlink_prefix=${symlinkPrefix}`,
    '--noremote_accept_cached', '--noremote_upload_local_results',
    '--experimental_darwin_sandbox_clone_private_workers'];
const report = {
    schema: 1, bazel, binarySha256, outputBase, runId,
    measurement: 'whole bazel build wall milliseconds (client, analysis, execution)',
    runs: [],
};

function invoke(command, args) {
    assert.equal(bazelHash(), binarySha256, 'Bazel executable changed during measurement');
    const start = performance.now();
    const result = spawnSync(bazel, [...startup, command, ...args], {
        cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.signal) {
        throw new Error(`Bazel ${command} did not finish: ${result.error || result.signal}`);
    }
    return { status: result.status, stdout: result.stdout, log: result.stdout + result.stderr,
        elapsedMs: Math.round((performance.now() - start) * 1000) / 1000 };
}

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

function executionRecords(text) {
    const records = [];
    let start = -1;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === '{') {
            if (depth++ === 0) start = i;
        } else if (char === '}') {
            assert(depth > 0, 'Malformed execution log');
            if (--depth === 0) records.push(JSON.parse(text.slice(start, i + 1)));
        } else if (depth === 0 && !/\s/.test(char)) throw new Error('Unexpected execution log data');
    }
    assert.equal(depth, 0, 'Truncated execution log');
    assert(!quoted, 'Unclosed execution log string');
    return records;
}

function check(variant, phase, expectedError, bin) {
    const executionLog = path.join(logDir, `${phase}-${variant}.json`);
    const result = invoke('build', [...buildFlags, `--execution_log_json_file=${executionLog}`,
        '--', `//${relativePackage}:${variant}_check`]);
    assert.equal(result.status === 0, !expectedError, `${phase}/${variant}: unexpected exit\n${result.log}`);
    assert(fs.existsSync(executionLog), `${phase}/${variant}: no Bazel execution log\n${result.log}`);
    const spawns = executionRecords(fs.readFileSync(executionLog, 'utf8'));
    const checks = spawns.filter(spawn => spawn.mnemonic === 'TsProjectCheck');
    assert.equal(checks.length, 1, `${phase}/${variant}: expected one executed TsProjectCheck\n${result.log}`);
    const action = checks[0];
    const copyActions = spawns.filter(spawn => spawn.mnemonic === 'CopyFile' &&
        spawn.inputs?.some(input => input.path === `${relativePackage}/case.ts`));
    assert(copyActions.length <= 1, `${phase}/${variant}: unexpected source copies`);
    assert.equal(action.cacheHit, false, `${phase}/${variant}: cached check: ${action.runner}`);
    assert.equal(action.exitCode === 0, !expectedError, `${phase}/${variant}: action exit mismatch`);
    assert.match(action.runner, variant === 'clone' ? /worker/ : /darwin-sandbox/);
    const sourceSha256 = crypto.createHash('sha256').update(lastWritten).digest('hex');
    const sourceInput = action.inputs.find(input => input.path.endsWith(`/${relativePackage}/case.ts`));
    assert.equal(sourceInput?.digest?.hash, sourceSha256, `${phase}/${variant}: did not check edited source`);
    const marker = path.join(bin, relativePackage,
        `${variant}.typecheck${variant === 'clone' ? '.ok' : ''}`);
    const parsed = diagnostics(result.log);
    if (expectedError) {
        assert.match(result.log, /failed: [^\n]*TsProjectCheck\b/, result.log);
        assert.deepEqual(parsed.map(line => line.match(/TS\d+/)?.[0]), ['TS2322'], result.log);
        if (variant === 'clone') assert.equal(fs.existsSync(marker), false, 'Failed clone published marker');
    } else {
        assert.deepEqual(parsed, [], result.log);
        if (variant === 'clone') assert.equal(fs.readFileSync(marker, 'utf8'), 'typecheck ok\n');
        else {
            assert(fs.statSync(marker).isDirectory(), 'Stock typecheck output missing');
            assert.deepEqual(fs.readdirSync(marker), [], 'Stock noEmit typecheck emitted files');
        }
    }
    if (expectedError && variant === 'stock' && fs.existsSync(marker)) {
        assert.deepEqual(fs.readdirSync(marker), [], 'Failed stock typecheck emitted files');
    }
    const row = { phase, variant, elapsedMs: result.elapsedMs, exitStatus: result.status,
        diagnostics: parsed, runner: action.runner, actionCacheHit: action.cacheHit,
        actionExitCode: action.exitCode, sourceSha256,
        actionExecutionWallTime: action.metrics?.executionWallTime,
        sourceCopyWallTime: copyActions[0]?.metrics?.executionWallTime || null, executionLog };
    report.runs.push(row);
    console.log(`${phase} ${variant}: ${row.elapsedMs} ms, exit ${row.exitStatus}, ${row.runner}`);
    return row;
}

function pair(phase, expectedError, order, bin) {
    const first = check(order[0], phase, expectedError, bin);
    const second = check(order[1], phase, expectedError, bin);
    const stock = first.variant === 'stock' ? first : second;
    const clone = first.variant === 'clone' ? first : second;
    assert.equal(stock.exitStatus, clone.exitStatus, `${phase}: exit mismatch`);
    assert.deepEqual(stock.diagnostics, clone.diagnostics, `${phase}: diagnostic mismatch`);
}

let lastWritten = baseline;
function writeSource(next) {
    assert.equal(fs.readFileSync(source, 'utf8'), lastWritten,
        'Fixture source changed externally; refusing to overwrite it');
    fs.writeFileSync(source, next);
    lastWritten = next;
}
try {
    fs.mkdirSync(path.dirname(symlinkPrefix), { recursive: true });
    const info = invoke('info', ['--lockfile_mode=off', `--symlink_prefix=${symlinkPrefix}`, 'bazel-bin']);
    assert.equal(info.status, 0, info.log);
    const bin = info.stdout.trim().split('\n').at(-1);
    assert(bin.startsWith(outputBase + path.sep), `Unexpected bazel-bin: ${bin}`);
    fs.mkdirSync(logDir);
    pair('prime', false, ['stock', 'clone'], bin);
    const warmSourceHashes = new Set();
    for (let round = 1; round <= 6; round++) {
        const edited = baseline.replace('[1, 2, 3]', `[1, 2, ${round + 3}]`);
        const sourceHash = crypto.createHash('sha256').update(edited).digest('hex');
        assert(!warmSourceHashes.has(sourceHash), `warm-${round}: duplicate source`);
        warmSourceHashes.add(sourceHash);
        writeSource(edited);
        pair(`warm-${round}`, false, round % 2 ? ['stock', 'clone'] : ['clone', 'stock'], bin);
    }
    const invalid = baseline + `// diagnostic edit ${runId}\nexport const mismatch: string = 42;\n`;
    writeSource(invalid);
    pair('diagnostic', true, ['stock', 'clone'], bin);
    assert.equal(bazelHash(), binarySha256, 'Bazel executable changed during measurement');
    fs.writeFileSync(results, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(`Wrote ${results}; comparison is descriptive, not a speedup assertion`);
} finally {
    if (fs.readFileSync(source, 'utf8') === lastWritten) fs.writeFileSync(source, baseline);
    else throw new Error('Fixture source changed externally; refusing to overwrite it');
}
