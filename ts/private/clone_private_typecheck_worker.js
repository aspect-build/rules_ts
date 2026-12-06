'use strict';

// Experimental singleplex adapter for Bazel's direct-Node clone-private worker.
// The worker never writes an output: Bazel publishes inline_output as the one declared file.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Darwin's O_NOFOLLOW_ANY is not exposed by Node 24's fs.constants.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const MAX_INPUTS = 131072;
const MAX_FRAME = 64 * 1024 * 1024;
const MAX_HINT_BYTES = 1024 * 1024;
const MAX_HINT_READS = 32768;
const MAX_TOPOLOGY_KEY_LENGTH = 2 * 1024 * 1024;
const MAX_CACHED_TOPOLOGY_KEY_LENGTH = 4 * 1024 * 1024;
const MAX_CACHED_TOPOLOGY_VALUE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_TOPOLOGIES = 4;
const MAX_CACHED_SOURCE_FILES = 1024;
const MAX_CACHED_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_PROFILE_FILES = 8192;
const MAX_PROFILE_PATH_BYTES = 4 * 1024 * 1024;
const MAX_PROFILE_FILE_PATH_BYTES = 512;
const MAX_PROFILE_TOP = 24;
const MAX_PROFILE_LINE_BYTES = 16 * 1024;
const namespaceTopologies = new Map();
let cachedTopologyKeyLength = 0;
let cachedTopologyValueBytes = 0;
const MARKER = Buffer.from('typecheck ok\n');
const NEED_FULL_STAGE = 1;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const VALUE_FLAGS = new Set(['--project', '--rootDir', '--outDir', '--declarationDir']);
const BOOL_FLAGS = new Set(['--noEmit', '--skipLibCheck', '--pretty']);

function safePath(value) {
    return typeof value === 'string' && value !== '' && !path.isAbsolute(value) &&
        !value.startsWith('@') && !value.includes('\\') && !value.includes('\0') &&
        !value.includes('\n') && !value.includes('\r') &&
        value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function readVarint(buffer, cursor) {
    let value = 0;
    let factor = 1;
    // Seven 7-bit groups fit exactly in a Number; longer varints need BigInt.
    for (let i = 0; i < 7; i++) {
        if (cursor.offset >= buffer.length) throw new Error('Truncated protobuf varint');
        const byte = buffer[cursor.offset++];
        value += (byte & 127) * factor;
        if (!(byte & 128)) return value;
        factor *= 128;
    }
    let wide = BigInt(value);
    for (let i = 7; i < 10; i++) {
        if (cursor.offset >= buffer.length) throw new Error('Truncated protobuf varint');
        const byte = buffer[cursor.offset++];
        if (i === 9 && byte > 1) throw new Error('Oversized protobuf varint');
        wide |= BigInt(byte & 127) << BigInt(7 * i);
        if (!(byte & 128)) return wide <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(wide) : wide;
    }
    throw new Error('Oversized protobuf varint');
}

function varint(value) {
    value = BigInt.asUintN(64, BigInt(value));
    const bytes = [];
    do {
        const byte = Number(value & 127n);
        value >>= 7n;
        bytes.push(byte | (value !== 0n ? 128 : 0));
    } while (value !== 0n);
    return Buffer.from(bytes);
}

function field(number, bytes) {
    return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}

function decodeFields(frame) {
    const fields = [];
    const cursor = { offset: 0 };
    while (cursor.offset < frame.length) {
        const tag = readVarint(frame, cursor);
        if (typeof tag !== 'number') throw new Error('Oversized protobuf tag');
        const wire = tag & 7;
        const number = Math.floor(tag / 8);
        if (!number || (wire !== 0 && wire !== 2)) throw new Error('Unsupported protobuf field');
        if (wire === 0) {
            fields.push([number, readVarint(frame, cursor)]);
        } else {
            const length = readVarint(frame, cursor);
            if (typeof length !== 'number' || length > frame.length - cursor.offset) {
                throw new Error('Truncated protobuf field');
            }
            fields.push([number, frame.subarray(cursor.offset, cursor.offset + length)]);
            cursor.offset += length;
        }
    }
    return fields;
}

function decodeNamespace(bytes) {
    const files = [];
    const links = Object.create(null);
    const seen = new Set();
    const stagedFiles = [];
    const stagedSeen = new Set();
    let sparseStage;
    let collectReads;
    for (const [number, value] of decodeFields(bytes)) {
        if (number === 1) {
            if (!Buffer.isBuffer(value)) throw new Error('Malformed authenticated input namespace');
            if (seen.size >= MAX_INPUTS) throw new Error('Oversized authenticated input namespace');
            const name = utf8.decode(value);
            if (!safePath(name) || seen.has(name)) throw new Error('Invalid namespace file');
            seen.add(name);
            files.push(name);
        } else if (number === 2) {
            if (!Buffer.isBuffer(value)) throw new Error('Malformed authenticated input namespace');
            if (seen.size >= MAX_INPUTS) throw new Error('Oversized authenticated input namespace');
            let name;
            let target;
            for (const [fieldNumber, fieldValue] of decodeFields(value)) {
                if (!Buffer.isBuffer(fieldValue) || (fieldNumber !== 1 && fieldNumber !== 2)) {
                    throw new Error('Malformed authenticated input link');
                }
                if (fieldNumber === 1) {
                    if (name !== undefined) throw new Error('Duplicate namespace link path');
                    name = utf8.decode(fieldValue);
                } else {
                    if (target !== undefined) throw new Error('Duplicate namespace link target');
                    target = utf8.decode(fieldValue);
                }
            }
            if (!safePath(name) || seen.has(name) || !target || path.posix.isAbsolute(target) ||
                target.includes('\\') || target.includes('\0') || target.includes('\n') ||
                target.includes('\r')) {
                throw new Error('Invalid namespace directory link');
            }
            seen.add(name);
            links[name] = target;
        } else if (number === 3) {
            if (!Buffer.isBuffer(value)) throw new Error('Malformed sparse staged file');
            if (stagedFiles.length >= MAX_INPUTS) throw new Error('Oversized sparse staged files');
            const name = utf8.decode(value);
            if (!safePath(name) || stagedSeen.has(name)) throw new Error('Invalid sparse staged file');
            stagedSeen.add(name);
            stagedFiles.push(name);
        } else if (number === 4) {
            if (typeof value !== 'number' || value > 1 || sparseStage !== undefined) {
                throw new Error('Malformed sparse stage flag');
            }
            sparseStage = value === 1;
        } else if (number === 5) {
            if (typeof value !== 'number' || value > 1 || collectReads !== undefined) {
                throw new Error('Malformed collect reads flag');
            }
            collectReads = value === 1;
        } else {
            throw new Error('Malformed authenticated input namespace');
        }
    }
    if (sparseStage) {
        const declared = new Set(files);
        if (stagedFiles.some(name => !declared.has(name))) {
            throw new Error('Sparse staged file is not a namespace file');
        }
        return { files, links, stagedFiles, sparseStage: true,
            ...(collectReads === undefined ? {} : { collectReads }) };
    }
    if (stagedFiles.length) throw new Error('Sparse staged files require sparse stage');
    return { files, links, ...(collectReads === undefined ? {} : { collectReads }) };
}

function decodeRequest(frame) {
    const request = { id: 0, args: [], inputs: [], cancel: false };
    for (const [number, value] of decodeFields(frame)) {
        if (number === 1 && Buffer.isBuffer(value)) request.args.push(value.toString('utf8'));
        else if (number === 2 && Buffer.isBuffer(value)) {
            const input = decodeFields(value).find(([field]) => field === 1);
            if (!input || !Buffer.isBuffer(input[1])) throw new Error('Missing input path');
            request.inputs.push(input[1].toString('utf8'));
        } else if (number === 3 && typeof value === 'number' && value <= 0x7fffffff) {
            request.id = value;
        } else if (number === 3 && typeof value === 'bigint' &&
            (value >> 32n) === 0xffffffffn) {
            request.id = Number(BigInt.asIntN(32, value));
            if (request.id >= 0) throw new Error('Invalid negative request id');
        }
        else if (number === 4 && typeof value === 'number') request.cancel = value !== 0;
        else if (number === 7 && Buffer.isBuffer(value)) {
            if (request.namespace !== undefined) throw new Error('Duplicate authenticated input namespace');
            request.namespace = decodeNamespace(value);
            request.namespace.digest = crypto.createHash('sha256').update(value).digest('hex');
        } else if ([1, 2, 3, 4, 7].includes(number)) {
            throw new Error('Malformed clone-private typecheck request field');
        }
    }
    if (!request.namespace) throw new Error('Missing authenticated input namespace');
    return request;
}

function encodeResponse(id, exitCode, output, inline, inputStatus, observedReads) {
    const body = [varint(8), varint(exitCode), field(2, Buffer.from(output)),
        varint(24), varint(id)];
    if (inline !== undefined) body.push(field(5, inline));
    if (inputStatus !== undefined) body.push(varint(64), varint(inputStatus));
    if (observedReads) {
        for (const name of observedReads) body.push(field(9, Buffer.from(name, 'utf8')));
    }
    const frame = Buffer.concat(body);
    return Buffer.concat([varint(frame.length), frame]);
}

function checkArgs(args) {
    if (!Array.isArray(args)) throw new Error('Missing compiler arguments');
    let project;
    let noEmit = false;
    for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (BOOL_FLAGS.has(flag)) {
            if (flag === '--noEmit') noEmit = true;
        } else if (VALUE_FLAGS.has(flag)) {
            const value = args[++i];
            if (!safePath(value) && !(flag === '--rootDir' && value === '.')) {
                throw new Error(`Unsafe or missing ${flag} value`);
            }
            if (flag === '--project') {
                if (project) throw new Error('Multiple projects are unsupported');
                project = value;
            }
        } else {
            throw new Error(`Unsupported typecheck option: ${flag}`);
        }
    }
    if (!project || !noEmit) throw new Error('A project and --noEmit are required');
    return project;
}

function topologyValueBytes(directories, children) {
    // Count every retained string occurrence, including ancestor paths repeated as child-map keys.
    let bytes = 0;
    for (const dir of directories) bytes += 2 * dir.length + 64;
    for (const [parent, listing] of children) {
        bytes += 2 * parent.length + 128; // Map entry, listing object, and its two sets.
        for (const name of listing.files) bytes += 2 * name.length + 64;
        for (const name of listing.directories) bytes += 2 * name.length + 64;
    }
    return bytes;
}

// Prototype only: `inputPaths` is the staged subset; the extra argument must be an
// authenticated inventory, not paths discovered by walking the private input tree.
function virtualNamespaceSystem(root, inputPaths, cwd, ts, toolRoot, namespace, reportRead, profile) {
    if (!namespace || !Array.isArray(namespace.files) || !namespace.links ||
        typeof namespace.links !== 'object' || Array.isArray(namespace.links) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(namespace.links))) {
        throw new Error('Malformed authenticated input namespace');
    }
    const files = new Set();
    const links = new Map();
    for (const name of namespace.files) {
        if (!safePath(name) || files.has(name)) throw new Error(`Invalid namespace file: ${name}`);
        files.add(name);
    }
    if (namespace.sparseStage !== undefined && namespace.sparseStage !== true) {
        throw new Error('Malformed sparse stage flag');
    }
    if (namespace.collectReads !== undefined && typeof namespace.collectReads !== 'boolean') {
        throw new Error('Malformed collect reads flag');
    }
    if (namespace.sparseStage) {
        if (!Array.isArray(namespace.stagedFiles) || namespace.stagedFiles.length > MAX_INPUTS ||
            new Set(namespace.stagedFiles).size !== namespace.stagedFiles.length ||
            namespace.stagedFiles.some(name => !files.has(name))) {
            throw new Error('Invalid sparse staged file');
        }
    }
    for (const [name, raw] of Object.entries(namespace.links)) {
        if (!safePath(name) || files.has(name) || typeof raw !== 'string' || !raw ||
            path.posix.isAbsolute(raw) || raw.includes('\\') || raw.includes('\0') ||
            raw.includes('\n') || raw.includes('\r')) {
            throw new Error(`Invalid namespace directory link: ${name}`);
        }
        let depth = name.split('/').length - 1;
        let traversed = false;
        for (const part of raw.split('/')) {
            if (part === '..') {
                // A symlink before /.. changes which parent the filesystem reaches.
                if (traversed) throw new Error(`Ambiguous namespace link target: ${name}`);
                depth--;
            } else if (part && part !== '.') {
                depth++;
                traversed = true;
            }
            if (depth < 0) throw new Error(`Escaping namespace directory link: ${name}`);
        }
        links.set(name, {
            raw,
            target: path.posix.resolve('/', path.posix.dirname(name), raw).slice(1),
        });
    }
    for (const name of [...files, ...links.keys()]) {
        let parent = path.posix.dirname(name);
        while (parent !== '.') {
            if (links.has(parent)) throw new Error(`Namespace member below directory link: ${name}`);
            if (files.has(parent)) throw new Error(`Namespace member below file: ${name}`);
            parent = path.posix.dirname(parent);
        }
    }
    const staged = new Set(inputPaths);
    if (namespace.sparseStage && (staged.size !== namespace.stagedFiles.length ||
        namespace.stagedFiles.some(name => !staged.has(name)))) {
        throw new Error('Sparse staged files differ from the private stage');
    }
    for (const name of staged) {
        if (!safePath(name) || (!files.has(name) && !links.has(name))) {
            throw new Error(`Undeclared staged namespace input: ${name}`);
        }
    }
    // Only the ordered authenticated topology is reusable. Staging and disk checks stay request-local.
    let key;
    if (files.size + links.size <= MAX_INPUTS) {
        let minimumLength = 0;
        for (const name of files) minimumLength += name.length;
        for (const [name, link] of links) minimumLength += name.length + link.raw.length;
        if (minimumLength <= MAX_TOPOLOGY_KEY_LENGTH) {
            key = JSON.stringify([[...files], [...links].map(([name, link]) => [name, link.raw])]);
        }
    }
    const cacheKey = key && key.length <= MAX_TOPOLOGY_KEY_LENGTH ? key : undefined;
    const cached = cacheKey === undefined ? undefined : namespaceTopologies.get(cacheKey);
    let directories = cached?.directories;
    if (!directories) {
        directories = new Set(['/']);
        for (const name of [...files, ...links.keys()]) {
            let dir = path.posix.dirname('/' + name);
            while (!directories.has(dir)) {
                directories.add(dir);
                dir = path.posix.dirname(dir);
            }
        }
    }
    // Resolve casing from the authenticated inventory, never from the host filesystem.
    const spellings = ts.sys.useCaseSensitiveFileNames ? undefined : new Map();
    if (spellings) {
        for (const name of [...files, ...links.keys(), ...[...directories].map(dir => dir.slice(1))]) {
            if (!name) continue;
            const folded = name.toLowerCase();
            const previous = spellings.get(folded);
            if (previous && previous !== name) {
                throw new Error(`Ambiguous namespace path casing: ${name}`);
            }
            spellings.set(folded, name);
        }
    }
    const privateRoot = fs.realpathSync(root);
    let nofollowAny = false;
    if (process.platform === 'darwin') {
        let probe;
        try {
            probe = fs.openSync(privateRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY |
                DARWIN_O_NOFOLLOW_ANY);
            nofollowAny = true;
        } catch (error) {
            if (error.code !== 'EINVAL' && error.code !== 'ENOTSUP') throw error;
            throw new Error('Darwin private staged reads require O_NOFOLLOW_ANY', { cause: error });
        } finally {
            if (probe !== undefined) fs.closeSync(probe);
        }
    }
    const relative = p => path.posix.resolve(cwd, p).slice(1);
    const isTool = p => typeof p === 'string' && path.isAbsolute(p) &&
        path.resolve(p).startsWith(toolRoot + path.sep);
    const physical = name => path.join(privateRoot, name);

    function checkStagedLink(name, raw) {
        if (!staged.has(name)) return;
        let stat;
        try {
            const parent = path.dirname(physical(name));
            if (fs.realpathSync(parent) !== parent) {
                throw new Error(`Staged namespace link parent changed: ${name}`);
            }
            stat = fs.lstatSync(physical(name));
            if (!stat.isSymbolicLink() || fs.readlinkSync(physical(name)) !== raw) {
                throw new Error(`Staged namespace link changed: ${name}`);
            }
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                throw new Error(`Staged namespace link missing: ${name}`);
            }
            throw error;
        }
    }

    function canonical(name) {
        let parts = name ? name.split('/') : [];
        const seen = new Set();
        let linked = false;
        for (let i = 0; i < parts.length; i++) {
            let prefix = parts.slice(0, i + 1).join('/');
            const declared = spellings?.get(prefix.toLowerCase());
            if (declared && declared !== prefix) {
                parts = [...declared.split('/'), ...parts.slice(i + 1)];
                prefix = declared;
            }
            const link = links.get(prefix);
            if (!link) continue;
            if (seen.has(prefix) || seen.size >= 32) {
                throw new Error(`Cyclic namespace directory link: ${prefix}`);
            }
            seen.add(prefix);
            checkStagedLink(prefix, link.raw);
            parts = [...(link.target ? link.target.split('/') : []), ...parts.slice(i + 1)];
            linked = true;
            i = -1;
        }
        return { name: parts.join('/'), linked };
    }

    const fileLinks = new Set();
    for (const [name] of links) {
        const target = canonical(name);
        if (!target.linked || (!files.has(target.name) && !directories.has('/' + target.name))) {
            throw new Error(`Undeclared namespace link target: ${name}`);
        }
        if (files.has(target.name)) fileLinks.add(name);
    }
    let children = cached?.children;
    if (!children) {
        children = new Map();
        function addChild(parent, kind, name) {
            if (!children.has(parent)) children.set(parent, { files: new Set(), directories: new Set() });
            children.get(parent)[kind].add(name);
        }
        for (const file of files) addChild(path.posix.dirname('/' + file), 'files', path.posix.basename(file));
        for (const dir of directories) {
            if (dir !== '/') addChild(path.posix.dirname(dir), 'directories', path.posix.basename(dir));
        }
        for (const link of links.keys()) {
            addChild(path.posix.dirname('/' + link), fileLinks.has(link) ? 'files' : 'directories',
                path.posix.basename(link));
        }
    }
    if (cacheKey !== undefined) {
        const valueBytes = cached?.valueBytes ?? topologyValueBytes(directories, children);
        if (valueBytes <= MAX_CACHED_TOPOLOGY_VALUE_BYTES) {
            if (!cached) {
                cachedTopologyKeyLength += cacheKey.length;
                cachedTopologyValueBytes += valueBytes;
            }
            namespaceTopologies.delete(cacheKey);
            namespaceTopologies.set(cacheKey, { directories, children, valueBytes });
            while (namespaceTopologies.size > MAX_CACHED_TOPOLOGIES ||
                cachedTopologyKeyLength > MAX_CACHED_TOPOLOGY_KEY_LENGTH ||
                cachedTopologyValueBytes > MAX_CACHED_TOPOLOGY_VALUE_BYTES) {
                const oldest = namespaceTopologies.keys().next().value;
                const evicted = namespaceTopologies.get(oldest);
                namespaceTopologies.delete(oldest);
                cachedTopologyKeyLength -= oldest.length;
                cachedTopologyValueBytes -= evicted.valueBytes;
            }
        }
    }
    function entry(p, kind) {
        const found = canonical(relative(p));
        return (kind === 'files' ? files.has(found.name) : directories.has('/' + found.name))
            ? found : undefined;
    }
    function getEntries(p) {
        const dir = entry(p, 'directories');
        if (!dir) return { files: [], directories: [] };
        const listing = children.get('/' + dir.name);
        if (!listing) return { files: [], directories: [] };
        const prefix = path.posix.resolve(cwd, p);
        return {
            files: [...listing.files].filter(name => entry(path.posix.join(prefix, name), 'files')),
            directories: [...listing.directories].filter(name => entry(path.posix.join(prefix, name), 'directories')),
        };
    }
    let missingDeclaredRead = false;
    const sys = {
        ...ts.sys,
        getCurrentDirectory: () => cwd,
        fileExists: p => isTool(p) ? ts.sys.fileExists(p) : !!entry(p, 'files'),
        directoryExists: p => isTool(p) ? ts.sys.directoryExists(p) : !!entry(p, 'directories'),
        readFile: p => {
            if (isTool(p)) return ts.sys.readFile(p);
            const readStart = profile && process.hrtime.bigint();
            try {
                const entryStart = profile && process.hrtime.bigint();
                let file;
                try { file = entry(p, 'files'); }
                finally { if (profile) profile.recordNamespaceRead('entry', entryStart); }
                if (!file) return undefined;
                if (!staged.has(file.name)) {
                    missingDeclaredRead = true;
                    reportRead?.('unstaged');
                    return undefined;
                }
                let fd;
                try {
                    const name = physical(file.name);
                    let phaseStart = profile && process.hrtime.bigint();
                    if (!nofollowAny) {
                        let real;
                        try { real = fs.realpathSync(name); }
                        finally { if (profile) profile.recordNamespaceRead('realpath', phaseStart); }
                        if (real !== name) throw new Error(`Staged namespace file changed: ${file.name}`);
                    }
                    phaseStart = profile && process.hrtime.bigint();
                    try { fd = fs.openSync(name, fs.constants.O_RDONLY |
                        (nofollowAny ? DARWIN_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW)); }
                    finally { if (profile) profile.recordNamespaceRead('open', phaseStart); }
                    phaseStart = profile && process.hrtime.bigint();
                    let stat;
                    try { stat = fs.fstatSync(fd); }
                    finally { if (profile) profile.recordNamespaceRead('fstat', phaseStart); }
                    if (!stat.isFile() || (nofollowAny && stat.nlink !== 1)) {
                        throw new Error(`Staged namespace file changed: ${file.name}`);
                    }
                    if (!nofollowAny) {
                        phaseStart = profile && process.hrtime.bigint();
                        let current;
                        try { current = fs.statSync(name); }
                        finally { if (profile) profile.recordNamespaceRead('stat', phaseStart); }
                        phaseStart = profile && process.hrtime.bigint();
                        let realAfterOpen;
                        try { realAfterOpen = fs.realpathSync(name); }
                        finally { if (profile) profile.recordNamespaceRead('realpath', phaseStart); }
                        if (realAfterOpen !== name || current.ino !== stat.ino || current.dev !== stat.dev) {
                            throw new Error(`Staged namespace file changed: ${file.name}`);
                        }
                    }
                    phaseStart = profile && process.hrtime.bigint();
                    let bytes;
                    try { bytes = fs.readFileSync(fd); }
                    finally { if (profile) profile.recordNamespaceRead('read', phaseStart); }
                    phaseStart = profile && process.hrtime.bigint();
                    if (nofollowAny) {
                        let current;
                        try { current = fs.lstatSync(name); }
                        finally { if (profile) profile.recordNamespaceRead('stat', phaseStart); }
                        if (!current.isFile() || current.nlink !== 1 ||
                            current.ino !== stat.ino || current.dev !== stat.dev) {
                            throw new Error(`Staged namespace file changed: ${file.name}`);
                        }
                    } else {
                        let realAfterRead;
                        try { realAfterRead = fs.realpathSync(name); }
                        finally { if (profile) profile.recordNamespaceRead('realpath', phaseStart); }
                        if (realAfterRead !== name) {
                            throw new Error(`Staged namespace file changed: ${file.name}`);
                        }
                    }
                    phaseStart = profile && process.hrtime.bigint();
                    let text;
                    try {
                        if (bytes[0] === 0xff && bytes[1] === 0xfe) text = bytes.subarray(2).toString('utf16le');
                        else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
                            const swapped = Buffer.from(bytes.subarray(2));
                            swapped.swap16();
                            text = swapped.toString('utf16le');
                        } else {
                            text = bytes.subarray(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0)
                                .toString('utf8');
                        }
                    } finally { if (profile) profile.recordNamespaceRead('decode', phaseStart); }
                    reportRead?.('read', file.name);
                    return text;
                } catch (error) {
                    if (error.code === 'ELOOP') {
                        const changed = new Error(`Staged namespace file changed: ${file.name}`, { cause: error });
                        reportRead?.('hard', changed);
                        throw changed;
                    }
                    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                        if (namespace.sparseStage) {
                            const missing = new Error(`Staged namespace file missing: ${file.name}`, { cause: error });
                            reportRead?.('hard', missing);
                            throw missing;
                        }
                        missingDeclaredRead = true;
                        reportRead?.('unstaged');
                        return undefined;
                    }
                    reportRead?.('hard', error);
                    throw error;
                } finally {
                    if (fd !== undefined) fs.closeSync(fd);
                }
            } finally {
                if (profile) profile.recordNamespaceRead('wall', readStart);
            }
        },
        getDirectories: p => isTool(p) ? ts.sys.getDirectories(p) : getEntries(p).directories,
        readDirectory: (p, extensions, excludes, includes, depth) => {
            if (isTool(p)) return ts.sys.readDirectory(p, extensions, excludes, includes, depth);
            if (!entry(p, 'directories')) return [];
            return ts.matchFiles(p, extensions, excludes, includes, sys.useCaseSensitiveFileNames,
                cwd, depth, getEntries, sys.realpath);
        },
        realpath: p => {
            if (isTool(p)) return ts.sys.realpath(p);
            const found = entry(p, 'files') || entry(p, 'directories');
            return found ? '/' + found.name : p;
        },
        hadMissingDeclaredRead: () => missingDeclaredRead,
        assertNoMissingDeclaredReads: () => {
            if (missingDeclaredRead) throw new Error('Declared namespace input was not staged');
        },
    };
    return sys;
}

function virtualSystem(root, inputPaths, cwd, ts, toolRoot, namespace, reportRead, profile) {
    if (namespace !== undefined) {
        return virtualNamespaceSystem(root, inputPaths, cwd, ts, toolRoot, namespace, reportRead, profile);
    }
    const declared = new Set(inputPaths);
    const privateRoot = fs.realpathSync(root);
    const files = new Set();
    const directories = new Set(['/']);
    const links = new Set();
    const linkTargets = new Map();
    let sealed = false;
    const inside = p => p === privateRoot || p.startsWith(privateRoot + path.sep);
    const relative = p => path.posix.resolve(cwd, p).slice(1);
    const isTool = p => typeof p === 'string' && path.isAbsolute(p) &&
        path.resolve(p).startsWith(toolRoot + path.sep);

    function resolve(name) {
        let remaining = name ? name.split('/') : [];
        let current = '';
        let required = 0;
        const visited = new Set();
        while (remaining.length) {
            const part = remaining.shift();
            const candidate = path.join(root, current, part);
            let stat;
            try {
                stat = fs.lstatSync(candidate);
            } catch (error) {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                    if (required) throw new Error(`Missing input symlink target: ${name}`);
                    return undefined;
                }
                throw error;
            }
            const next = path.posix.join(current, part);
            if (stat.isSymbolicLink()) {
                if (!declared.has(next)) throw new Error(`Undeclared input symlink: ${next}`);
                if (visited.has(next) || visited.size >= 32) {
                    throw new Error(`Cyclic input symlink: ${next}`);
                }
                visited.add(next);
                const raw = fs.readlinkSync(candidate);
                if (sealed && (!linkTargets.has(next) || linkTargets.get(next) !== raw)) {
                    throw new Error(`Input symlink changed: ${next}`);
                }
                if (path.isAbsolute(raw) || raw.includes('\\') || raw.includes('\0')) {
                    throw new Error(`Unsafe input symlink: ${next}`);
                }
                const target = path.resolve(root, current, raw);
                if (target !== root && !target.startsWith(root + path.sep)) {
                    throw new Error(`Input symlink escaped the private input root: ${next}`);
                }
                const targetParts = path.relative(root, target).split(path.sep).filter(Boolean);
                remaining = [...targetParts, ...remaining];
                required = targetParts.length;
                current = '';
            } else {
                if (remaining.length && !stat.isDirectory()) return undefined;
                current = next;
                if (required) required--;
            }
        }
        const physical = path.join(root, current);
        const real = fs.realpathSync(physical);
        if (!inside(real) || real !== path.join(privateRoot, current)) {
            throw new Error('Input symlink escaped or changed within the private input root');
        }
        return { name: current, stat: fs.lstatSync(physical), linked: visited.size !== 0 };
    }

    // Check ordinary parent directories once during indexing. Request paths also include
    // tools and virtual flags, which are not staged under root; link paths still take the
    // full resolver, and every later lookup revalidates the filesystem independently.
    const parents = new Map();
    function ordinaryParent(name) {
        const parts = name.split('/');
        let prefix = '';
        for (let i = 0; i < parts.length - 1; i++) {
            prefix = prefix ? prefix + '/' + parts[i] : parts[i];
            let kind = parents.get(prefix);
            if (!kind) {
                try {
                    const stat = fs.lstatSync(path.join(root, prefix));
                    kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'absent';
                } catch (error) {
                    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
                    kind = 'absent';
                }
                parents.set(prefix, kind);
            }
            if (kind !== 'dir') return kind;
        }
        return 'dir';
    }

    for (const input of declared) {
        const parent = ordinaryParent(input);
        if (parent === 'absent') continue;
        let stat;
        if (parent === 'dir') {
            try {
                stat = fs.lstatSync(path.join(root, input));
            } catch (error) {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
                throw error;
            }
            if (stat.isFile()) {
                files.add(input);
                continue;
            }
            if (!stat.isSymbolicLink()) continue;
        }
        const entry = resolve(input);
        if (!entry) continue;
        if (entry.name === input && entry.stat.isFile()) files.add(input);
        else if (entry.linked && entry.stat.isDirectory() && fs.lstatSync(path.join(root, input)).isSymbolicLink()) {
            links.add(input);
            linkTargets.set(input, fs.readlinkSync(path.join(root, input)));
        } else if (entry.linked && entry.stat.isFile()) {
            throw new Error(`Unsupported input file symlink: ${input}`);
        }
    }
    for (const input of [...files, ...links]) {
        let dir = path.posix.dirname('/' + input);
        while (!directories.has(dir)) {
            directories.add(dir);
            dir = path.posix.dirname(dir);
        }
    }
    sealed = true;
    for (const link of links) {
        const entry = resolve(link);
        if (!entry || !entry.stat.isDirectory() || !directories.has('/' + entry.name)) {
            throw new Error(`Undeclared input symlink directory: ${link}`);
        }
    }
    const children = new Map();
    function addChild(parent, kind, name) {
        if (!children.has(parent)) children.set(parent, { files: new Set(), directories: new Set() });
        children.get(parent)[kind].add(name);
    }
    for (const file of files) addChild(path.posix.dirname('/' + file), 'files', path.posix.basename(file));
    for (const dir of directories) {
        if (dir !== '/') addChild(path.posix.dirname(dir), 'directories', path.posix.basename(dir));
    }
    for (const link of links) addChild(path.posix.dirname('/' + link), 'directories', path.posix.basename(link));

    function entry(p, kind) {
        const name = relative(p);
        // Only canonical names can take this shortcut. A realpath check on each lookup
        // catches parent replacement; aliases and changed paths use the full resolver.
        if (!links.has(name) && (files.has(name) || directories.has('/' + name))) {
            const physical = path.join(root, name);
            let real;
            try {
                real = fs.realpathSync(physical);
            } catch (error) {
                if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
            }
            if (real === path.join(privateRoot, name)) {
                let stat;
                try {
                    stat = fs.lstatSync(physical);
                } catch (error) {
                    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
                }
                if (stat && !stat.isSymbolicLink()) {
                    const allowed = kind === 'files' ? files.has(name) && stat.isFile()
                        : directories.has('/' + name) && stat.isDirectory();
                    return allowed ? { name, stat, linked: false } : undefined;
                }
            }
        }
        const result = resolve(name);
        if (!result) return undefined;
        const allowed = kind === 'files' ? files.has(result.name) && result.stat.isFile()
            : directories.has('/' + result.name) && result.stat.isDirectory();
        if (result.linked && !(result.stat.isFile() && files.has(result.name)) &&
            !(result.stat.isDirectory() && directories.has('/' + result.name))) {
            throw new Error(`Undeclared input symlink target: ${p}`);
        }
        return allowed ? result : undefined;
    }

    function getEntries(p) {
        const dir = entry(p, 'directories');
        if (!dir) return { files: [], directories: [] };
        const listing = children.get('/' + dir.name);
        if (!listing) return { files: [], directories: [] };
        const prefix = path.posix.resolve(cwd, p);
        return {
            files: [...listing.files].filter(name => entry(path.posix.join(prefix, name), 'files')),
            directories: [...listing.directories].filter(name => entry(path.posix.join(prefix, name), 'directories')),
        };
    }

    const sys = {
        ...ts.sys,
        getCurrentDirectory: () => cwd,
        fileExists: p => isTool(p) ? ts.sys.fileExists(p) : !!entry(p, 'files'),
        directoryExists: p => isTool(p) ? ts.sys.directoryExists(p) : !!entry(p, 'directories'),
        readFile: p => {
            if (isTool(p)) return ts.sys.readFile(p);
            const file = entry(p, 'files');
            if (!file) return undefined;
            const physical = path.join(privateRoot, file.name);
            const fd = fs.openSync(physical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
                const opened = fs.fstatSync(fd);
                if (!opened.isFile() || opened.dev !== file.stat.dev || opened.ino !== file.stat.ino ||
                    fs.realpathSync(physical) !== physical) {
                    throw new Error('Declared input changed during read');
                }
                const bytes = fs.readFileSync(fd);
                if (fs.realpathSync(physical) !== physical) {
                    throw new Error('Declared input changed during read');
                }
                if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
                if (bytes[0] === 0xfe && bytes[1] === 0xff) {
                    const swapped = Buffer.from(bytes.subarray(2));
                    swapped.swap16();
                    return swapped.toString('utf16le');
                }
                return bytes.subarray(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0).toString('utf8');
            } finally {
                fs.closeSync(fd);
            }
        },
        getDirectories: p => isTool(p) ? ts.sys.getDirectories(p) : getEntries(p).directories,
        readDirectory: (p, extensions, excludes, includes, depth) => {
            if (isTool(p)) return ts.sys.readDirectory(p, extensions, excludes, includes, depth);
            if (!entry(p, 'directories')) return [];
            return ts.matchFiles(p, extensions, excludes, includes, sys.useCaseSensitiveFileNames,
                cwd, depth, getEntries, sys.realpath);
        },
        realpath: p => {
            if (isTool(p)) return ts.sys.realpath(p);
            const found = entry(p, 'files') || entry(p, 'directories');
            return found ? '/' + found.name : p;
        },
    };
    return sys;
}

function toolStamp(name) {
    const stat = fs.statSync(name);
    return [fs.realpathSync(name), stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\0');
}

function isToolPath(name, toolRoot) {
    return path.isAbsolute(name) && path.resolve(name).startsWith(toolRoot + path.sep);
}

// Read-only candidate metadata. SourceParseHostMs excludes readFile time but includes host overhead.
function createTypecheckProfile() {
    const files = new Map();
    let pathBytes = 0;
    let requestNumber = 0;
    let started;
    let current;
    const elapsed = start => Number(process.hrtime.bigint() - start) / 1e6;
    const kind = name => /\.d\.[cm]?ts$/i.test(name) ? 'd.ts' :
        /\.tsx$/i.test(name) ? 'tsx' : /\.ts$/i.test(name) ? 'ts' : 'other';
    const readPhases = ['wall', 'entry', 'realpath', 'open', 'fstat', 'stat', 'read', 'decode'];
    const milliseconds = ns => +(Number(ns) / 1e6).toFixed(3);
    return {
        begin() {
            started = process.hrtime.bigint();
            requestNumber++;
            current = { configMs: 0, programMs: 0, diagnosticsMs: 0, instrumentationMs: 0,
                sourceHostMs: 0,
                sourceReadMs: 0, sourceLoads: 0, sourceBytes: 0,
                namespaceRead: Object.fromEntries(readPhases.map(name => [name, { count: 0, ns: 0n }])),
                namespaceBookkeepingNs: 0n,
                kinds: { 'd.ts': 0, ts: 0, tsx: 0, other: 0 }, dropped: 0 };
        },
        time: elapsed,
        get current() { return current; },
        recordNamespaceRead(phase, start) {
            const end = process.hrtime.bigint();
            const bucket = current.namespaceRead[phase];
            bucket.ns += end - start;
            bucket.count++;
            current.namespaceBookkeepingNs += process.hrtime.bigint() - end;
        },
        source(name, file, readMs, hostMs) {
            current.sourceHostMs += hostMs;
            current.sourceReadMs += readMs;
            if (!file) return;
            current.sourceLoads++;
            const type = kind(name);
            current.kinds[type]++;
            const bytes = Buffer.byteLength(file.text, 'utf8');
            current.sourceBytes += bytes;
            if (type === 'other') return;
            const size = Buffer.byteLength(name, 'utf8');
            let entry = files.get(name);
            if (!entry && (size > MAX_PROFILE_FILE_PATH_BYTES || files.size >= MAX_PROFILE_FILES ||
                pathBytes + size > MAX_PROFILE_PATH_BYTES)) {
                current.dropped++;
                return;
            }
            const digest = crypto.createHash('sha256').update(file.text, 'utf8').digest('hex');
            if (!entry) {
                entry = { path: name, kind: type, bytes, digest, seenRequests: 0,
                    unchangedRevisits: 0, parseHostMs: 0, lastRequest: 0 };
                files.set(name, entry);
                pathBytes += size;
            }
            if (entry.lastRequest !== requestNumber) {
                // This is a potential AST hit, not a cached or reused SourceFile.
                if (entry.lastRequest && entry.digest === digest) entry.unchangedRevisits++;
                entry.seenRequests++;
                entry.lastRequest = requestNumber;
            }
            entry.digest = digest;
            entry.bytes = bytes;
            entry.parseHostMs = Math.max(0, hostMs - readMs);
        },
        finish(outcome) {
            try {
                const memory = process.memoryUsage();
                const read = current.namespaceRead;
                const measured = read.entry.ns + read.realpath.ns + read.open.ns + read.fstat.ns +
                    read.stat.ns + read.read.ns + read.decode.ns;
                // "other" includes untimed path checks, closing, and sampling overhead;
                // bookkeepingMs measures only the time spent recording samples.
                const namespaceRead = {
                    wallMs: milliseconds(read.wall.ns), calls: read.wall.count,
                    entryMs: milliseconds(read.entry.ns), entryCalls: read.entry.count,
                    realpathMs: milliseconds(read.realpath.ns), realpathCalls: read.realpath.count,
                    metadataMs: milliseconds(read.open.ns + read.fstat.ns + read.stat.ns),
                    openCalls: read.open.count, fstatCalls: read.fstat.count, statCalls: read.stat.count,
                    byteReadMs: milliseconds(read.read.ns), byteReads: read.read.count,
                    decodeMs: milliseconds(read.decode.ns), decodes: read.decode.count,
                    bookkeepingMs: milliseconds(current.namespaceBookkeepingNs),
                    otherMs: milliseconds(read.wall.ns > measured ? read.wall.ns - measured : 0n),
                };
                const top = [...files.values()].sort((a, b) =>
                    b.unchangedRevisits - a.unchangedRevisits ||
                    b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, MAX_PROFILE_TOP)
                    .map(({ path, kind: type, bytes, seenRequests, unchangedRevisits, parseHostMs }) =>
                        ({ path, kind: type, bytes, seenRequests, unchangedRevisits,
                            parseHostMs: +parseHostMs.toFixed(3) }));
                const report = { event: 'clone_private_typecheck_profile', request: requestNumber,
                    outcome, totalMs: +elapsed(started).toFixed(3),
                    configMs: +current.configMs.toFixed(3),
                    programMs: +current.programMs.toFixed(3),
                    diagnosticsMs: +current.diagnosticsMs.toFixed(3),
                    instrumentationMs: +(current.instrumentationMs + Number(current.namespaceBookkeepingNs) / 1e6)
                        .toFixed(3),
                    namespaceRead,
                    sourceHostMs: +current.sourceHostMs.toFixed(3),
                    sourceReadMs: +current.sourceReadMs.toFixed(3),
                    sourceParseHostMs: +Math.max(0, current.sourceHostMs - current.sourceReadMs).toFixed(3),
                    sourceLoads: current.sourceLoads, sourceBytes: current.sourceBytes,
                    mode: current.mode || 'none',
                    kinds: current.kinds, trackedFiles: files.size, trackedPathBytes: pathBytes,
                    dropped: current.dropped, rssMiB: +(memory.rss / 1048576).toFixed(1),
                    heapMiB: +(memory.heapUsed / 1048576).toFixed(1), top };
                let line = JSON.stringify(report);
                if (Buffer.byteLength(line, 'utf8') > MAX_PROFILE_LINE_BYTES) {
                    report.top = [];
                    report.topTruncated = true;
                    line = JSON.stringify(report);
                }
                const output = Buffer.from(line + '\n');
                for (let offset = 0; offset < output.length;) {
                    const written = fs.writeSync(2, output, offset, output.length - offset);
                    if (!written) break;
                    offset += written;
                }
            } catch { /* Profiling must never affect worker responses. */ }
        },
    };
}

function profileSourceLoads(host, profile) {
    const readFile = host.readFile;
    const getSourceFile = host.getSourceFile;
    let load;
    host.readFile = name => {
        if (!load) return readFile(name);
        const start = process.hrtime.bigint();
        try { return readFile(name); }
        finally { load.readMs += profile.time(start); }
    };
    host.getSourceFile = (...args) => {
        const previous = load;
        const active = { readMs: 0 };
        load = active;
        const start = process.hrtime.bigint();
        let file;
        try { return file = getSourceFile(...args); }
        finally {
            const hostMs = profile.time(start);
            load = previous;
            const instrumentationStart = process.hrtime.bigint();
            try { profile.source(args[0], file, active.readMs, hostMs); }
            catch { /* Profiling must not change compiler behavior. */ }
            finally { profile.current.instrumentationMs += profile.time(instrumentationStart); }
        }
    };
}

function cachedBuilderDiagnostics(ts, host, config, sys, prior, jsonReads, toolRoot, transaction, profile) {
    const previousFiles = prior?.files;
    const previousTools = prior?.tools;
    const files = new Map();
    const tools = new Map();
    let version = prior?.version || 0;
    let bytes = 0;
    host.getSourceFile = (name, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
        const isTool = isToolPath(name, toolRoot);
        const previous = previousFiles?.get(name);
        const parseKey = JSON.stringify(languageVersionOrOptions);
        let text;
        if (isTool && previous && previousTools.get(name) === toolStamp(name)) {
            text = previous.text;
        } else {
            // Never satisfy a staged source from the previous request's in-memory snapshot.
            text = host.readFile(name);
        }
        if (text === undefined) return undefined;
        const file = !shouldCreateNewSourceFile && previous?.text === text &&
            previous.parseKey === parseKey ? previous.file :
            ts.createSourceFile(name, text, languageVersionOrOptions, false);
        if (file !== previous?.file) file.version = String(++version);
        files.set(name, { text, parseKey, file });
        bytes += text.length * 2;
        if (isTool) tools.set(name, toolStamp(name));
        return file;
    };
    // Builder mode replaces the compiler host loader, so instrument the replacement.
    if (profile) profileSourceLoads(host, profile);
    const builder = ts.createSemanticDiagnosticsBuilderProgram(config.fileNames, config.options,
        host, prior?.builder, undefined, config.projectReferences);
    const program = builder.getProgram();
    // This is getPreEmitDiagnostics' order and final deduplication, with builder semantics.
    const diagnostics = ts.sortAndDeduplicateDiagnostics([
        ...program.getConfigFileParsingDiagnostics(), ...program.getOptionsDiagnostics(),
        ...program.getSyntacticDiagnostics(), ...program.getGlobalDiagnostics(),
        ...builder.getSemanticDiagnostics(),
        ...(config.options.declaration || config.options.composite ? program.getDeclarationDiagnostics() : []),
    ]);
    sys.assertNoMissingDeclaredReads?.();
    const sources = new Set(program.getSourceFiles().map(file => file.fileName));
    transaction.unusedReads = new Set([...files.keys()]
        .filter(name => !name.endsWith('.json') && !sources.has(name) &&
            !isToolPath(name, toolRoot))
        .map(name => sys.realpath(name).slice(1)));
    // A reused builder can skip package resolution, but its still-used package JSON
    // must remain validated, cached, and visible as a current read hint.
    for (const [name, text] of prior?.jsonReads || []) {
        const canonical = sys.realpath(name);
        if (!jsonReads.has(name) && [...sources].some(source =>
            source.startsWith(path.posix.dirname(name) + '/') ||
            sys.realpath(source).startsWith(path.posix.dirname(canonical) + '/'))) {
            jsonReads.set(name, text);
            transaction.retainedReads ??= new Set();
            transaction.retainedReads.add(canonical.slice(1));
        }
    }
    if (!diagnostics.length && files.size <= MAX_CACHED_SOURCE_FILES &&
        bytes + [...jsonReads.values()].reduce((sum, text) => sum + text.length * 2, 0) <= MAX_CACHED_SOURCE_BYTES) {
        transaction.state = { ...transaction.identity, builder, files, tools,
            jsonReads, version };
    }
    return diagnostics;
}

function compile(request, manifest, ts, root, toolRoot, namespace, reportRead, transaction, profile) {
    const major = Number(ts.versionMajorMinor?.split('.')[0]);
    if (!Number.isInteger(major) || major < 5) throw new Error('TypeScript 5+ is required');
    if (request.cancel || request.inputs.length > MAX_INPUTS) {
        throw new Error('Cancelled or oversized clone-private typecheck request');
    }
    if (!safePath(manifest.bindir)) throw new Error('Unsafe compiler working directory');
    const project = checkArgs(manifest.args);
    const inputs = new Set(request.inputs);
    if ([...inputs].some(p => !safePath(p))) throw new Error('Unsafe request input');
    if (request.namespace !== undefined && namespace !== undefined && namespace !== request.namespace) {
        throw new Error('Conflicting authenticated input namespace');
    }
    const authenticated = request.namespace || namespace;
    const staged = authenticated?.sparseStage ? new Set(authenticated.stagedFiles) :
        request.namespace === undefined ? inputs :
            new Set([...request.namespace.files, ...Object.keys(request.namespace.links)]);
    if (request.namespace !== undefined &&
        [...request.namespace.files, ...Object.keys(request.namespace.links)].some(p => !inputs.has(p))) {
        throw new Error('Namespace input is not a declared request input');
    }
    const cwd = '/' + manifest.bindir;
    const projectPath = path.posix.resolve(cwd, project);
    if (!inputs.has(projectPath.slice(1))) throw new Error('Project is not a declared request input');
    if (authenticated?.sparseStage && !staged.has(projectPath.slice(1))) {
        throw new Error('Project is not a staged private input');
    }
    if (request.args.length !== 2 || request.args[0] !== '--project=' + projectPath.slice(1) ||
        !request.args[1].startsWith('--output=')) {
        throw new Error('Unexpected clone-private typecheck request');
    }
    const output = request.args[1].slice('--output='.length);
    if (!safePath(output) || output !== manifest.output) throw new Error('Unexpected marker output');
    let validatingJson = false;
    const sys = virtualSystem(root, staged, cwd, ts, toolRoot, authenticated,
        (kind, value) => {
            if (kind !== 'read' || !validatingJson) reportRead?.(kind, value);
        }, profile);
    let prior;
    let jsonReads;
    if (transaction && authenticated && Array.isArray(authenticated.files)) {
        const topology = JSON.stringify([authenticated.files, Object.entries(authenticated.links)]);
        if (topology.length <= MAX_TOPOLOGY_KEY_LENGTH) {
            const identity = { ts, key: JSON.stringify([fs.realpathSync(root), toolRoot,
                projectPath, manifest, topology]) };
            transaction.identity = identity;
            const cached = transaction.previous;
            if (cached?.ts === ts && cached.key === identity.key) {
                try {
                    if ([...cached.tools].every(([name, stamp]) => toolStamp(name) === stamp)) prior = cached;
                } catch { /* Missing or replaced tools require a fresh program. */ }
            }
            if (prior && authenticated.sparseStage &&
                [...prior.jsonReads.keys(), ...prior.files.keys()].some(name =>
                    !isToolPath(name, toolRoot) && !staged.has(sys.realpath(name).slice(1)))) {
                // A changed import may no longer need an old input; don't force a sparse retry.
                prior = undefined;
            }
            jsonReads = new Map();
            const readFile = sys.readFile;
            sys.readFile = name => {
                const text = readFile(name);
                if (!validatingJson && name.endsWith('.json') && !isToolPath(name, toolRoot) &&
                    text !== undefined) jsonReads.set(name, text);
                return text;
            };
            if (prior) {
                validatingJson = true;
                try {
                    for (const [name, text] of prior.jsonReads) {
                        if (sys.readFile(name) !== text) {
                            prior = undefined;
                            break;
                        }
                    }
                } finally {
                    validatingJson = false;
                }
            }
        }
    }
    const configStart = profile && process.hrtime.bigint();
    const cli = ts.parseCommandLine(manifest.args);
    // Match tsc's executeCommandLine: CLI file-path options are relative to its working directory,
    // not to the tsconfig directory. Composite reference checks require absolute rootDir/outDir.
    for (const option of ['project', 'rootDir', 'outDir', 'declarationDir']) {
        if (cli.options[option]) cli.options[option] = path.posix.resolve(cwd, cli.options[option]);
    }
    const diagnosticsHost = {
        getCanonicalFileName: name => sys.useCaseSensitiveFileNames ? name : name.toLowerCase(),
        getCurrentDirectory: sys.getCurrentDirectory,
        getNewLine: () => sys.newLine,
    };
    const raw = ts.readConfigFile(projectPath, sys.readFile);
    if (raw.error) {
        if (profile) profile.current.configMs = profile.time(configStart);
        sys.assertNoMissingDeclaredReads?.();
        return cli.options.pretty ? ts.formatDiagnosticsWithColorAndContext([raw.error], diagnosticsHost) :
            ts.formatDiagnostics([raw.error], diagnosticsHost);
    }
    const config = ts.parseJsonConfigFileContent(raw.config, sys, path.posix.dirname(projectPath),
        cli.options, projectPath);
    if (profile) profile.current.configMs = profile.time(configStart);
    if (prior && [...jsonReads].some(([name, text]) => prior.jsonReads.get(name) !== text)) {
        prior = undefined;
    }
    for (const option of ['generateTrace', 'tsBuildInfoFile', 'incremental',
        'emitDeclarationOnly', 'noCheck']) {
        if (config.options[option]) throw new Error(`Unsupported typecheck config: ${option}`);
    }
    if (!config.options.noEmit) throw new Error('Typecheck must not emit files');
    const diagnostics = [...cli.errors, ...config.errors];
    if (!diagnostics.length) {
        const host = ts.createCompilerHost(config.options, false);
        host.getCurrentDirectory = sys.getCurrentDirectory;
        host.getDefaultLibFileName = options => ts.getDefaultLibFilePath(options);
        host.fileExists = sys.fileExists;
        host.readFile = sys.readFile;
        host.directoryExists = sys.directoryExists;
        host.getDirectories = sys.getDirectories;
        host.readDirectory = sys.readDirectory;
        host.realpath = sys.realpath;
        host.getEnvironmentVariable = () => '';
        host.writeFile = () => { throw new Error('Typecheck worker must not emit files'); };
        if (jsonReads) {
            if (profile) profile.current.mode = 'builder';
            const start = profile && process.hrtime.bigint();
            diagnostics.push(...cachedBuilderDiagnostics(ts, host, config, sys, prior,
                jsonReads, toolRoot, transaction, profile));
            if (profile) profile.current.programMs = profile.time(start);
        } else {
            if (profile) profile.current.mode = 'fresh';
            if (profile) profileSourceLoads(host, profile);
            const start = profile && process.hrtime.bigint();
            const program = ts.createProgram({ rootNames: config.fileNames, options: config.options,
                projectReferences: config.projectReferences, host });
            if (profile) profile.current.programMs = profile.time(start);
            const diagnosticsStart = profile && process.hrtime.bigint();
            diagnostics.push(...ts.getPreEmitDiagnostics(program));
            if (profile) profile.current.diagnosticsMs = profile.time(diagnosticsStart);
        }
    }
    sys.assertNoMissingDeclaredReads?.();
    if (!diagnostics.length) return '';
    return config.options.pretty ? ts.formatDiagnosticsWithColorAndContext(diagnostics, diagnosticsHost) :
        ts.formatDiagnostics(diagnostics, diagnosticsHost);
}

function readHintCollector(files, inputs) {
    const observed = new Set();
    const declaredHints = new Set(files);
    const requestedHints = new Set(inputs);
    let hintBytes = 0;
    let hintsOverflowed = false;
    const recordRead = name => {
        if (hintsOverflowed || observed.has(name)) return;
        const bytes = Buffer.from(name, 'utf8');
        // A hint is optional: omit the entire set if its exact encoding cannot fit the budget.
        if (!safePath(name) || utf8.decode(bytes) !== name ||
            !declaredHints.has(name) || !requestedHints.has(name) ||
            observed.size >= MAX_HINT_READS ||
            hintBytes + 1 + varint(bytes.length).length + bytes.length > MAX_HINT_BYTES) {
            hintsOverflowed = true;
            observed.clear();
            return;
        }
        hintBytes += 1 + varint(bytes.length).length + bytes.length;
        observed.add(name);
    };
    return { observed, recordRead, get overflowed() { return hintsOverflowed; } };
}

function handle(request, manifest, ts, root, toolRoot, namespace, manifestRead, cache, profile) {
    profile?.begin();
    let outcome = 'failure';
    let unstagedRead = false;
    let selectedFailure;
    const authenticated = request.namespace || namespace;
    const hints = authenticated?.collectReads ?
        readHintCollector(authenticated.files, request.inputs) : undefined;
    const observed = hints?.observed;
    const recordRead = name => hints?.recordRead(name);
    if (manifestRead !== undefined) recordRead(manifestRead);
    const reportRead = (kind, value) => {
        if (kind === 'unstaged') unstagedRead = true;
        else if (kind === 'hard') selectedFailure = value;
        else if (kind === 'read') recordRead(value);
    };
    const needsFullStage = () => (request.namespace || namespace)?.sparseStage &&
        unstagedRead && !selectedFailure;
    const transaction = cache instanceof Map ? { previous: cache.get('state') } : undefined;
    if (transaction) cache.delete('state');
    try {
        const diagnostics = compile(request, manifest, ts, root, toolRoot, namespace, reportRead,
            transaction, profile);
        if (selectedFailure) throw selectedFailure;
        if (needsFullStage()) {
            outcome = 'retry';
            return encodeResponse(request.id, 0, '', undefined, NEED_FULL_STAGE);
        }
        if (!diagnostics && transaction?.state) cache.set('state', transaction.state);
        if (!diagnostics && observed && transaction) {
            for (const name of transaction.unusedReads || []) observed.delete(name);
            for (const name of transaction.retainedReads || []) recordRead(name);
        }
        outcome = diagnostics ? 'diagnostics' : 'success';
        return encodeResponse(request.id, diagnostics ? 1 : 0, diagnostics,
            diagnostics ? undefined : MARKER, undefined,
            diagnostics || hints?.overflowed ? undefined : observed);
    } catch (error) {
        if (needsFullStage()) {
            outcome = 'retry';
            return encodeResponse(request.id, 0, '', undefined, NEED_FULL_STAGE);
        }
        const failure = selectedFailure || error;
        return encodeResponse(request.id, 1, String(failure.stack || failure) + '\n');
    } finally {
        profile?.finish(outcome);
    }
}

function readFrame() {
    const bytes = [];
    for (let i = 0; i < 5; i++) {
        const byte = Buffer.alloc(1);
        if (!fs.readSync(0, byte, 0, 1, null)) {
            if (!bytes.length) return null;
            throw new Error('Truncated request length');
        }
        bytes.push(byte[0]);
        if (!(byte[0] & 128)) break;
    }
    const length = readVarint(Buffer.from(bytes), { offset: 0 });
    if (typeof length !== 'number' || length > MAX_FRAME) throw new Error('Oversized work request');
    const frame = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
        const n = fs.readSync(0, frame, offset, length - offset, null);
        if (!n) throw new Error('Truncated work request');
        offset += n;
    }
    return frame;
}

function readObservedManifest(root, name) {
    const physical = path.join(fs.realpathSync(root), name);
    const nofollow = process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(physical, fs.constants.O_RDONLY | nofollow | fs.constants.O_NONBLOCK);
    try {
        const opened = fs.fstatSync(fd);
        const current = fs.statSync(physical);
        if (!opened.isFile() || opened.ino !== current.ino || opened.dev !== current.dev ||
            fs.realpathSync(physical) !== physical) {
            throw new Error(`Manifest input changed: ${name}`);
        }
        const bytes = fs.readFileSync(fd);
        if (fs.realpathSync(physical) !== physical) throw new Error(`Manifest input changed: ${name}`);
        return bytes.toString('utf8');
    } finally {
        fs.closeSync(fd);
    }
}

function main() {
    const rootArg = process.argv.find(a => a.startsWith('--private-input-root='));
    const manifestArg = process.argv.find(a => a.startsWith('--manifest='));
    if (!rootArg || !manifestArg || !process.argv.includes('--inline-output') ||
        !process.argv.includes('--persistent_worker')) throw new Error('Invalid worker startup');
    const root = path.resolve(rootArg.slice('--private-input-root='.length));
    const name = manifestArg.slice('--manifest='.length);
    if (!safePath(name)) throw new Error('Unsafe manifest path');
    const toolRoot = path.resolve(root, '..', 'tools');
    const builderCache = process.env.CLONE_PRIVATE_TYPECHECK_SEMANTIC_CACHE === '1' ? new Map() : undefined;
    const profile = process.env.CLONE_PRIVATE_TYPECHECK_PROFILE === '1' ? createTypecheckProfile() : undefined;
    let loadedTool;
    for (;;) {
        const frame = readFrame();
        if (frame === null) break;
        const request = decodeRequest(frame);
        if (!request.namespace.files.includes(name) || !request.inputs.includes(name) ||
            (request.namespace.sparseStage && !request.namespace.stagedFiles.includes(name))) {
            throw new Error('Manifest is not an authenticated private input');
        }
        // The manifest is an ordinary input and must be read again after every stopped input swap.
        const manifest = JSON.parse(readObservedManifest(root, name));
        if (!safePath(manifest.typescript)) throw new Error('Unsafe TypeScript tool path');
        const toolPath = path.join(toolRoot, manifest.typescript);
        if (builderCache) {
            const stamp = toolStamp(toolPath);
            const resolved = require.resolve(toolPath);
            if (loadedTool && (loadedTool.resolved !== resolved || loadedTool.stamp !== stamp)) {
                builderCache.clear();
                delete require.cache[loadedTool.resolved];
            }
            loadedTool = { resolved, stamp };
        }
        const ts = require(toolPath);
        const response = handle(request, manifest, ts, root, toolRoot, undefined,
            request.namespace.collectReads ? name : undefined, builderCache, profile);
        for (let offset = 0; offset < response.length;) {
            offset += fs.writeSync(1, response, offset, response.length - offset);
        }
    }
}

if (require.main === module) main();
module.exports = { checkArgs, compile, decodeFields, decodeRequest, encodeResponse, handle,
    createTypecheckProfile, readHintCollector, safePath, virtualSystem };
