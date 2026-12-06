'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const ts = require('typescript');
let adapter;
let workerModulePath;
try {
    workerModulePath = require.resolve('./clone_private_typecheck_worker.cjs');
    adapter = require(workerModulePath);
} catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes('clone_private_typecheck_worker')) {
        throw error;
    }
    workerModulePath = require.resolve('../../private/clone_private_typecheck_worker');
    adapter = require(workerModulePath);
}

function responseEntries(response) {
    let length = 0;
    let multiplier = 1;
    let offset = 0;
    while (true) {
        const byte = response[offset++];
        length += (byte & 127) * multiplier;
        if (!(byte & 128)) break;
        multiplier *= 128;
    }
    assert.equal(response.length - offset, length);
    return adapter.decodeFields(response.subarray(offset));
}

function responseFields(response) {
    return new Map(responseEntries(response));
}

function observedReads(response) {
    return responseEntries(response).filter(([number]) => number === 9)
        .map(([, value]) => new TextDecoder('utf-8', { fatal: true }).decode(value));
}

function wireVarint(value) {
    const bytes = [];
    do {
        bytes.push((value & 127) | (value >= 128 ? 128 : 0));
        value = Math.floor(value / 128);
    } while (value);
    return Buffer.from(bytes);
}

function wireVarint64(value) {
    value = BigInt.asUintN(64, BigInt(value));
    const bytes = [];
    do {
        const byte = Number(value & 127n);
        value >>= 7n;
        bytes.push(byte | (value ? 128 : 0));
    } while (value);
    return Buffer.from(bytes);
}

function wireField(number, value) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return Buffer.concat([wireVarint((number << 3) | 2), wireVarint(bytes.length), bytes]);
}

function wireNamespace(files, links = {}, { stagedFiles = [], sparseStage, collectReads } = {}) {
    return Buffer.concat([
        ...files.map(file => wireField(1, file)),
        ...Object.entries(links).map(([name, target]) => wireField(2, Buffer.concat([
            wireField(1, name), wireField(2, target),
        ]))),
        ...stagedFiles.map(file => wireField(3, file)),
        ...(sparseStage === undefined ? [] : [Buffer.from([32, sparseStage ? 1 : 0])]),
        ...(collectReads === undefined ? [] : [Buffer.from([40, collectReads ? 1 : 0])]),
    ]);
}

function wireRequest(inputs, args, namespaceBytes) {
    return Buffer.concat([
        ...args.map(arg => wireField(1, arg)),
        ...inputs.map(input => wireField(2, wireField(1, input))),
        Buffer.from([24, 37]),
        ...(namespaceBytes === undefined ? [] : [wireField(7, namespaceBytes)]),
    ]);
}

test('varints preserve Number and BigInt boundaries, including noncanonical encodings', () => {
    for (const value of [0, 127, 128, 2 ** 49 - 1, 2 ** 49, Number.MAX_SAFE_INTEGER,
        2n ** 53n, (1n << 64n) - 1n]) {
        assert.equal(adapter.decodeFields(Buffer.concat([Buffer.from([8]), wireVarint64(value)]))[0][1], value);
    }
    assert.equal(adapter.decodeFields(Buffer.from([8, 0x80, 0x80, 0x80, 0x80,
        0x80, 0x80, 0x80, 0]))[0][1], 0);
});

test('varint truncation, tenth-byte overflow, and oversized tags and lengths still fail', () => {
    for (const bytes of [Buffer.from([8, 0x80]), Buffer.from([8, ...Array(7).fill(0x80)])]) {
        assert.throws(() => adapter.decodeFields(bytes), /Truncated protobuf varint/);
    }
    for (const bytes of [Buffer.from([8, ...Array(10).fill(0x80)]),
        Buffer.from([8, ...Array(9).fill(0xff), 2])]) {
        assert.throws(() => adapter.decodeFields(bytes), /Oversized protobuf varint/);
    }
    assert.throws(() => adapter.decodeFields(wireVarint64(2n ** 53n)), /Oversized protobuf tag/);
    assert.throws(() => adapter.decodeFields(Buffer.concat([Buffer.from([10]),
        wireVarint64(2n ** 53n)])), /Truncated protobuf field/);
});

test('negative int32 request IDs round-trip through the protobuf worker framing', () => {
    const namespace = wireNamespace(['manifest.json']);
    const negativeId = Buffer.from([24, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0xff, 0xff, 0xff, 0x01]);
    const request = adapter.decodeRequest(Buffer.concat([
        wireField(2, wireField(1, 'manifest.json')),
        negativeId,
        wireField(7, namespace),
    ]));
    assert.equal(request.id, -1);
    const fields = responseFields(adapter.encodeResponse(request.id, 0, '', undefined));
    assert.equal(BigInt.asIntN(32, fields.get(3)), -1n);
    for (const id of [-2147483648, -1]) {
        const decoded = adapter.decodeRequest(Buffer.concat([
            wireField(2, wireField(1, 'manifest.json')),
            Buffer.from([24]), wireVarint64(id),
            wireField(7, namespace),
        ]));
        assert.equal(decoded.id, id);
    }
    assert.throws(() => adapter.decodeRequest(Buffer.concat([
        Buffer.from([24]), wireVarint64(0xffffffff00000001n),
        wireField(7, namespace),
    ])), /Invalid negative request id/);
    assert.throws(() => adapter.decodeRequest(Buffer.concat([
        Buffer.from([24]), wireVarint64(0x80000000),
        wireField(7, namespace),
    ])), /Malformed clone-private typecheck request field/);
});

test('decoded request uses only authenticated private paths, not tools or virtual flags', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-wire-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const packageFile = 'bin/store/pkg/index.ts';
        const alias = 'bin/app/node_modules/pkg';
        const tool = 'bin/tools/unlisted.ts';
        const flag = 'bin/params/flags';
        const output = 'bin/app/check.ok';
        for (const dir of ['bin/app/node_modules', 'bin/store/pkg', 'bin/tools', 'bin/params']) {
            fs.mkdirSync(path.join(root, dir), { recursive: true });
        }
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, module: 'esnext', moduleResolution: 'bundler', types: [] } }));
        fs.writeFileSync(path.join(root, source),
            'import { value } from "pkg";\nexport const result: number = value;\n');
        fs.writeFileSync(path.join(root, packageFile), 'export const value: number = 1;\n');
        fs.writeFileSync(path.join(root, tool), 'export const secret = 1;\n');
        fs.writeFileSync(path.join(root, flag), '--noEmit\n');
        fs.symlinkSync('../../store/pkg', path.join(root, alias), 'dir');
        const files = [project, source, packageFile];
        const inputs = [...files, alias, tool, flag];
        const args = [`--project=${project}`, `--output=${output}`];
        const request = adapter.decodeRequest(wireRequest(inputs, args,
            wireNamespace(files, { [alias]: '../../store/pkg' })));
        assert.deepEqual(request.namespace.files, files);
        assert.equal(request.namespace.links[alias], '../../store/pkg');
        assert.equal(Object.getPrototypeOf(request.namespace.links), null);
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const toolRoot = path.dirname(require.resolve('typescript'));
        let fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
        assert.equal(fields.get(1), 0, fields.get(2)?.toString('utf8'));
        assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
        fs.writeFileSync(path.join(root, packageFile), 'export const value: string = "bad";\n');
        fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /TS2322/);
        assert.equal(fields.has(5), false);

        fs.writeFileSync(path.join(root, source),
            'import { secret } from "../tools/unlisted";\nexport const result = secret;\n');
        fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /TS2307/);
        assert.equal(fields.has(5), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('sparse wire request resolves virtual aliases without staging physical links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-sparse-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const imported = 'bin/store/pkg/index.ts';
        const alias = 'bin/app/node_modules/pkg';
        const output = 'bin/app/check.ok';
        const files = [project, source, imported];
        const links = { [alias]: '../../store/pkg' };
        for (const file of files) fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, module: 'esnext',
                moduleResolution: 'bundler', types: [] } }));
        fs.writeFileSync(path.join(root, source),
            'import { value } from "pkg";\nexport const result: number = value;\n');
        fs.writeFileSync(path.join(root, imported), 'export const value: number = 1;\n');
        const args = [`--project=${project}`, `--output=${output}`];
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const toolRoot = path.dirname(require.resolve('typescript'));
        const make = stagedFiles => adapter.decodeRequest(wireRequest([...files, alias], args,
            wireNamespace(files, links, { stagedFiles, sparseStage: true, collectReads: true })));
        const respond = request => adapter.handle(request, manifest, ts, root, toolRoot);
        const check = request => responseFields(respond(request));
        assert.equal(fs.existsSync(path.join(root, alias)), false);

        let fields = check(make(files));
        assert.equal(fields.get(1), 0, fields.get(2)?.toString('utf8'));
        assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
        assert.equal(fields.has(8), false);
        assert.deepEqual(observedReads(respond(make(files))), files);

        // The host file exists, but the sparse request must not open it.
        const sparse = make([project, source]);
        const originalOpen = fs.openSync;
        fs.openSync = (...openArgs) => {
            if (openArgs[0] === path.join(root, imported)) throw new Error('Unstaged file was opened');
            return originalOpen(...openArgs);
        };
        try {
            fields = check(sparse);
        } finally {
            fs.openSync = originalOpen;
        }
        assert.equal(fields.get(3), 37);
        assert.equal(fields.get(1), 0);
        assert.equal(fields.get(2).toString('utf8'), '');
        assert.equal(fields.get(8), 1);
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);
        assert.deepEqual(observedReads(respond(sparse)), []);
        assert.equal(fs.existsSync(path.join(root, output)), false);

        fs.writeFileSync(path.join(root, source),
            'import { value } from "pkg";\nexport const result: string = value;\n');
        fields = check(make(files));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /TS2322/);
        assert.equal(fields.has(8), false, 'real diagnostics must not request a full stage');
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);

        fs.writeFileSync(path.join(root, source),
            'import { value } from "pkg";\nexport const result: number = value;\n');
        fs.writeFileSync(path.join(root, imported), 'export const value: string = "changed";\n');
        fields = check(make(files));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /TS2322/);
        assert.equal(fields.has(8), false);
        assert.equal(fields.has(9), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('first real TypeScript request misses an unstaged source before publishing output', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-first-miss-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const output = 'bin/app/check.ok';
        const files = [project, source];
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, types: [] } }));
        fs.writeFileSync(path.join(root, source), 'export const value: number = 1;\n');
        const args = [`--project=${project}`, `--output=${output}`];
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const request = stagedFiles => adapter.decodeRequest(wireRequest(files, args,
            wireNamespace(files, {}, { stagedFiles, sparseStage: true, collectReads: true })));
        const toolRoot = path.dirname(require.resolve('typescript'));

        const first = adapter.handle(request([project]), manifest, ts, root, toolRoot);
        const fields = responseFields(first);
        assert.equal(fields.get(3), 37);
        assert.equal(fields.get(1), 0);
        assert.equal(fields.get(2).toString('utf8'), '');
        assert.equal(fields.get(8), 1);
        assert.equal(fields.has(5), false);
        assert.deepEqual(observedReads(first), []);
        assert.equal(fs.existsSync(path.join(root, output)), false);

        const retry = adapter.handle(request(files), manifest, ts, root, toolRoot);
        const retryFields = responseFields(retry);
        assert.equal(retryFields.get(1), 0, retryFields.get(2)?.toString('utf8'));
        assert.equal(retryFields.has(8), false);
        assert.equal(retryFields.get(5).toString('utf8'), 'typecheck ok\n');
        assert.deepEqual(observedReads(retry), files);
        assert.equal(fs.existsSync(path.join(root, output)), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('sparse miss overrides compiler exceptions, but missing selected files do not retry', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-sparse-errors-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const omitted = 'bin/app/omitted.ts';
        const missing = 'bin/app/missing.ts';
        const output = 'bin/app/check.ok';
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'] }));
        fs.writeFileSync(path.join(root, source), 'export const value: number = 1;\n');
        const files = [project, source, omitted, missing];
        const args = [`--project=${project}`, `--output=${output}`];
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const toolRoot = path.dirname(require.resolve('typescript'));
        const make = stagedFiles => adapter.decodeRequest(wireRequest(files, args,
            wireNamespace(files, {}, { stagedFiles, sparseStage: true, collectReads: true })));
        const probe = { ...ts, createProgram: ({ host }) => {
            assert.equal(host.fileExists('/' + omitted), true);
            assert.equal(host.readFile('/' + omitted), undefined);
            throw new Error('Compiler threw after a sparse miss');
        } };
        let fields = responseFields(adapter.handle(make([project, source]), manifest,
            probe, root, toolRoot));
        assert.equal(fields.get(1), 0);
        assert.equal(fields.get(2).toString('utf8'), '');
        assert.equal(fields.get(8), 1);
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);

        const selectedProbe = { ...ts, createProgram: ({ host }) => {
            assert.equal(host.readFile('/' + omitted), undefined);
            try { host.readFile('/' + missing); } catch { /* TypeScript may swallow read errors. */ }
            throw new Error('Compiler threw after selected file failure');
        } };
        fields = responseFields(adapter.handle(make([project, source, missing]), manifest,
            selectedProbe, root, toolRoot));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /Staged namespace file missing/);
        assert.equal(fields.has(8), false);
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);

        fs.unlinkSync(path.join(root, source));
        fields = responseFields(adapter.handle(make([project, source]), manifest,
            ts, root, toolRoot));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /Staged namespace file missing/);
        assert.equal(fields.has(8), false);
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);

        fs.symlinkSync('tsconfig.json', path.join(root, source));
        fields = responseFields(adapter.handle(make([project, source]), manifest,
            ts, root, toolRoot));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /Staged namespace file changed/);
        assert.equal(fields.has(8), false);
        assert.equal(fields.has(5), false);
        assert.equal(fields.has(9), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('sparse wire namespace rejects forged staged paths and unstaged projects', () => {
    const project = 'bin/app/tsconfig.json';
    const source = 'bin/app/main.ts';
    const args = [`--project=${project}`, '--output=bin/app/check.ok'];
    const inputs = [project, source, 'bin/app/node_modules/pkg'];
    for (const [stagedFiles, error] of [
        [[project, project], /Invalid sparse staged file/],
        [[project, 'bin/app/forged.ts'], /Sparse staged file is not a namespace file/],
        [[project, 'bin/app/node_modules/pkg'], /Sparse staged file is not a namespace file/],
        [[project, '../host'], /Invalid sparse staged file/],
    ]) {
        assert.throws(() => adapter.decodeRequest(wireRequest(inputs, args,
            wireNamespace([project, source], { 'bin/app/node_modules/pkg': '../pkg' },
                { stagedFiles, sparseStage: true }))), error);
    }
    assert.throws(() => adapter.decodeRequest(wireRequest(inputs, args,
        wireNamespace([project, source], {}, { stagedFiles: [project] }))),
    /Sparse staged files require sparse stage/);
    for (const flag of [Buffer.from([32, 2]), Buffer.from([32, 1, 32, 1]), wireField(4, 'true')]) {
        assert.throws(() => adapter.decodeRequest(wireRequest(inputs, args,
            Buffer.concat([wireNamespace([project, source]), flag]))), /Malformed sparse stage flag/);
    }
    const request = adapter.decodeRequest(wireRequest(inputs, args,
        wireNamespace([project, source], {}, { stagedFiles: [source], sparseStage: true })));
    const fields = responseFields(adapter.handle(request, { bindir: 'bin', output: 'bin/app/check.ok',
        args: ['--project', 'app/tsconfig.json', '--noEmit'] }, ts, '/tmp', '/tmp/tools'));
    assert.equal(fields.get(1), 1);
    assert.match(fields.get(2).toString('utf8'), /Project is not a staged private input/);
    assert.equal(fields.has(8), false);
    assert.equal(fields.has(5), false);
    const full = adapter.decodeRequest(wireRequest(inputs, args,
        wireNamespace([project, source], {}, { sparseStage: false })));
    assert.equal(full.namespace.sparseStage, undefined);
});

test('wire namespace rejects missing, duplicated, malformed, unsafe and undeclared members', () => {
    const project = 'bin/app/tsconfig.json';
    const output = 'bin/app/check.ok';
    const args = [`--project=${project}`, `--output=${output}`];
    const valid = wireNamespace([project]);
    assert.throws(() => adapter.decodeRequest(wireRequest([project], args)), /Missing authenticated/);
    for (const [bytes, error] of [
        [Buffer.concat([valid, wireField(8, 'unexpected')]), /Malformed authenticated/],
        [Buffer.concat([valid, wireField(1, project)]), /Invalid namespace file/],
        [wireField(1, Buffer.from([0xff])), /valid|encoded|UTF-8/i],
        [wireField(2, wireField(1, 'bin/app/link')), /Invalid namespace directory link/],
        [wireField(2, Buffer.concat([wireField(1, 'bin/app/link'),
            wireField(1, 'bin/app/other'), wireField(2, '../app')])), /Duplicate namespace link path/],
        [wireField(2, Buffer.concat([wireField(1, 'bin/app/link'),
            wireField(2, '../app'), wireField(2, '../other')])), /Duplicate namespace link target/],
        [wireField(2, Buffer.concat([wireField(1, 'bin/app/link'),
            wireField(2, '/etc')])), /Invalid namespace directory link/],
        [wireField(2, Buffer.from([10, 5, 65])), /Truncated protobuf field/],
    ]) {
        assert.throws(() => adapter.decodeRequest(wireRequest([project], args, bytes)), error);
    }
    assert.throws(() => adapter.decodeRequest(Buffer.concat([
        wireRequest([project], args, valid), wireField(7, valid),
    ])), /Duplicate authenticated/);
    assert.throws(() => adapter.decodeRequest(Buffer.concat([
        wireRequest([project], args), Buffer.from([56, 1]),
    ])), /Malformed clone-private/);
    const request = adapter.decodeRequest(wireRequest([project], args,
        wireNamespace([project, 'bin/app/not-in-request.ts'])));
    const fields = responseFields(adapter.handle(request, { bindir: 'bin', output,
        args: ['--project', 'app/tsconfig.json', '--noEmit'] }, ts, '/tmp', '/tmp/tools'));
    assert.equal(fields.get(1), 1);
    assert.match(fields.get(2).toString('utf8'), /Namespace input is not a declared request input/);
    assert.equal(fields.has(5), false);
});

test('collect_reads wire flag is strict and opt-in', () => {
    const project = 'bin/app/tsconfig.json';
    const args = [`--project=${project}`, '--output=bin/app/check.ok'];
    const valid = wireNamespace([project]);
    assert.equal(adapter.decodeRequest(wireRequest([project], args, valid)).namespace.collectReads, undefined);
    assert.equal(adapter.decodeRequest(wireRequest([project], args,
        wireNamespace([project], {}, { collectReads: false }))).namespace.collectReads, false);
    assert.equal(adapter.decodeRequest(wireRequest([project], args,
        wireNamespace([project], {}, { collectReads: true }))).namespace.collectReads, true);
    for (const flag of [Buffer.from([40, 2]), Buffer.from([40, 1, 40, 0]),
        Buffer.from([40, 0, 40, 0]), wireField(5, 'true')]) {
        assert.throws(() => adapter.decodeRequest(wireRequest([project], args,
            Buffer.concat([valid, flag]))), /Malformed collect reads flag/);
    }
});

test('read hints above the Bazel response limit are omitted', () => {
    const files = Array.from({ length: 32769 }, (_, i) => `f${i}`);
    const hints = adapter.readHintCollector(files, files);
    for (const name of files.slice(0, -1)) hints.recordRead(name);
    assert.equal(hints.observed.size, 32768);
    hints.recordRead(files.at(-1));
    assert.equal(hints.observed.size, 0);
    hints.recordRead(files[0]);
    assert.equal(hints.observed.size, 0);
});

test('read hints use canonical private files, deduplicate aliases and exclude undeclared reads', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-read-hints-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const imported = 'bin/store/pkg/index.ts';
        const unicode = 'bin/store/pkg/caf\u00e9.ts';
        const alias = 'bin/app/node_modules/pkg';
        const forged = 'bin/store/pkg/secret.ts';
        const output = 'bin/app/check.ok';
        const files = [project, source, imported, unicode];
        for (const file of [...files, forged]) fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, module: 'esnext',
                moduleResolution: 'bundler', types: [] } }));
        fs.writeFileSync(path.join(root, source),
            'import { value } from "pkg";\nexport const result: number = value;\n');
        fs.writeFileSync(path.join(root, imported), 'export const value: number = 1;\n');
        fs.writeFileSync(path.join(root, unicode), 'export const cafe = true;\n');
        fs.writeFileSync(path.join(root, forged), 'export const secret = true;\n');
        const toolRoot = path.dirname(require.resolve('typescript'));
        const args = [`--project=${project}`, `--output=${output}`];
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const probe = { ...ts, createProgram: options => {
            assert.equal(options.host.readFile('/' + alias + '/index.ts'), 'export const value: number = 1;\n');
            assert.equal(options.host.readFile('/' + imported), 'export const value: number = 1;\n');
            assert.equal(options.host.readFile('/' + alias + '/caf\u00e9.ts'), 'export const cafe = true;\n');
            assert.ok(options.host.readFile(path.join(toolRoot, 'lib.d.ts')));
            assert.equal(options.host.readFile('/' + forged), undefined);
            assert.equal(options.host.fileExists('/' + forged), false);
            return ts.createProgram(options);
        } };
        const request = adapter.decodeRequest(wireRequest([...files, alias], args,
            wireNamespace(files, { [alias]: '../../store/pkg' },
                { stagedFiles: files, sparseStage: true, collectReads: true })));
        const response = adapter.handle(request, manifest, probe, root, toolRoot);
        const fields = responseFields(response);
        assert.equal(fields.get(1), 0, fields.get(2).toString('utf8'));
        assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
        assert.deepEqual(observedReads(response), [project, imported, unicode, source]);
        const defaultResponse = adapter.handle(adapter.decodeRequest(wireRequest([...files, alias], args,
            wireNamespace(files, { [alias]: '../../store/pkg' },
                { stagedFiles: files, sparseStage: true }))), manifest, ts, root, toolRoot);
        assert.equal(responseFields(defaultResponse).has(9), false);
        assert.deepEqual(observedReads(defaultResponse), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('live worker rejects absent or malformed namespace before reading its manifest', () => {
    const project = 'bin/app/tsconfig.json';
    const worker = workerModulePath;
    for (const [namespace, error] of [
        [undefined, /Missing authenticated input namespace/],
        [wireField(8, 'unknown'), /Malformed authenticated input namespace/],
        [wireNamespace([]), /Manifest is not an authenticated private input/],
        [wireNamespace([project], {}, { stagedFiles: [], sparseStage: true }),
            /Manifest is not an authenticated private input/],
    ]) {
        const body = wireRequest([project], [`--project=${project}`], namespace);
        const result = spawnSync(process.execPath, [worker, `--manifest=${project}`,
            '--private-input-root=/nonexistent/clone-private-inputs', '--inline-output',
            '--persistent_worker'], { input: Buffer.concat([wireVarint(body.length), body]) });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr.toString('utf8'), error);
        assert.equal(result.stdout.length, 0);
    }
});

test('live worker does not follow a manifest symlink without read collection', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-manifest-link-'));
    try {
        const root = path.join(base, 'inputs');
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(base, 'host-only.json'), '{}');
        fs.symlinkSync('../host-only.json', path.join(root, 'manifest.json'));
        const body = wireRequest(['manifest.json'], [], wireNamespace(['manifest.json']));
        const result = spawnSync(process.execPath,
            [workerModulePath,
                '--manifest=manifest.json', `--private-input-root=${root}`, '--inline-output',
                '--persistent_worker'],
            { input: Buffer.concat([wireVarint(body.length), body]) });
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout.length, 0);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('Darwin manifest open rejects a parent swapped for a symlink',
    { skip: process.platform !== 'darwin' }, () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-manifest-parent-'));
        try {
            const root = path.join(base, 'inputs');
            const parent = path.join(root, 'bin');
            const outside = path.join(base, 'outside');
            const flagsFile = path.join(base, 'open-flags');
            fs.mkdirSync(parent, { recursive: true });
            fs.mkdirSync(outside);
            fs.writeFileSync(path.join(parent, 'manifest.json'), '{}');
            fs.writeFileSync(path.join(outside, 'manifest.json'), '{}');
            const manifest = path.join(fs.realpathSync(root), 'bin/manifest.json');
            const preload = path.join(base, 'swap-parent.js');
            fs.writeFileSync(preload, `
const fs = require('fs');
const open = fs.openSync;
fs.openSync = function(name, flags, ...rest) {
    if (name === ${JSON.stringify(manifest)}) {
        fs.renameSync(${JSON.stringify(parent)}, ${JSON.stringify(path.join(root, 'parked'))});
        fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(parent)});
        fs.writeFileSync(${JSON.stringify(flagsFile)}, String(flags));
    }
    return open(name, flags, ...rest);
};
`);
            const name = 'bin/manifest.json';
            const body = wireRequest([name], [], wireNamespace([name]));
            const result = spawnSync(process.execPath,
                ['--require', preload, workerModulePath, `--manifest=${name}`,
                    `--private-input-root=${root}`, '--inline-output', '--persistent_worker'],
                { input: Buffer.concat([wireVarint(body.length), body]) });
            assert.notEqual(result.status, 0);
            assert.equal(result.stdout.length, 0);
            assert.ok(Number(fs.readFileSync(flagsFile, 'utf8')) & 0x20000000);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

test('live worker includes the successfully read manifest in opt-in read hints', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-live-hints-'));
    try {
        const root = path.join(base, 'inputs');
        const tools = path.join(base, 'tools');
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.mkdirSync(tools);
        fs.symlinkSync(path.dirname(path.dirname(require.resolve('typescript'))),
            path.join(tools, 'typescript'), 'dir');
        const manifestPath = 'bin/app/worker.json';
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const output = 'bin/app/check.ok';
        const files = [manifestPath, project, source];
        fs.writeFileSync(path.join(root, manifestPath), JSON.stringify({
            typescript: 'typescript', bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'],
        }));
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, noLib: true, types: [] } }));
        fs.writeFileSync(path.join(root, source),
            ['Array<T>', 'Boolean', 'CallableFunction', 'Function', 'IArguments', 'NewableFunction', 'Number', 'Object',
                'RegExp', 'String'].map(type => `interface ${type} {}`).join('\n') +
            '\nconst answer: number = 42;\n');
        const worker = workerModulePath;
        for (const collectReads of [true, false]) {
            const body = wireRequest(files, [`--project=${project}`, `--output=${output}`],
                wireNamespace(files, {}, { collectReads }));
            const result = spawnSync(process.execPath, [worker, `--manifest=${manifestPath}`,
                `--private-input-root=${root}`, '--inline-output', '--persistent_worker'],
            { input: Buffer.concat([wireVarint(body.length), body]) });
            assert.equal(result.status, 0, result.stderr.toString('utf8'));
            const fields = responseFields(result.stdout);
            assert.equal(fields.get(3), 37);
            assert.equal(fields.get(1), 0, fields.get(2)?.toString('utf8'));
            assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
            assert.deepEqual(observedReads(result.stdout), collectReads ? files : []);
            assert.equal(fs.existsSync(path.join(root, output)), false);
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('live worker preserves explicit pretty TypeScript diagnostics', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-pretty-'));
    try {
        const root = path.join(base, 'inputs');
        const tools = path.join(base, 'tools');
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.mkdirSync(tools);
        fs.symlinkSync(path.dirname(path.dirname(require.resolve('typescript'))),
            path.join(tools, 'typescript'), 'dir');
        const manifest = 'bin/app/worker.json';
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const output = 'bin/app/check.ok';
        const files = [manifest, project, source];
        fs.writeFileSync(path.join(root, manifest), JSON.stringify({
            typescript: 'typescript', bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit', '--pretty'],
        }));
        fs.writeFileSync(path.join(root, project), JSON.stringify({
            files: ['main.ts'], compilerOptions: { noEmit: true, noLib: true, types: [] },
        }));
        fs.writeFileSync(path.join(root, source), 'const wrong: string = 42;\n');
        const body = wireRequest(files, [`--project=${project}`, `--output=${output}`],
            wireNamespace(files));
        const result = spawnSync(process.execPath, [workerModulePath,
            `--manifest=${manifest}`, `--private-input-root=${root}`, '--inline-output',
            '--persistent_worker'], { input: Buffer.concat([wireVarint(body.length), body]) });
        assert.equal(result.status, 0, result.stderr.toString('utf8'));
        const fields = responseFields(result.stdout);
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /\x1b\[\d+m/);
        assert.match(fields.get(2).toString('utf8'), /TS2322/);
        assert.equal(fields.has(5), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('one live worker retries a Unicode sparse miss and reports real TypeScript diagnostics', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-live-retry-'));
    try {
        const root = path.join(base, 'inputs');
        const tools = path.join(base, 'tools');
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.mkdirSync(tools);
        fs.symlinkSync(path.dirname(path.dirname(require.resolve('typescript'))),
            path.join(tools, 'typescript'), 'dir');
        const manifestPath = 'bin/app/worker.json';
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const imported = 'bin/app/caf\u00e9.ts';
        const output = 'bin/app/check.ok';
        const files = [manifestPath, project, source, imported];
        fs.writeFileSync(path.join(root, manifestPath), JSON.stringify({
            typescript: 'typescript', bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'],
        }));
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, types: [] } }));
        fs.writeFileSync(path.join(root, source),
            'import { value } from "./caf\u00e9";\nexport const result: string = value;\n');
        fs.writeFileSync(path.join(root, imported), 'export const value: number = 42;\n');
        const args = [`--project=${project}`, `--output=${output}`];
        const frame = stagedFiles => {
            const body = wireRequest(files, args, wireNamespace(files, {},
                { stagedFiles, sparseStage: true, collectReads: true }));
            return Buffer.concat([wireVarint(body.length), body]);
        };
        const result = spawnSync(process.execPath,
            [workerModulePath,
                `--manifest=${manifestPath}`, `--private-input-root=${root}`, '--inline-output',
                '--persistent_worker'],
            { input: Buffer.concat([frame([manifestPath, project, source]), frame(files)]) });
        assert.equal(result.status, 0, result.stderr.toString('utf8'));

        const responses = [];
        for (let offset = 0; offset < result.stdout.length;) {
            const start = offset;
            let length = 0;
            let multiplier = 1;
            let byte;
            do {
                assert.ok(offset < result.stdout.length, 'truncated worker response length');
                byte = result.stdout[offset++];
                length += (byte & 127) * multiplier;
                multiplier *= 128;
            } while (byte & 128);
            const end = offset + length;
            assert.ok(end <= result.stdout.length, 'truncated worker response body');
            responses.push(result.stdout.subarray(start, end));
            offset = end;
        }
        assert.equal(responses.length, 2);
        const first = responseFields(responses[0]);
        assert.equal(first.get(3), 37);
        assert.equal(first.get(1), 0);
        assert.equal(first.get(2).toString('utf8'), '');
        assert.equal(first.get(8), 1);
        assert.equal(first.has(5), false);
        assert.deepEqual(observedReads(responses[0]), []);

        const retry = responseFields(responses[1]);
        assert.equal(retry.get(3), 37);
        assert.equal(retry.get(1), 1);
        assert.match(retry.get(2).toString('utf8'), /main\.ts.*TS2322/);
        assert.equal(retry.has(8), false);
        assert.equal(retry.has(5), false);
        assert.deepEqual(observedReads(responses[1]), []);
        assert.equal(fs.existsSync(path.join(root, output)), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('stateless TypeScript checks publish a direct inline marker only on success', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-check-'));
    try {
        fs.mkdirSync(path.join(root, 'bin/test'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bin/test/ok.ts'), 'const result: string = "ok";\n');
        fs.writeFileSync(path.join(root, 'bin/test/bad.ts'), 'const result: string = 42;\n');
        for (const name of ['ok', 'bad']) {
            fs.writeFileSync(path.join(root, `bin/test/${name}.json`),
                JSON.stringify({ include: [`${name}.ts`] }));
        }
        fs.writeFileSync(path.join(root, 'bin/test/trace.json'),
            JSON.stringify({ files: ['ok.ts'], compilerOptions: { generateTrace: 'trace' } }));
        const inputs = ['bin/test/ok.ts', 'bin/test/bad.ts',
            'bin/test/ok.json', 'bin/test/bad.json'];
        const toolRoot = path.dirname(require.resolve('typescript'));
        for (const [name, succeeds] of [['ok', true], ['bad', false], ['ok', true]]) {
            const project = `bin/test/${name}.json`;
            const output = `bin/test/${name}.typecheck.ok`;
            const request = { id: 37, inputs, args: [`--project=${project}`, `--output=${output}`] };
            const manifest = { bindir: 'bin', output,
                args: ['--project', `test/${name}.json`, '--rootDir', '.', '--noEmit'] };
            const fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
            assert.equal(fields.get(3), 37);
            assert.equal(fields.get(1), succeeds ? 0 : 1, fields.get(2)?.toString('utf8'));
            if (succeeds) {
                assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
            } else {
                assert.match(fields.get(2).toString('utf8'), /TS2322/);
                assert.equal(fields.has(5), false);
            }
            assert.equal(fs.existsSync(path.join(root, output)), false);
        }
        const trace = responseFields(adapter.handle({ id: 38,
            inputs: [...inputs, 'bin/test/trace.json'],
            args: ['--project=bin/test/trace.json', '--output=bin/test/trace.typecheck.ok'],
        }, { bindir: 'bin', output: 'bin/test/trace.typecheck.ok',
            args: ['--project', 'test/trace.json', '--noEmit'] }, ts, root, toolRoot));
        assert.equal(trace.get(1), 1);
        assert.match(trace.get(2).toString('utf8'), /Unsupported typecheck config: generateTrace/);
        assert.equal(trace.has(5), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('rejects emitting, tracing, undeclared paths and oversized requests', () => {
    const allowed = ['--project', 'test/ok.json', '--noEmit'];
    assert.equal(adapter.checkArgs(allowed), 'test/ok.json');
    for (const extra of ['--generateTrace', '--emitDeclarationOnly', '--watch', '--tsBuildInfoFile']) {
        assert.throws(() => adapter.checkArgs([...allowed, extra, 'trace']), /Unsupported/);
    }
    const manifest = { bindir: 'bin', output: 'bin/test/ok.typecheck.ok', args: allowed };
    const request = { id: 8, inputs: Array(131073).fill('bin/test/ok.json'),
        args: ['--project=bin/test/ok.json', '--output=bin/test/ok.typecheck.ok'] };
    const fields = responseFields(adapter.handle(request, manifest, ts, '/tmp', '/tmp/tools'));
    assert.equal(fields.get(1), 1);
    assert.equal(fields.has(5), false);
    assert.equal(adapter.safePath('../host'), false);
    assert.equal(adapter.safePath('/host'), false);
});

test('explicit incremental and build-info configs fail closed with composite noEmit', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-incremental-'));
    try {
        fs.mkdirSync(path.join(root, 'bin/pkgs/time-utils'), { recursive: true });
        const toolRoot = path.dirname(require.resolve('typescript'));
        const source = 'bin/pkgs/time-utils/src.ts';
        fs.writeFileSync(path.join(root, source), 'export const value: string = "ok";\n');
        for (const [option, value] of [['incremental', true],
            ['tsBuildInfoFile', 'state.tsbuildinfo']]) {
            const project = `bin/pkgs/time-utils/${option}.json`;
            const output = `bin/pkgs/time-utils/${option}.typecheck.ok`;
            fs.writeFileSync(path.join(root, project), JSON.stringify({
                files: ['src.ts'],
                compilerOptions: { composite: true, [option]: value, declaration: true },
            }));
            const manifest = { bindir: 'bin', output, args: [
                '--outDir', 'pkgs/time-utils/dist', '--project', `pkgs/time-utils/${option}.json`,
                '--rootDir', 'pkgs/time-utils', '--noEmit',
            ] };
            const request = { id: 39, inputs: [project, source],
                args: [`--project=${project}`, `--output=${output}`] };
            const fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
            assert.equal(fields.get(1), 1);
            assert.match(fields.get(2).toString('utf8'), new RegExp(`Unsupported typecheck config: ${option}`));
            assert.equal(fields.has(5), false);
            assert.equal(fs.existsSync(path.join(root, output)), false);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('composite noEmit diagnostics match the same TypeScript compiler with references', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-composite-parity-'));
    try {
        const bin = path.join(root, 'bin');
        fs.mkdirSync(path.join(bin, 'app/src'), { recursive: true });
        fs.mkdirSync(path.join(bin, 'lib/src'), { recursive: true });
        fs.mkdirSync(path.join(bin, 'lib/dist'), { recursive: true });
        const project = 'bin/app/tsconfig.json';
        const reference = 'bin/lib/tsconfig.json';
        const source = 'bin/app/src/main.ts';
        const referenceSource = 'bin/lib/src/index.ts';
        const declaration = 'bin/lib/dist/index.d.ts';
        const base = 'bin/tsconfig.base.json';
        const output = 'bin/app/check.ok';
        const toolRoot = path.dirname(require.resolve('typescript'));
        fs.writeFileSync(path.join(root, base), JSON.stringify({
            compilerOptions: { composite: true, declaration: true, skipLibCheck: true },
        }));
        fs.writeFileSync(path.join(root, referenceSource), 'export const answer: number = 42;\n');
        fs.writeFileSync(path.join(root, declaration), 'export declare const answer: number;\n');
        fs.writeFileSync(path.join(root, project), JSON.stringify({
            extends: '../tsconfig.base.json', files: ['src/main.ts'],
            references: [{ path: '../lib' }],
            compilerOptions: { rootDir: 'src', outDir: 'dist' },
        }));
        const args = ['--outDir', 'app/dist', '--project', 'app/tsconfig.json',
            '--rootDir', 'app/src', '--noEmit'];
        const manifest = { bindir: 'bin', output, args };
        const inputs = [base, project, reference, source, referenceSource, declaration];
        const request = { id: 43, inputs,
            args: [`--project=${project}`, `--output=${output}`] };

        // Stock baseline uses the exact TypeScript object passed to the adapter, including its libs.
        function baseline() {
            const cli = ts.parseCommandLine(args);
            // tsc's executeCommandLine absolutizes path options before parsing tsconfig.
            const cliOptions = { ...cli.options };
            for (const option of ['project', 'rootDir', 'outDir', 'declarationDir']) {
                if (cliOptions[option]) cliOptions[option] = path.resolve(bin, cliOptions[option]);
            }
            const fullProject = path.join(root, project);
            const raw = ts.readConfigFile(fullProject, ts.sys.readFile);
            assert.equal(raw.error, undefined);
            const config = ts.parseJsonConfigFileContent(raw.config, ts.sys,
                path.dirname(fullProject), cliOptions, fullProject);
            assert.equal(config.options.noEmit, true);
            assert.equal(config.options.composite, true);
            assert.equal(config.options.rootDir, path.join(bin, 'app/src'));
            assert.equal(config.options.outDir, path.join(bin, 'app/dist'));
            assert.equal(config.projectReferences.length, 1);
            const host = ts.createCompilerHost(config.options);
            host.getCurrentDirectory = () => bin;
            host.writeFile = () => { throw new Error('Stock noEmit baseline attempted a write'); };
            const program = ts.createProgram({ rootNames: config.fileNames,
                options: config.options, projectReferences: config.projectReferences, host });
            const diagnostics = [...cli.errors, ...config.errors, ...ts.getPreEmitDiagnostics(program)];
            return ts.formatDiagnostics(diagnostics, {
                getCanonicalFileName: name => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase(),
                getCurrentDirectory: () => bin,
                getNewLine: () => ts.sys.newLine,
            }).replaceAll(root, '');
        }

        for (const [value, errorCode] of [['number', undefined], ['string', 'TS2322']]) {
            fs.writeFileSync(path.join(root, reference), JSON.stringify({
                files: ['src/index.ts'], compilerOptions: {
                    composite: true, declaration: true, rootDir: 'src', outDir: 'dist',
                },
            }));
            fs.writeFileSync(path.join(root, source),
                'import { answer } from "../../lib/dist/index.js";\n' +
                `export const result: ${value} = answer;\n`);
            const expected = baseline();
            const fields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
            assert.equal(fields.get(2).toString('utf8'), expected);
            assert.equal(fields.get(1), errorCode ? 1 : 0, expected);
            if (errorCode) {
                assert.match(expected, new RegExp(errorCode));
                assert.equal(fields.has(5), false);
            } else {
                assert.equal(expected, '');
                assert.equal(fields.get(5).toString('utf8'), 'typecheck ok\n');
            }
        }
        fs.writeFileSync(path.join(root, reference), JSON.stringify({
            files: ['src/index.ts'], compilerOptions: { composite: false, declaration: true },
        }));
        const refError = baseline();
        const refFields = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
        assert.match(refError, /TS6306/);
        assert.equal(refFields.get(2).toString('utf8'), refError);
        assert.equal(refFields.get(1), 1);

        const writeAttemptTs = { ...ts, createProgram: options => {
            options.host.writeFile(path.join(bin, 'unexpected.tsbuildinfo'), 'unsafe');
            return ts.createProgram(options);
        } };
        const writeAttempt = responseFields(adapter.handle(request, manifest, writeAttemptTs,
            root, toolRoot));
        assert.equal(writeAttempt.get(1), 1);
        assert.match(writeAttempt.get(2).toString('utf8'), /Typecheck worker must not emit files/);
        assert.equal(writeAttempt.has(5), false);
        assert.equal(fs.existsSync(path.join(bin, 'unexpected.tsbuildinfo')), false);
        assert.equal(fs.existsSync(path.join(root, output)), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('declared npm directory aliases expose only declared canonical files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-links-'));
    try {
        const bin = path.join(root, 'bin');
        fs.mkdirSync(path.join(bin, '.store/pkg/node_modules'), { recursive: true });
        fs.mkdirSync(path.join(bin, '.store/dep'), { recursive: true });
        fs.mkdirSync(path.join(bin, 'node_modules'), { recursive: true });
        fs.mkdirSync(path.join(bin, 'test'), { recursive: true });
        fs.writeFileSync(path.join(bin, '.store/pkg/index.ts'), 'export const pkg = 1;\n');
        fs.writeFileSync(path.join(bin, '.store/pkg/secret.ts'), 'export const secret = 1;\n');
        fs.writeFileSync(path.join(bin, '.store/dep/index.ts'), 'export const dep = 2;\n');
        fs.writeFileSync(path.join(bin, 'test/main.ts'),
            'import { pkg } from "pkg"; import { dep } from "pkg/node_modules/dep";\n' +
            'export const value: number = pkg + dep;\n');
        fs.writeFileSync(path.join(bin, 'test/tsconfig.json'), JSON.stringify({
            files: ['main.ts'], compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true },
        }));
        fs.symlinkSync('../.store/pkg', path.join(bin, 'node_modules/pkg'), 'dir');
        fs.symlinkSync('../../dep', path.join(bin, '.store/pkg/node_modules/dep'), 'dir');

        const inputs = ['bin/.store/pkg/index.ts', 'bin/.store/dep/index.ts',
            'bin/test/main.ts', 'bin/test/tsconfig.json',
            'bin/node_modules/pkg', 'bin/.store/pkg/node_modules/dep'];
        const toolRoot = path.dirname(require.resolve('typescript'));
        const sys = adapter.virtualSystem(root, inputs, '/bin', ts, toolRoot);
        assert.equal(sys.fileExists('/bin/node_modules/pkg/index.ts'), true);
        assert.equal(sys.readFile('/bin/node_modules/pkg/node_modules/dep/index.ts'), 'export const dep = 2;\n');
        assert.equal(sys.directoryExists('/bin/node_modules/pkg/node_modules/dep'), true);
        assert.deepEqual(sys.getDirectories('/bin/node_modules'), ['pkg']);
        assert.deepEqual(sys.getDirectories('/bin/node_modules/pkg/node_modules'), ['dep']);
        assert.equal(sys.realpath('/bin/node_modules/pkg/node_modules/dep/index.ts'),
            '/bin/.store/dep/index.ts');
        assert.deepEqual(sys.readDirectory('/bin/node_modules/pkg', ['.ts'], undefined, ['**/*.ts']), [
            '/bin/node_modules/pkg/index.ts',
        ]);
        assert.deepEqual(sys.readDirectory('/bin/node_modules/pkg/node_modules/dep', ['.ts']), [
            '/bin/node_modules/pkg/node_modules/dep/index.ts',
        ]);
        assert.throws(() => sys.fileExists('/bin/node_modules/pkg/secret.ts'), /Undeclared input symlink target/);

        const output = 'bin/test/marker.ok';
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'test/tsconfig.json', '--noEmit'] };
        const response = responseFields(adapter.handle({ id: 42, inputs,
            args: ['--project=bin/test/tsconfig.json', `--output=${output}`],
        }, manifest, ts, root, toolRoot));
        assert.equal(response.get(1), 0, response.get(2)?.toString('utf8'));
        assert.equal(response.get(5).toString('utf8'), 'typecheck ok\n');

        fs.unlinkSync(path.join(bin, 'node_modules/pkg'));
        fs.symlinkSync('../.store/dep', path.join(bin, 'node_modules/pkg'), 'dir');
        assert.throws(() => sys.fileExists('/bin/node_modules/pkg/index.ts'), /Input symlink changed/);
        fs.unlinkSync(path.join(bin, 'node_modules/pkg'));
        fs.symlinkSync('../../../outside', path.join(bin, 'node_modules/pkg'), 'dir');
        assert.throws(() => sys.directoryExists('/bin/node_modules/pkg'), /Input symlink changed/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Darwin case-insensitive imports match stock without exposing undeclared or symlinked files',
    { skip: process.platform !== 'darwin' }, t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-case-'));
        try {
            const project = 'bin/app/tsconfig.json';
            const main = 'bin/app/main.ts';
            const declared = 'bin/app/case.ts';
            const secret = 'bin/app/secret.ts';
            const output = 'bin/app/check.ok';
            const toolRoot = path.dirname(require.resolve('typescript'));
            fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
            fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
                compilerOptions: { noEmit: true, types: [], forceConsistentCasingInFileNames: false } }));
            fs.writeFileSync(path.join(root, main),
                'import { value } from "./CASE";\nexport const result: number = value;\n');
            fs.writeFileSync(path.join(root, declared), 'export const value: number = 42;\n');
            fs.writeFileSync(path.join(root, secret), 'export const secret = true;\n');
            if (!fs.existsSync(path.join(root, 'bin/app/CASE.ts'))) {
                t.skip('requires a case-insensitive host filesystem');
                return;
            }

            const projectPath = path.join(root, project);
            const raw = ts.readConfigFile(projectPath, ts.sys.readFile);
            assert.equal(raw.error, undefined);
            const config = ts.parseJsonConfigFileContent(raw.config, ts.sys,
                path.dirname(projectPath), {}, projectPath);
            const stock = ts.createProgram({ rootNames: config.fileNames, options: config.options });
            const stockDiagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(stock)];
            assert.deepEqual(stockDiagnostics, [], ts.formatDiagnostics(stockDiagnostics, {
                getCanonicalFileName: name => name.toLowerCase(),
                getCurrentDirectory: () => path.join(root, 'bin'),
                getNewLine: () => ts.sys.newLine,
            }));

            const inputs = [project, main, declared];
            const request = adapter.decodeRequest(wireRequest(inputs,
                [`--project=${project}`, `--output=${output}`], wireNamespace(inputs)));
            const manifest = { bindir: 'bin', output,
                args: ['--project', 'app/tsconfig.json', '--noEmit'] };
            const response = responseFields(adapter.handle(request, manifest, ts, root, toolRoot));
            assert.equal(response.get(1), 0, response.get(2)?.toString('utf8'));
            assert.equal(response.get(2).toString('utf8'), '');
            assert.equal(response.get(5).toString('utf8'), 'typecheck ok\n');

            const sys = adapter.virtualSystem(root, inputs, '/bin', ts, toolRoot,
                { files: inputs, links: {} });
            assert.equal(sys.readFile('/BIN/APP/CASE.ts'), 'export const value: number = 42;\n');
            assert.equal(sys.realpath('/BIN/APP/CASE.ts'), '/' + declared);
            assert.equal(sys.fileExists('/BIN/APP/SECRET.ts'), false);
            assert.equal(sys.readFile('/BIN/APP/SECRET.ts'), undefined);
            assert.equal(ts.resolveModuleName('./SECRET', '/bin/app/main.ts', config.options, sys)
                .resolvedModule, undefined);
            assert.throws(() => adapter.virtualSystem(root, [], '/bin', ts, toolRoot,
                { files: [declared, 'bin/app/CASE.ts'], links: {} }),
            /Ambiguous namespace path casing/);

            fs.unlinkSync(path.join(root, declared));
            fs.symlinkSync('secret.ts', path.join(root, declared));
            assert.throws(() => sys.readFile('/BIN/APP/CASE.ts'), /Staged namespace file changed/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

test('a declared tool path does not expose a package missing from private inputs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-tool-only-'));
    try {
        const inputsRoot = path.join(root, 'inputs');
        const toolRoot = path.join(root, 'tools');
        const packagePath = 'bin/node_modules/pkg/index.d.ts';
        fs.mkdirSync(path.join(inputsRoot, 'bin'), { recursive: true });
        fs.mkdirSync(path.dirname(path.join(toolRoot, packagePath)), { recursive: true });
        fs.writeFileSync(path.join(toolRoot, packagePath), 'export declare const value: number;\n');

        const sys = adapter.virtualSystem(inputsRoot, [packagePath], '/bin', ts, toolRoot);
        assert.equal(sys.fileExists('/bin/node_modules/pkg/index.d.ts'), false);
        assert.equal(sys.readFile('/bin/node_modules/pkg/index.d.ts'), undefined);
        assert.deepEqual(sys.getDirectories('/bin/node_modules'), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('ordinary mapped files share setup checks without trusting later parent changes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-index-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-outside-'));
    const originalLstat = fs.lstatSync;
    const originalRealpath = fs.realpathSync;
    try {
        fs.mkdirSync(path.join(root, 'bin/pkg/deep'), { recursive: true });
        const inputs = Array.from({ length: 512 }, (_, i) => `bin/pkg/deep/${i}.ts`);
        for (const input of inputs) fs.writeFileSync(path.join(root, input), 'export {}\n');
        fs.writeFileSync(path.join(outside, '0.ts'), 'export const leaked = true;\n');
        let lstats = 0;
        let realpaths = 0;
        fs.lstatSync = (...args) => { lstats++; return originalLstat(...args); };
        fs.realpathSync = (...args) => { realpaths++; return originalRealpath(...args); };
        let sys;
        try {
            sys = adapter.virtualSystem(root, inputs, '/bin', ts, '/unused/tools');
        } finally {
            fs.lstatSync = originalLstat;
            fs.realpathSync = originalRealpath;
        }
        assert.ok(lstats < inputs.length + 20, `setup used ${lstats} lstats`);
        assert.ok(realpaths < 5, `setup used ${realpaths} realpaths`);
        assert.equal(sys.fileExists('/bin/pkg/deep/0.ts'), true);
        assert.equal(sys.readFile('/bin/pkg/deep/0.ts'), 'export {}\n');
        assert.deepEqual(sys.readDirectory('/bin/pkg/deep', ['.ts']).length, inputs.length);
        fs.renameSync(path.join(root, 'bin/pkg/deep'), path.join(root, 'bin/old-deep'));
        fs.symlinkSync(outside, path.join(root, 'bin/pkg/deep'), 'dir');
        assert.throws(() => sys.fileExists('/bin/pkg/deep/0.ts'), /Undeclared input symlink/);
        assert.throws(() => sys.readFile('/bin/pkg/deep/0.ts'), /Undeclared input symlink/);
        assert.throws(() => sys.directoryExists('/bin/pkg/deep'), /Undeclared input symlink/);
    } finally {
        fs.lstatSync = originalLstat;
        fs.realpathSync = originalRealpath;
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test('rejects undeclared, broken, cyclic, escaping, and file symlinks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-reject-links-'));
    try {
        const bin = path.join(root, 'bin');
        fs.mkdirSync(path.join(bin, 'node_modules'), { recursive: true });
        fs.mkdirSync(path.join(bin, 'package'), { recursive: true });
        fs.writeFileSync(path.join(bin, 'package/index.ts'), 'export const x = 1;\n');
        const link = path.join(bin, 'node_modules/pkg');
        const input = 'bin/package/index.ts';
        const alias = 'bin/node_modules/pkg';
        const makeSystem = paths => adapter.virtualSystem(root, paths, '/bin', ts, '/unused/tools');
        fs.symlinkSync('../package', link, 'dir');
        assert.throws(() => makeSystem([input, `${alias}/index.ts`]), /Undeclared input symlink/);
        assert.throws(() => makeSystem([alias]), /Undeclared input symlink directory/);
        fs.unlinkSync(link);
        for (const [target, message] of [
            ['../missing', /Missing input symlink target/],
            ['../node_modules/pkg', /Cyclic input symlink/],
            ['../../../outside', /escaped the private input root/],
            ['/etc', /Unsafe input symlink/],
            ['../package/index.ts', /Unsupported input file symlink/],
        ]) {
            fs.symlinkSync(target, link);
            assert.throws(() => makeSystem([input, alias]), message, target);
            fs.unlinkSync(link);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated namespace lists unstaged declarations without reading host files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-namespace-miss-'));
    try {
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bin/app/unstaged.json'), '{}');
        fs.writeFileSync(path.join(root, 'bin/app/secret.ts'), 'export const secret = 1;\n');
        const sys = adapter.virtualSystem(root, [], '/bin', ts, '/unused/tools', {
            files: ['bin/app/unstaged.json', 'bin/app/absent.ts'], links: {},
        });
        assert.equal(sys.fileExists('/bin/app/unstaged.json'), true);
        assert.equal(sys.fileExists('/bin/app/absent.ts'), true);
        assert.equal(sys.directoryExists('/bin/app'), true);
        assert.deepEqual(sys.readDirectory('/bin/app', ['.ts']), ['/bin/app/absent.ts']);
        assert.equal(sys.fileExists('/bin/app/secret.ts'), false);
        assert.equal(sys.readFile('/bin/app/secret.ts'), undefined);
        assert.equal(sys.hadMissingDeclaredRead(), false);
        const originalOpen = fs.openSync;
        fs.openSync = () => { throw new Error('Host read attempted for unstaged input'); };
        try {
            const parsed = ts.readConfigFile('/bin/app/unstaged.json', sys.readFile);
            assert.ok(parsed.error); // TypeScript handles the undefined read itself.
            assert.equal(sys.readFile('/bin/app/absent.ts'), undefined);
        } finally {
            fs.openSync = originalOpen;
        }
        assert.equal(sys.hadMissingDeclaredRead(), true);
        assert.throws(() => sys.assertNoMissingDeclaredReads(), /not staged/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated directory aliases chain into declared files, never host-only targets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-namespace-alias-'));
    try {
        fs.mkdirSync(path.join(root, 'bin/store/pkg'), { recursive: true });
        fs.mkdirSync(path.join(root, 'bin/node_modules'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bin/store/pkg/index.ts'), 'export const pkg = 1;\n');
        fs.writeFileSync(path.join(root, 'bin/store/pkg/secret.ts'), 'export const secret = 1;\n');
        fs.symlinkSync('../store/pkg', path.join(root, 'bin/node_modules/pkg'), 'dir');
        fs.symlinkSync('pkg', path.join(root, 'bin/node_modules/alias'), 'dir');
        const files = ['bin/store/pkg/index.ts'];
        const links = {
            'bin/node_modules/pkg': '../store/pkg',
            'bin/node_modules/alias': 'pkg',
        };
        const sys = adapter.virtualSystem(root, [...files, ...Object.keys(links)], '/bin', ts,
            '/unused/tools', { files, links });
        assert.deepEqual(sys.getDirectories('/bin/node_modules'), ['pkg', 'alias']);
        assert.equal(sys.fileExists('/bin/node_modules/alias/index.ts'), true);
        assert.equal(sys.realpath('/bin/node_modules/alias/index.ts'), '/bin/store/pkg/index.ts');
        assert.equal(sys.readFile('/bin/node_modules/alias/index.ts'), 'export const pkg = 1;\n');
        assert.deepEqual(sys.readDirectory('/bin/node_modules/alias', ['.ts']), [
            '/bin/node_modules/alias/index.ts',
        ]);
        assert.equal(sys.fileExists('/bin/node_modules/alias/secret.ts'), false);
        assert.equal(sys.readFile('/bin/node_modules/alias/secret.ts'), undefined);
        assert.equal(sys.hadMissingDeclaredRead(), false);
        sys.assertNoMissingDeclaredReads();

        fs.unlinkSync(path.join(root, 'bin/node_modules/alias'));
        fs.symlinkSync('../store/pkg', path.join(root, 'bin/node_modules/alias'), 'dir');
        assert.throws(() => sys.fileExists('/bin/node_modules/alias/index.ts'), /link changed/);
        assert.throws(() => sys.readDirectory('/bin/node_modules/alias', ['.ts']), /link changed/);
        fs.unlinkSync(path.join(root, 'bin/node_modules/alias'));
        assert.throws(() => sys.fileExists('/bin/node_modules/alias/index.ts'), /link missing/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated file aliases and chains are files in listings and resolve to declared bytes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-file-alias-'));
    try {
        const file = 'bin/store/index.ts';
        const direct = 'bin/aliases/direct.ts';
        const chain = 'bin/aliases/chain.ts';
        const throughDir = 'bin/aliases/through-dir.ts';
        const directory = 'bin/virtual';
        fs.mkdirSync(path.join(root, 'bin/aliases'), { recursive: true });
        fs.mkdirSync(path.join(root, 'bin/store'), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'export const value = 1;\n');
        fs.symlinkSync('../store/index.ts', path.join(root, direct));
        fs.symlinkSync('direct.ts', path.join(root, chain));
        const links = {
            [direct]: '../store/index.ts',
            [chain]: 'direct.ts',
            [directory]: 'store',
            [throughDir]: '../virtual/index.ts',
        };
        const make = staged => adapter.virtualSystem(root, staged, '/bin', ts,
            '/unused/tools', { files: [file], links });
        const sys = make([file, direct, chain]);
        for (const alias of [direct, chain, throughDir]) {
            assert.equal(sys.fileExists('/' + alias), true);
            assert.equal(sys.directoryExists('/' + alias), false);
            assert.equal(sys.realpath('/' + alias), '/' + file);
            assert.equal(sys.readFile('/' + alias), 'export const value = 1;\n');
            assert.deepEqual(sys.readDirectory('/' + alias, ['.ts']), []);
        }
        assert.deepEqual(sys.readDirectory('/bin/aliases', ['.ts']).sort(),
            [direct, chain, throughDir].map(name => '/' + name).sort());
        assert.deepEqual(sys.getDirectories('/bin/aliases'), []);
        assert.deepEqual(sys.getDirectories('/bin'), ['store', 'aliases', 'virtual']);
        assert.deepEqual(sys.readDirectory('/bin/virtual', ['.ts']), ['/bin/virtual/index.ts']);
        assert.equal(sys.fileExists('/' + direct + '/secret.ts'), false);

        fs.unlinkSync(path.join(root, direct));
        fs.symlinkSync('../store/other.ts', path.join(root, direct));
        assert.throws(() => sys.readFile('/' + chain), /Staged namespace link changed/);
        assert.throws(() => make([file, direct, chain]), /Staged namespace link changed/);
        assert.equal(make([file]).readFile('/' + chain), 'export const value = 1;\n');

        const asDirectory = adapter.virtualSystem(root, [file], '/bin', ts, '/unused/tools', {
            files: [file], links: { [direct]: '../store' },
        });
        assert.equal(asDirectory.fileExists('/' + direct), false);
        assert.equal(asDirectory.directoryExists('/' + direct), true);
        assert.deepEqual(asDirectory.readDirectory('/' + direct, ['.ts']),
            ['/' + direct + '/index.ts']);
        assert.deepEqual(make([file]).readDirectory('/bin/aliases', ['.ts']).sort(),
            [direct, chain, throughDir].map(name => '/' + name).sort());
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('staged and sparse namespaces reject link/.. after a directory symlink', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-link-dotdot-'));
    try {
        const file = 'bin/links/declared.ts';
        const nested = 'bin/other/inner/allowed.ts';
        const good = 'bin/links/good.ts';
        const chain = 'bin/links/chain.ts';
        const jump = 'bin/links/jump';
        const bad = 'bin/links/bad.ts';
        fs.mkdirSync(path.join(root, 'bin/links'), { recursive: true });
        fs.mkdirSync(path.join(root, 'bin/other/inner'), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'declared\n');
        fs.writeFileSync(path.join(root, nested), 'declared directory\n');
        fs.writeFileSync(path.join(root, 'bin/other/declared.ts'), 'host only\n');
        fs.symlinkSync('../links/declared.ts', path.join(root, good));
        fs.symlinkSync('good.ts', path.join(root, chain));
        fs.symlinkSync('../other/inner', path.join(root, jump), 'dir');
        fs.symlinkSync('jump/../declared.ts', path.join(root, bad));
        assert.equal(fs.readFileSync(path.join(root, bad), 'utf8'), 'host only\n');
        const goodLinks = { [good]: '../links/declared.ts', [chain]: 'good.ts' };
        const make = (links, staged, sparseStage = false) => adapter.virtualSystem(root, staged,
            '/bin', ts, '/unused/tools', { files: [file, nested], links,
                ...(sparseStage ? { sparseStage: true, stagedFiles: [file] } : {}) });
        assert.equal(make(goodLinks, [file, good, chain]).readFile('/' + chain), 'declared\n');
        assert.equal(make(goodLinks, [file], true).readFile('/' + chain), 'declared\n');

        const malicious = { [bad]: 'jump/../declared.ts', [jump]: '../other/inner' };
        assert.throws(() => make(malicious, [file, bad, jump]), /Ambiguous namespace link target/);
        assert.throws(() => make(malicious, [file], true), /Ambiguous namespace link target/);
        assert.throws(() => make({ [bad]: './jump/../declared.ts' }, [file]),
            /Ambiguous namespace link target/);
        assert.throws(() => make({ [bad]: '../other/../links/declared.ts' }, [file]),
            /Ambiguous namespace link target/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated namespace cannot put a file or link beneath a declared file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-file-parent-'));
    try {
        const file = 'bin/pkg/index.ts';
        const child = 'bin/pkg/index.ts/nested.ts';
        const alias = 'bin/pkg/alias.ts';
        fs.mkdirSync(path.join(root, 'bin/pkg'), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'declared\n');
        const make = (files, links, sparseStage = false) => adapter.virtualSystem(root, [file],
            '/bin', ts, '/unused/tools', { files, links,
                ...(sparseStage ? { sparseStage: true, stagedFiles: [file] } : {}) });
        assert.throws(() => make([file, child], {}), /Namespace member below file/);
        assert.throws(() => make([file], { [child]: '../index.ts' }), /Namespace member below file/);
        assert.throws(() => make([file, child], {}, true), /Namespace member below file/);
        assert.throws(() => make([file], { [child]: '../index.ts' }, true),
            /Namespace member below file/);

        const sparse = make([file], { [alias]: 'index.ts' }, true);
        assert.equal(sparse.fileExists('/' + alias), true);
        assert.equal(sparse.directoryExists('/' + file), false);
        assert.equal(sparse.directoryExists('/' + alias), false);
        assert.equal(sparse.readFile('/' + alias), 'declared\n');
        assert.deepEqual(sparse.readDirectory('/bin/pkg', ['.ts']).sort(),
            ['/' + file, '/' + alias].sort());
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('sparse wire file alias reads only its staged canonical file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-sparse-file-alias-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/source.ts';
        const alias = 'bin/app/alias.ts';
        const chain = 'bin/app/chain.ts';
        const files = [project, source];
        const links = { [alias]: 'source.ts', [chain]: 'alias.ts' };
        const output = 'bin/app/check.ok';
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['chain.ts'],
            compilerOptions: { noEmit: true, skipLibCheck: true, types: [] } }));
        fs.writeFileSync(path.join(root, source), 'export const value: number = 1;\n');
        const request = stagedFiles => adapter.decodeRequest(wireRequest([...files, alias, chain],
            [`--project=${project}`, `--output=${output}`], wireNamespace(files, links,
                { stagedFiles, sparseStage: true, collectReads: true })));
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const respond = stagedFiles => adapter.handle(request(stagedFiles), manifest, ts,
            root, path.dirname(require.resolve('typescript')));
        assert.equal(fs.existsSync(path.join(root, alias)), false);
        const success = respond(files);
        assert.equal(responseFields(success).get(1), 0, responseFields(success).get(2)?.toString('utf8'));
        assert.deepEqual(observedReads(success), [project, source]);
        const originalOpen = fs.openSync;
        fs.openSync = (...args) => {
            if (args[0] === path.join(root, source)) throw new Error('Unstaged source was opened');
            return originalOpen(...args);
        };
        let sparse;
        try {
            sparse = respond([project]);
        } finally {
            fs.openSync = originalOpen;
        }
        assert.equal(responseFields(sparse).get(8), 1);
        assert.equal(responseFields(sparse).has(5), false);
        assert.deepEqual(observedReads(sparse), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated topology changes across constructions do not reuse stale listings or aliases', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-topology-change-'));
    try {
        const first = 'bin/store/one/index.ts';
        const second = 'bin/store/two/other.ts';
        const links = { 'bin/alias': 'store/one' };
        const make = (files, currentLinks) => adapter.virtualSystem(root, [], '/bin', ts,
            '/unused/tools', { files, links: currentLinks });
        const initial = make([first], links);
        assert.deepEqual(initial.readDirectory('/bin/alias', ['.ts']), ['/bin/alias/index.ts']);

        const expanded = make([first, second], links);
        assert.deepEqual(expanded.readDirectory('/bin/store/two', ['.ts']), ['/bin/store/two/other.ts']);
        assert.equal(expanded.fileExists('/bin/store/two/other.ts'), true);

        links['bin/alias'] = 'store/two';
        const retargeted = make([first, second], links);
        assert.equal(retargeted.fileExists('/bin/alias/index.ts'), false);
        assert.deepEqual(retargeted.readDirectory('/bin/alias', ['.ts']), ['/bin/alias/other.ts']);
        assert.deepEqual(make([first], { 'bin/alias': 'store/one' })
            .readDirectory('/bin/alias', ['.ts']), ['/bin/alias/index.ts']);
        assert.equal(make([second], { 'bin/alias': 'store/two' })
            .fileExists('/bin/store/one/index.ts'), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('large JS namespace hits the bounded topology cache and oversized keys do not', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-large-topology-'));
    const prefix = 'bazel-out/darwin_arm64-fastbuild/bin/node_modules/.aspect_rules_js/' +
        'date-fns@2.28.0/node_modules/date-fns/';
    const files = Array.from({ length: 12000 }, (_, i) =>
        `${prefix}locale/group${i % 120}/file${i}.d.ts`);
    const keyLength = JSON.stringify([files, []]).length;
    assert.ok(keyLength > 256 * 1024 && keyLength < 2 * 1024 * 1024);
    const basename = path.posix.basename;
    const builtChildren = names => {
        let count = 0;
        path.posix.basename = (...args) => {
            count++;
            return basename(...args);
        };
        try {
            const sys = adapter.virtualSystem(root, [], '/', ts, '/unused/tools', {
                files: names, links: {},
            });
            assert.equal(sys.fileExists('/' + names[0]), true);
            return count;
        } finally {
            path.posix.basename = basename;
        }
    };
    try {
        assert.ok(builtChildren(files) >= files.length);
        assert.equal(builtChildren(files), 0);

        const oversized = files.map(name => name + 'x'.repeat(80));
        assert.ok(JSON.stringify([oversized, []]).length > 2 * 1024 * 1024);
        assert.ok(builtChildren(oversized) >= oversized.length);
        assert.ok(builtChildren(oversized) >= oversized.length);

        assert.ok(builtChildren(files.map(name => name.replace('date-fns@', 'other-a@'))) > 0);
        assert.ok(builtChildren(files.map(name => name.replace('date-fns@', 'other-b@'))) > 0);
        assert.ok(builtChildren(files) >= files.length, 'total key budget must evict the oldest topology');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('deep disjoint paths cannot retain oversized topology values or exceed the value budget', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-deep-topology-'));
    const levels = Array.from({ length: 40 }, (_, i) =>
        `level-${String(i).padStart(2, '0')}-abcdefghijkl`);
    const paths = (tag, count) => Array.from({ length: count }, (_, i) =>
        ['bin', `${tag}-${String(i).padStart(3, '0')}`, ...levels, 'index.ts'].join('/'));
    const basename = path.posix.basename;
    const builtChildren = files => {
        let count = 0;
        path.posix.basename = (...args) => {
            count++;
            return basename(...args);
        };
        try {
            const sys = adapter.virtualSystem(root, [], '/', ts, '/unused/tools', {
                files, links: {},
            });
            assert.equal(sys.fileExists('/' + files[files.length - 1]), true);
            assert.deepEqual(sys.readDirectory('/' + path.posix.dirname(files[0]), ['.ts']),
                ['/' + files[0]]);
            return count;
        } finally {
            path.posix.basename = basename;
        }
    };
    try {
        const small = ['bin/small/index.ts'];
        assert.ok(builtChildren(small) > 0);
        assert.equal(builtChildren(small), 0);

        const oversized = paths('oversized', 160);
        assert.ok(JSON.stringify([oversized, []]).length < 2 * 1024 * 1024);
        assert.ok(builtChildren(oversized) > oversized.length);
        assert.ok(builtChildren(oversized) > oversized.length,
            'a small key with quadratic ancestor strings must not be retained');
        assert.equal(builtChildren(small), 0, 'skipping an oversized value must preserve other entries');

        const first = paths('first', 75);
        const second = paths('second', 75);
        assert.ok(builtChildren(first) > first.length);
        assert.equal(builtChildren(first), 0, 'ordinary bounded values should still hit');
        assert.ok(builtChildren(second) > second.length);
        assert.equal(builtChildren(second), 0);
        assert.ok(builtChildren(first) > first.length,
            'the aggregate value budget must evict the oldest deep topology');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('reused topology still checks each stage and each staged link and file read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-topology-stage-'));
    try {
        const file = 'bin/store/pkg/index.ts';
        const alias = 'bin/node_modules/pkg';
        fs.mkdirSync(path.join(root, 'bin/store/pkg'), { recursive: true });
        fs.mkdirSync(path.join(root, 'bin/node_modules'), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'first\n');
        fs.symlinkSync('../store/pkg', path.join(root, alias), 'dir');
        const namespace = { files: [file], links: { [alias]: '../store/pkg' } };
        const make = staged => adapter.virtualSystem(root, staged, '/bin', ts,
            '/unused/tools', namespace);

        assert.equal(make([file, alias]).readFile('/bin/node_modules/pkg/index.ts'), 'first\n');
        fs.writeFileSync(path.join(root, file), 'second\n');
        assert.equal(make([file, alias]).readFile('/bin/node_modules/pkg/index.ts'), 'second\n');
        const sparse = { ...namespace, sparseStage: true, stagedFiles: [file] };
        assert.throws(() => adapter.virtualSystem(root, [file, alias], '/bin', ts,
            '/unused/tools', sparse), /Sparse staged files differ/);
        assert.equal(adapter.virtualSystem(root, [file], '/bin', ts,
            '/unused/tools', sparse).readFile('/bin/node_modules/pkg/index.ts'), 'second\n');

        fs.unlinkSync(path.join(root, alias));
        fs.symlinkSync('../store', path.join(root, alias), 'dir');
        assert.throws(() => make([file, alias]), /Staged namespace link changed/);
        const unstagedLink = make([file]);
        assert.equal(unstagedLink.fileExists('/bin/node_modules/pkg/index.ts'), true);
        assert.equal(unstagedLink.readFile('/bin/node_modules/pkg/index.ts'), 'second\n');
        assert.throws(() => make([file, alias]), /Staged namespace link changed/);
        assert.throws(() => make([alias, 'bin/undeclared.ts']), /Undeclared staged/);

        fs.unlinkSync(path.join(root, alias));
        fs.symlinkSync('../store/pkg', path.join(root, alias), 'dir');
        fs.unlinkSync(path.join(root, file));
        fs.writeFileSync(path.join(root, 'bin/store/other.ts'), 'not staged\n');
        fs.symlinkSync('../other.ts', path.join(root, file));
        assert.throws(() => make([file, alias]).readFile('/bin/node_modules/pkg/index.ts'),
            /Staged namespace file changed/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated namespace rejects malformed, cyclic, escaping and undeclared aliases', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-namespace-reject-'));
    try {
        const make = (files, links, staged = []) => adapter.virtualSystem(root, staged,
            '/bin', ts, '/unused/tools', { files, links });
        const file = 'bin/store/pkg/index.ts';
        fs.mkdirSync(path.join(root, 'bin/store/pkg'), { recursive: true });
        fs.writeFileSync(path.join(root, 'bin/store/pkg/secret.ts'), 'host only\n');
        assert.throws(() => make([file], { 'bin/pkg': '../../../../outside' }), /Escaping/);
        assert.throws(() => make([file], { 'bin/pkg': '/etc' }), /Invalid namespace/);
        assert.throws(() => make([file], new Map([['bin/pkg', '../store/pkg']])),
            /Malformed authenticated/);
        assert.throws(() => make([file], { 'bin/pkg': '../absent' }), /Undeclared namespace/);
        assert.throws(() => make([file], { 'bin/alias.ts': 'store/pkg/secret.ts' }), /Undeclared namespace/);
        assert.throws(() => make([file], { 'bin/alias.ts': '../../../outside.ts' }), /Escaping/);
        assert.throws(() => make([file], { 'bin/alias.ts': 'store/pkg' }, ['bin/alias.ts']),
            /Staged namespace link missing/);
        assert.throws(() => make([file], {
            'bin/one': 'two', 'bin/two': 'one',
        }), /Cyclic namespace/);
        assert.throws(() => make([file], { 'bin/pkg': 'store/pkg' }, ['bin/other']),
            /Undeclared staged/);
        assert.throws(() => make(['../host'], {}), /Invalid namespace file/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated unstaged aliases resolve without inspecting host links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-namespace-virtual-link-'));
    try {
        const file = 'bin/store/pkg/index.ts';
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'export const value = 1;\n');
        const sys = adapter.virtualSystem(root, [file], '/bin', ts, '/unused/tools', {
            files: [file], links: {
                'bin/node_modules/pkg': '../store/pkg',
                'bin/alias': 'node_modules/pkg',
            },
        });
        const originalReadlink = fs.readlinkSync;
        fs.readlinkSync = () => { throw new Error('Host alias inspected'); };
        try {
            assert.equal(sys.fileExists('/bin/alias/index.ts'), true);
            assert.equal(sys.readFile('/bin/alias/index.ts'), 'export const value = 1;\n');
            assert.deepEqual(sys.getDirectories('/bin/node_modules'), ['pkg']);
            sys.assertNoMissingDeclaredReads();
        } finally {
            fs.readlinkSync = originalReadlink;
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('authenticated namespace reports a staged file removed before read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-namespace-stale-'));
    try {
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        const name = 'bin/app/tsconfig.json';
        fs.writeFileSync(path.join(root, name), '{}');
        const sys = adapter.virtualSystem(root, [name], '/bin', ts, '/unused/tools', {
            files: [name], links: {},
        });
        assert.equal(sys.readFile('/bin/app/tsconfig.json'), '{}');
        assert.equal(sys.hadMissingDeclaredRead(), false);
        fs.unlinkSync(path.join(root, name));
        assert.equal(sys.fileExists('/bin/app/tsconfig.json'), true);
        assert.ok(ts.readConfigFile('/bin/app/tsconfig.json', sys.readFile).error);
        assert.equal(sys.hadMissingDeclaredRead(), true);
        fs.writeFileSync(path.join(root, name), '{}');
        assert.equal(sys.readFile('/bin/app/tsconfig.json'), '{}');
        assert.throws(() => sys.assertNoMissingDeclaredReads(), /not staged/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('an unstaged declared read prevents a successful typecheck marker', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-sticky-miss-'));
    try {
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const unstaged = 'bin/app/other.ts';
        const output = 'bin/app/check.ok';
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true } }));
        fs.writeFileSync(path.join(root, source), 'export const value: number = 1;\n');
        const request = { id: 77, inputs: [project, source],
            args: [`--project=${project}`, `--output=${output}`] };
        const manifest = { bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'] };
        const namespace = { files: [project, source, unstaged], links: {} };
        const toolRoot = path.dirname(require.resolve('typescript'));
        const probe = { ...ts, readConfigFile: (name, read) => {
            assert.equal(read('/' + unstaged), undefined);
            return ts.readConfigFile(name, read);
        } };
        const fields = responseFields(adapter.handle(request, manifest, probe, root, toolRoot, namespace));
        assert.equal(fields.get(1), 1);
        assert.match(fields.get(2).toString('utf8'), /Declared namespace input was not staged/);
        assert.equal(fields.has(5), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('tool path traversal never delegates to the host TypeScript filesystem', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-tool-traversal-'));
    try {
        const toolRoot = path.join(root, 'tools');
        fs.mkdirSync(toolRoot);
        const escaped = toolRoot + '/..' + '/outside.ts';
        fs.writeFileSync(escaped, 'host-only secret\n');
        const probe = { ...ts, sys: {
            ...ts.sys,
            readFile: () => { throw new Error('host tool read attempted'); },
            fileExists: () => { throw new Error('host tool stat attempted'); },
            readDirectory: () => { throw new Error('host tool directory attempted'); },
        } };
        for (const namespace of [undefined, { files: [], links: {} }]) {
            const sys = adapter.virtualSystem(root, [], '/bin', probe, toolRoot, namespace);
            assert.equal(sys.readFile(escaped), undefined);
            assert.equal(sys.fileExists(escaped), false);
            assert.deepEqual(sys.readDirectory(escaped, ['.ts']), []);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('opt-in builder matches cold diagnostics across edits, configs, JSON and alias retargets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-builder-'));
    const cache = new Map();
    const oldBuilders = [];
    const instrumented = { ...ts, createSemanticDiagnosticsBuilderProgram: (...args) => {
        oldBuilders.push(args[3]);
        return ts.createSemanticDiagnosticsBuilderProgram(...args);
    } };
    const project = 'bin/app/tsconfig.json';
    const base = 'bin/base.json';
    const reference = 'bin/lib/tsconfig.json';
    const declaration = 'bin/lib/dist/index.d.ts';
    const main = 'bin/app/src/main.ts';
    const unicode = 'bin/app/src/caf\u00e9.ts';
    const packageJson = 'bin/store/pkg/package.json';
    const packageSource = 'bin/store/pkg/index.ts';
    const packageAlt = 'bin/store/pkg/alt.ts';
    const alternate = 'bin/store/other/index.ts';
    const alias = 'bin/app/node_modules/pkg';
    const output = 'bin/app/check.ok';
    const files = [project, base, reference, 'bin/lib/src/index.ts', declaration, main,
        unicode, packageJson, packageSource, packageAlt, alternate];
    let links = { [alias]: '../../store/pkg' };
    const write = (name, text) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    };
    const manifest = { bindir: 'bin', output, args: ['--project', 'app/tsconfig.json', '--noEmit'] };
    const toolRoot = path.dirname(require.resolve('typescript'));
    const request = (staged = files) => adapter.decodeRequest(wireRequest([...files, alias],
        [`--project=${project}`, `--output=${output}`], wireNamespace(files, links,
            { sparseStage: true, stagedFiles: staged, collectReads: true })));
    const check = (step, staged = files) => {
        const current = request(staged);
        const coldResponse = adapter.handle(current, manifest, ts, root, toolRoot);
        const warmResponse = adapter.handle(current, manifest, instrumented, root,
            toolRoot, undefined, undefined, cache);
        const cold = responseFields(coldResponse);
        const warm = responseFields(warmResponse);
        for (const field of [1, 2, 5, 8]) {
            assert.deepEqual(warm.get(field), cold.get(field), `${step}: response field ${field}`);
        }
        assert.deepEqual(observedReads(warmResponse).sort(), observedReads(coldResponse).sort(),
            `${step}: canonical read hints`);
        assert.equal(fs.existsSync(path.join(root, output)), false);
        return warm;
    };
    try {
        write(base, JSON.stringify({ compilerOptions: { skipLibCheck: true, types: [],
            lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler' } }));
        write(project, JSON.stringify({ extends: '../base.json', files: ['src/main.ts', 'src/caf\u00e9.ts'],
            references: [{ path: '../lib' }], compilerOptions: { composite: true,
                declaration: true, noEmit: true, rootDir: 'src' } }));
        const refConfig = composite => JSON.stringify({ files: ['src/index.ts'],
            compilerOptions: { composite, declaration: true, outDir: 'dist' } });
        write(reference, refConfig(true));
        write('bin/lib/src/index.ts', 'export const answer = 1;\n');
        write(declaration, 'export declare const answer: number;\n');
        const sourceText = 'import { answer } from "../../lib/dist/index.js";\n' +
            'import { value } from "pkg";\nimport { caf\u00e9 } from "./caf\u00e9";\n' +
            'export const result: number = answer + value + caf\u00e9;\n';
        write(main, sourceText);
        write(unicode, 'export const caf\u00e9: number = 1;\n');
        write(packageJson, JSON.stringify({ name: 'pkg', types: 'index.ts' }));
        write(packageSource, 'export const value: number = 1;\n');
        write(packageAlt, 'export const value: string = "bad";\n');
        write(alternate, 'export const value: string = "bad";\n');

        assert.equal(check('initial').get(1), 0);
        assert.ok(cache.get('state'));
        assert.equal(check('unchanged').get(1), 0);
        assert.ok(oldBuilders.at(-1), 'unchanged request should use a previous builder');
        write(main, sourceText + '// edit\n');
        assert.equal(check('comment edit').get(1), 0);
        assert.ok(oldBuilders.at(-1));
        write(unicode, 'export const caf\u00e9: string = "bad";\n');
        assert.match(check('Unicode source edit').get(2).toString(), /TS2322/);
        assert.equal(cache.size, 0, 'diagnostic response cannot seed the cache');
        write(unicode, 'export const caf\u00e9: number = 1;\n');
        assert.equal(check('source repaired').get(1), 0);
        write(declaration, 'export declare const answer: string;\n');
        assert.match(check('reference declaration edit').get(2).toString(), /TS2322/);
        write(declaration, 'export declare const answer: number;\n');
        assert.equal(check('declaration repaired').get(1), 0);
        write(reference, refConfig(false));
        assert.match(check('reference config edit').get(2).toString(), /TS6306/);
        assert.equal(oldBuilders.at(-1), undefined, 'changed config must reset the builder');
        write(reference, refConfig(true));
        assert.equal(check('reference config repaired').get(1), 0);
        write(packageJson, JSON.stringify({ name: 'pkg', types: 'alt.ts' }));
        assert.match(check('package JSON edit').get(2).toString(), /TS2322/);
        assert.equal(oldBuilders.at(-1), undefined, 'changed package JSON must reset the builder');
        write(packageJson, JSON.stringify({ name: 'pkg', types: 'index.ts' }));
        assert.equal(check('package JSON repaired').get(1), 0);
        write(base, JSON.stringify({ compilerOptions: { skipLibCheck: true, types: [],
            lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler', strict: true } }));
        assert.equal(check('extends config edit').get(1), 0);
        assert.equal(oldBuilders.at(-1), undefined);
        links = { [alias]: '../../store/other' };
        assert.match(check('virtual link retarget').get(2).toString(), /TS2322/);
        assert.equal(oldBuilders.at(-1), undefined, 'link retarget must reset the builder');
        links = { [alias]: '../../store/pkg' };
        assert.equal(check('link restored').get(1), 0);
        const retry = check('sparse retry', [project, base, main, unicode]);
        assert.equal(retry.get(8), 1);
        assert.equal(cache.size, 0, 'provisional sparse response cannot seed the cache');
        assert.equal(check('full retry').get(1), 0);
        write(main, sourceText.replace('import { value } from "pkg";\n', '')
            .replace('answer + value + caf\u00e9', 'answer + caf\u00e9'));
        const withoutPackage = files.filter(name => ![packageJson, packageSource, packageAlt].includes(name));
        assert.equal(check('sparse after removing package import', withoutPackage).get(1), 0);
        assert.equal(oldBuilders.at(-1), undefined, 'unstaged old dependency must not reuse the builder');
        assert.ok(cache.get('state'));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('removed package import does not hint a still-staged cache-validation JSON read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-unused-json-'));
    const cache = new Map();
    const oldBuilders = [];
    const instrumented = { ...ts, createSemanticDiagnosticsBuilderProgram: (...args) => {
        oldBuilders.push(args[3]);
        return ts.createSemanticDiagnosticsBuilderProgram(...args);
    } };
    const project = 'bin/app/tsconfig.json';
    const source = 'bin/app/main.ts';
    const packageJson = 'bin/store/pkg/package.json';
    const packageSource = 'bin/store/pkg/index.ts';
    const alias = 'bin/app/node_modules/pkg';
    const output = 'bin/app/check.ok';
    const files = [project, source, packageJson, packageSource];
    const write = (name, text) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
    };
    const manifest = { bindir: 'bin', output, args: ['--project', 'app/tsconfig.json', '--noEmit'] };
    const toolRoot = path.dirname(require.resolve('typescript'));
    const request = adapter.decodeRequest(wireRequest([...files, alias],
        [`--project=${project}`, `--output=${output}`], wireNamespace(files,
            { [alias]: '../../store/pkg' },
            { sparseStage: true, stagedFiles: files, collectReads: true })));
    const check = step => {
        const cold = adapter.handle(request, manifest, ts, root, toolRoot);
        const warm = adapter.handle(request, manifest, instrumented, root, toolRoot,
            undefined, undefined, cache);
        for (const field of [1, 2, 5, 8]) {
            assert.deepEqual(responseFields(warm).get(field), responseFields(cold).get(field),
                `${step}: response field ${field}`);
        }
        assert.deepEqual(observedReads(warm).sort(), observedReads(cold).sort(),
            `${step}: canonical read hints`);
        return observedReads(warm);
    };
    try {
        write(project, JSON.stringify({ files: ['main.ts'], compilerOptions: {
            noEmit: true, skipLibCheck: true, module: 'esnext', moduleResolution: 'bundler', types: [],
        } }));
        write(source, 'import { value } from "pkg";\nexport const result: number = value;\n');
        write(packageJson, JSON.stringify({ name: 'pkg', types: 'index.ts' }));
        write(packageSource, 'export const value: number = 1;\n');
        assert.ok(check('imported').includes(packageJson));
        assert.ok(cache.get('state'));
        write(source, 'export const result: number = 1;\n');
        const reads = check('removed import, package still staged');
        assert.ok(oldBuilders.at(-1), 'removed import should validate a prior builder');
        assert.equal(reads.includes(packageJson), false);
        assert.ok(cache.get('state'));
        assert.equal([...cache.get('state').jsonReads.keys()].some(name =>
            name.endsWith('/package.json')), false, 'unused JSON must not remain cached');
        assert.equal(check('removed import cache hit').includes(packageJson), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('live opt-in builder handles cache hits and sparse retries without changing worker responses', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-live-builder-'));
    try {
        const root = path.join(base, 'inputs');
        const tools = path.join(base, 'tools');
        const manifestPath = 'bin/app/worker.json';
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const output = 'bin/app/check.ok';
        const files = [manifestPath, project, source];
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.mkdirSync(tools);
        fs.symlinkSync(path.dirname(path.dirname(require.resolve('typescript'))),
            path.join(tools, 'typescript'), 'dir');
        fs.writeFileSync(path.join(root, manifestPath), JSON.stringify({
            typescript: 'typescript', bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'],
        }));
        fs.writeFileSync(path.join(root, project), JSON.stringify({ files: ['main.ts'],
            compilerOptions: { noEmit: true, noLib: true, types: [] } }));
        fs.writeFileSync(path.join(root, source),
            ['Array<T>', 'Boolean', 'CallableFunction', 'Function', 'IArguments', 'NewableFunction',
                'Number', 'Object', 'RegExp', 'String'].map(type => `interface ${type} {}`).join('\n') +
            '\nconst answer: number = 42;\n');
        const frame = stagedFiles => {
            const body = wireRequest(files, [`--project=${project}`, `--output=${output}`],
                wireNamespace(files, {}, { stagedFiles, sparseStage: true, collectReads: true }));
            return Buffer.concat([wireVarint(body.length), body]);
        };
        const frames = Buffer.concat([frame(files), frame(files),
            frame([manifestPath, project]), frame(files)]);
        const worker = workerModulePath;
        const run = flag => {
            const result = spawnSync(process.execPath, [worker, `--manifest=${manifestPath}`,
                `--private-input-root=${root}`, '--inline-output', '--persistent_worker'], {
                input: frames,
                env: { ...process.env, CLONE_PRIVATE_TYPECHECK_SEMANTIC_CACHE: flag },
            });
            assert.equal(result.status, 0, result.stderr.toString('utf8'));
            const responses = [];
            for (let offset = 0; offset < result.stdout.length;) {
                const start = offset;
                let length = 0;
                let factor = 1;
                let byte;
                do {
                    assert.ok(offset < result.stdout.length);
                    byte = result.stdout[offset++];
                    length += (byte & 127) * factor;
                    factor *= 128;
                } while (byte & 128);
                const end = offset + length;
                assert.ok(end <= result.stdout.length);
                responses.push(result.stdout.subarray(start, end));
                offset = end;
            }
            return responses;
        };
        const cold = run('0');
        const warm = run('1');
        assert.equal(warm.length, 4);
        for (let i = 0; i < warm.length; i++) {
            assert.deepEqual(warm[i], cold[i], `live worker response ${i}`);
        }
        assert.equal(responseFields(warm[0]).get(1), 0);
        assert.equal(responseFields(warm[1]).get(1), 0);
        assert.equal(responseFields(warm[2]).get(8), 1);
        assert.equal(responseFields(warm[3]).get(1), 0);
        assert.deepEqual(observedReads(warm[1]), files);
        assert.deepEqual(observedReads(warm[2]), []);
        assert.equal(fs.existsSync(path.join(root, output)), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('opt-in profiling preserves live worker bytes and reports fresh source candidates', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-profile-'));
    try {
        const root = path.join(base, 'inputs');
        const tools = path.join(base, 'tools');
        const manifestPath = 'bin/app/worker.json';
        const project = 'bin/app/tsconfig.json';
        const source = 'bin/app/main.ts';
        const declaration = 'bin/app/types.d.ts';
        const tsx = 'bin/app/view.tsx';
        const output = 'bin/app/check.ok';
        const files = [manifestPath, project, source, declaration, tsx];
        fs.mkdirSync(path.join(root, 'bin/app'), { recursive: true });
        fs.mkdirSync(tools);
        fs.symlinkSync(path.dirname(path.dirname(require.resolve('typescript'))),
            path.join(tools, 'typescript'), 'dir');
        fs.writeFileSync(path.join(root, manifestPath), JSON.stringify({
            typescript: 'typescript', bindir: 'bin', output,
            args: ['--project', 'app/tsconfig.json', '--noEmit'],
        }));
        const globals = ['Array<T>', 'Boolean', 'CallableFunction', 'Function', 'IArguments',
            'NewableFunction', 'Number', 'Object', 'RegExp', 'String'];
        fs.writeFileSync(path.join(root, source), globals.map(name => `interface ${name} {}`)
            .join('\n') + '\nconst answer: number = 42;\n');
        fs.writeFileSync(path.join(root, declaration),
            'declare const retained: number; // ' + 'x'.repeat(120) + '\n');
        fs.writeFileSync(path.join(root, tsx), 'export const view: number = 1;\n');
        for (let i = 0; i < 32; i++) {
            const name = `bin/app/item_${i}.ts`;
            files.push(name);
            fs.writeFileSync(path.join(root, name), `export const item_${i} = ${i};\n`);
        }
        fs.writeFileSync(path.join(root, project), JSON.stringify({
            files: files.slice(2).map(name => path.posix.basename(name)),
            compilerOptions: { noEmit: true, noLib: true, types: [], jsx: 'preserve' },
        }));
        const frame = staged => {
            const body = wireRequest(files, [`--project=${project}`, `--output=${output}`],
                wireNamespace(files, {}, { stagedFiles: staged, sparseStage: true, collectReads: true }));
            return Buffer.concat([wireVarint(body.length), body]);
        };
        const input = Buffer.concat([frame(files), frame(files), frame([manifestPath, project])]);
        const run = (enabled, builder = false) => spawnSync(process.execPath,
            [workerModulePath, `--manifest=${manifestPath}`, `--private-input-root=${root}`,
                '--inline-output', '--persistent_worker'], {
                input, env: { ...process.env, CLONE_PRIVATE_TYPECHECK_PROFILE: enabled ? '1' : '0',
                    CLONE_PRIVATE_TYPECHECK_SEMANTIC_CACHE: builder ? '1' : '0' },
            });
        const plain = run(false);
        const profiled = run(true);
        assert.equal(plain.status, 0, plain.stderr.toString());
        assert.equal(profiled.status, 0, profiled.stderr.toString());
        assert.deepEqual(profiled.stdout, plain.stdout);
        assert.equal(plain.stderr.length, 0);
        const lines = profiled.stderr.toString('utf8').trim().split('\n');
        assert.equal(lines.length, 3);
        assert.ok(lines.every(line => Buffer.byteLength(line) < 16 * 1024));
        const reports = lines.map(line => JSON.parse(line));
        assert.deepEqual(reports.map(report => report.outcome), ['success', 'success', 'retry']);
        assert.deepEqual(reports.map(report => report.request), [1, 2, 3]);
        assert.ok(reports[0].configMs >= 0 && reports[0].programMs > 0 &&
            reports[0].diagnosticsMs > 0);
        assert.ok(reports[0].instrumentationMs >= 0);
        assert.ok(reports[0].sourceHostMs >= reports[0].sourceReadMs);
        for (const report of reports) {
            const read = report.namespaceRead;
            assert.ok(read.wallMs >= 0 && read.entryMs >= 0 && read.realpathMs >= 0 &&
                read.metadataMs >= 0 && read.byteReadMs >= 0 && read.decodeMs >= 0 &&
                read.bookkeepingMs >= 0 && read.otherMs >= 0);
            assert.ok(read.calls >= read.entryCalls && read.entryCalls >= read.openCalls);
            assert.equal(read.openCalls, read.fstatCalls);
            assert.equal(read.fstatCalls, read.statCalls);
            assert.equal(read.statCalls, read.byteReads);
            assert.equal(read.byteReads, read.decodes);
            assert.ok(read.realpathCalls === 0 || read.realpathCalls === 3 * read.byteReads);
        }
        assert.ok(reports[0].namespaceRead.byteReads >= 36);
        assert.ok(reports[2].namespaceRead.entryCalls > reports[2].namespaceRead.byteReads,
            'sparse miss resolves an unstaged file without opening it');
        assert.equal(reports[0].mode, 'fresh');
        assert.ok(reports[0].sourceLoads >= 35);
        assert.ok(reports[0].kinds['d.ts'] >= 1 && reports[0].kinds.tsx >= 1);
        assert.ok(reports[1].top.length <= 24);
        const candidate = reports[1].top.find(file => file.path === '/' + declaration);
        assert.ok(candidate, 'large declaration is a hot-set candidate');
        assert.equal(candidate.kind, 'd.ts');
        assert.equal(candidate.unchangedRevisits, 1);
        assert.equal(candidate.seenRequests, 2);
        assert.equal(candidate.bytes, Buffer.byteLength(fs.readFileSync(path.join(root, declaration))));
        const plainBuilder = run(false, true);
        const profiledBuilder = run(true, true);
        assert.equal(plainBuilder.status, 0, plainBuilder.stderr.toString());
        assert.equal(profiledBuilder.status, 0, profiledBuilder.stderr.toString());
        assert.deepEqual(profiledBuilder.stdout, plainBuilder.stdout);
        assert.equal(plainBuilder.stderr.length, 0);
        const builderReports = profiledBuilder.stderr.toString('utf8').trim().split('\n')
            .map(line => JSON.parse(line));
        assert.deepEqual(builderReports.map(report => report.mode), ['builder', 'builder', 'builder']);
        assert.deepEqual(builderReports.map(report => report.outcome), ['success', 'success', 'retry']);
        assert.ok(builderReports[0].sourceLoads >= 35, 'builder loader must be measured');
        assert.ok(builderReports[0].sourceBytes > 0);
        assert.ok(builderReports[0].sourceReadMs > 0, 'builder source reads must be timed');
        assert.ok(builderReports[0].sourceHostMs >= builderReports[0].sourceReadMs);
        assert.ok(builderReports[0].kinds['d.ts'] >= 1 && builderReports[0].kinds.tsx >= 1);
        assert.ok(builderReports[0].top.some(file => file.path === '/' + declaration));
        assert.equal(fs.existsSync(path.join(root, output)), false);
        fs.writeFileSync(path.join(root, source), globals.map(name => `interface ${name} {}`)
            .join('\n') + '\nconst answer: string = 42;\n');
        const failedInput = frame(files);
        const failed = enabled => spawnSync(process.execPath,
            [workerModulePath, `--manifest=${manifestPath}`, `--private-input-root=${root}`,
                '--inline-output', '--persistent_worker'], {
                input: failedInput,
                env: { ...process.env, CLONE_PRIVATE_TYPECHECK_PROFILE: enabled ? '1' : '0',
                    CLONE_PRIVATE_TYPECHECK_SEMANTIC_CACHE: '0' },
            });
        const plainFailure = failed(false);
        const profiledFailure = failed(true);
        assert.equal(plainFailure.status, 0);
        assert.equal(profiledFailure.status, 0);
        assert.deepEqual(profiledFailure.stdout, plainFailure.stdout);
        assert.match(plainFailure.stdout.toString(), /TS2322/);
        assert.equal(JSON.parse(profiledFailure.stderr.toString()).outcome, 'diagnostics');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('namespace read profiling retains canonical alias and sparse read grants', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-profile-alias-'));
    try {
        const file = 'bin/store/pkg/index.ts';
        const alias = 'bin/node_modules/pkg';
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'export const value = 1;\n');
        const namespace = { files: [file], links: { [alias]: '../store/pkg' },
            sparseStage: true, stagedFiles: [file] };
        const plainReads = [];
        const profiledReads = [];
        const profile = adapter.createTypecheckProfile();
        profile.begin();
        const make = (staged, reportRead, activeProfile) => adapter.virtualSystem(root, staged,
            '/bin', ts, '/unused/tools', { ...namespace, stagedFiles: staged }, reportRead, activeProfile);
        const plain = make([file], (kind, name) => plainReads.push([kind, name]));
        const measured = make([file], (kind, name) => profiledReads.push([kind, name]), profile);
        assert.equal(measured.readFile('/' + alias + '/index.ts'),
            plain.readFile('/' + alias + '/index.ts'));
        assert.deepEqual(profiledReads, plainReads);
        assert.deepEqual(profiledReads, [['read', file]]);
        const phases = profile.current.namespaceRead;
        assert.equal(phases.wall.count, 1);
        assert.equal(phases.entry.count, 1);
        assert.ok(phases.realpath.count === 0 || phases.realpath.count === 3);
        assert.equal(phases.open.count, 1);
        assert.equal(phases.fstat.count, 1);
        assert.equal(phases.stat.count, 1);
        assert.equal(phases.read.count, 1);
        assert.equal(phases.decode.count, 1);
        for (const bytes of [Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62]),
            Buffer.from([0xff, 0xfe, 0x61, 0, 0x62, 0]),
            Buffer.from([0xfe, 0xff, 0, 0x61, 0, 0x62])]) {
            fs.writeFileSync(path.join(root, file), bytes);
            assert.equal(measured.readFile('/' + alias + '/index.ts'),
                plain.readFile('/' + alias + '/index.ts'));
        }
        assert.equal(phases.decode.count, 4);
        const realpathsBeforeMiss = phases.realpath.count;
        const opensBeforeMiss = phases.open.count;
        const unstaged = make([], (kind, name) => profiledReads.push([kind, name]), profile);
        assert.equal(unstaged.readFile('/' + alias + '/index.ts'), undefined);
        assert.deepEqual(profiledReads.at(-1), ['unstaged', undefined]);
        assert.equal(phases.entry.count, 5);
        assert.equal(phases.realpath.count, realpathsBeforeMiss, 'unstaged alias must not read the host');
        assert.equal(phases.open.count, opensBeforeMiss, 'unstaged alias must not open the host');
        fs.unlinkSync(path.join(root, file));
        fs.writeFileSync(path.join(root, 'bin/store/pkg/other.ts'), 'not staged\n');
        fs.symlinkSync('other.ts', path.join(root, file));
        assert.throws(() => plain.readFile('/' + alias + '/index.ts'), /Staged namespace file changed/);
        assert.throws(() => measured.readFile('/' + alias + '/index.ts'), /Staged namespace file changed/);
        assert.equal(phases.realpath.count, realpathsBeforeMiss + (realpathsBeforeMiss ? 1 : 0));
        assert.equal(phases.open.count, opensBeforeMiss + (realpathsBeforeMiss ? 0 : 1));
        assert.equal(phases.read.count, 4, 'failed validation must not read file bytes');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Darwin staged read rejects a parent redirected outside the private root',
    { skip: process.platform !== 'darwin' }, () => {
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-parent-'));
        try {
            const root = path.join(base, 'inputs');
            const name = 'bin/app/main.ts';
            const parent = path.dirname(path.join(root, name));
            const outside = path.join(base, 'outside');
            fs.mkdirSync(parent, { recursive: true });
            fs.writeFileSync(path.join(root, name), 'export const safe = true;\n');
            const sys = adapter.virtualSystem(root, [name], '/bin', ts, '/unused/tools', {
                files: [name], links: {}, stagedFiles: [name], sparseStage: true,
            });
            assert.equal(sys.readFile('/' + name), 'export const safe = true;\n');
            fs.renameSync(parent, outside);
            fs.symlinkSync(outside, parent, 'dir');
            assert.throws(() => sys.readFile('/' + name), /Staged namespace file changed/);
        } finally {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

test('Darwin rejects an unsupported O_NOFOLLOW_ANY probe instead of using O_NOFOLLOW',
    { skip: process.platform !== 'darwin' }, () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-clone-probe-'));
        const open = fs.openSync;
        try {
            const canonicalRoot = fs.realpathSync(root);
            fs.mkdirSync(path.join(root, 'bin'));
            fs.writeFileSync(path.join(root, 'bin/main.ts'), 'export const safe = true;\n');
            fs.openSync = (name, flags, ...args) => {
                if (name === canonicalRoot && (flags & 0x20000000)) {
                    const error = new Error('unsupported open flag');
                    error.code = 'EINVAL';
                    throw error;
                }
                return open(name, flags, ...args);
            };
            assert.throws(() => adapter.virtualSystem(root, ['bin/main.ts'], '/bin', ts,
                '/unused/tools', { files: ['bin/main.ts'], links: {} }),
            /Darwin private staged reads require O_NOFOLLOW_ANY/);
        } finally {
            fs.openSync = open;
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

test('profiling bounds retained records and stderr independently of source count', () => {
    const script = `const { createTypecheckProfile } = require(${JSON.stringify(workerModulePath)});
const profile = createTypecheckProfile();
profile.begin();
for (let i = 0; i < 8200; i++) {
    profile.source('bin/app/item_' + i + '.d.ts', { text: 'declare const x: number;' }, 0, 1);
}
profile.source('bin/app/' + 'a'.repeat(512) + '.ts', { text: 'x' }, 0, 1);
profile.finish('success');
const noisy = createTypecheckProfile();
noisy.begin();
for (let i = 0; i < 24; i++) {
    noisy.source('bin/' + '\\n'.repeat(400) + i + '.ts', { text: 'x' }, 0, 1);
}
noisy.finish('success');`;
    const result = spawnSync(process.execPath, ['-e', script]);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(result.stdout.length, 0);
    const lines = result.stderr.toString('utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.ok(lines.every(line => Buffer.byteLength(line) < 16 * 1024));
    const report = JSON.parse(lines[0]);
    assert.equal(report.trackedFiles, 8192);
    assert.equal(report.dropped, 9);
    assert.ok(report.trackedPathBytes <= 4 * 1024 * 1024);
    assert.equal(report.top.length, 24);
    assert.equal(report.namespaceRead.calls, 0);
    assert.equal(report.namespaceRead.bookkeepingMs, 0);
    const truncated = JSON.parse(lines[1]);
    assert.equal(truncated.topTruncated, true);
    assert.deepEqual(truncated.top, []);
});
