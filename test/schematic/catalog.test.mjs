import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { discoverSchematics, selectSchematic } from '../../src/agent/library/schematic/catalog.js';
import { RUNTIME_ROOT } from '../../src/agent/library/schematic/config.js';

const byte = (value) => Buffer.from([value & 0xff]);
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const string = (value) => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(data.length);
    return Buffer.concat([length, data]);
};
const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

async function createFixture(t) {
    const tempParent = path.join(RUNTIME_ROOT, 'tmp');
    await fs.mkdir(tempParent, { recursive: true });
    const root = await fs.mkdtemp(path.join(tempParent, 'schematic-catalog-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

async function addSchematic(root, pack, name, release, extension = '.schem') {
    const file = path.join(root, pack, name, `${release}${extension}`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const document = extension === '.schematic'
        ? compound('', [tag(3, 'DataVersion', int(1234)), tag(2, 'Width', short(1)),
            tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
            byteArray('Blocks', [1]), byteArray('Data', [0])])
        : compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
            tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
            tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
            byteArray('BlockData', [0])]);
    await fs.writeFile(file, document);
    return file;
}

test('environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases', async (t) => {
    const root = await createFixture(t);
    const environmentDirectory = path.join(root, 'environment');
    const configuredDirectory = path.join(root, 'configured');
    await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.20.4');
    await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.21.6');
    await addSchematic(environmentDirectory, 'pack-beta', 'tower', '1.21');
    await addSchematic(configuredDirectory, 'ignored-pack', 'wrong-source', '1.21.6');

    const catalog = await discoverSchematics({
        env: { SCHEMATICS_DIR: environmentDirectory },
        config: { schematics_dir: configuredDirectory },
        projectRoot: RUNTIME_ROOT,
    });

    assert.equal(catalog.directory, await fs.realpath(environmentDirectory));
    assert.deepEqual(catalog.entries.map(({ pack, name, version }) => `${pack}/${name}@${version}`), [
        'pack-alpha/house@1.20.4',
        'pack-alpha/house@1.21.6',
        'pack-beta/tower@1.21',
    ]);
    assert.deepEqual(catalog.warnings, []);
    assert.equal(selectSchematic(catalog, { pack: 'pack-alpha', name: 'house', version: '1.21.6' }).version, '1.21.6');
});

test('configured relative paths resolve through the shared directory configuration', async (t) => {
    const root = await createFixture(t);
    await addSchematic(root, 'pack-three', 'bridge', '1.20');
    const relative = path.relative(RUNTIME_ROOT, root);

    const catalog = await discoverSchematics({
        env: {},
        config: { schematics_dir: relative },
        projectRoot: RUNTIME_ROOT,
    });

    assert.equal(catalog.directory, await fs.realpath(root));
    assert.equal(catalog.entries[0].pack, 'pack-three');
});

test('missing and empty optional directories return distinct structured warnings', async (t) => {
    const root = await createFixture(t);
    const missing = await discoverSchematics({ env: { SCHEMATICS_DIR: path.join(root, 'missing') }, config: {}, projectRoot: RUNTIME_ROOT });
    const empty = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

    assert.deepEqual(missing.entries, []);
    assert.equal(missing.warnings[0].code, 'missing-directory');
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.warnings[0].code, 'empty-directory');
});

test('selection honors pack, exact release and format without fallback', async (t) => {
    const root = await createFixture(t);
    await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schem');
    await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schematic');
    const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

    assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20.4' }), /ambiguous/);
    assert.equal(selectSchematic(catalog, {
        pack: 'pack-one', name: 'hall', version: '1.20.4', format: 'mcedit',
    }).format, 'mcedit');
    assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20' }), /unavailable/);
    assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: 'latest' }), /exact Java release required/);
    assert.throws(() => selectSchematic(catalog, { pack: '../pack-one', name: 'hall', version: '1.20.4' }), /safe pack name required/);
    assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: '../hall', version: '1.20.4' }), /safe schematic name required/);
});

test('catalog ingress rejects symlink roots, pack paths and schematic files', async (t) => {
    const root = await createFixture(t);
    const outside = path.join(root, 'outside');
    await addSchematic(outside, 'pack-outside', 'house', '1.21.6');
    const content = path.join(root, 'content');
    await fs.mkdir(content);
    const linkedRoot = path.join(root, 'linked-root');
    await fs.symlink(content, linkedRoot, 'dir');
    await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: linkedRoot }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);

    const linkedPack = path.join(content, 'pack-link');
    await fs.symlink(outside, linkedPack, 'dir');
    await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
    await fs.unlink(linkedPack);

    const packPath = path.join(content, 'pack-file');
    const assetPath = path.join(packPath, 'house');
    await fs.mkdir(assetPath, { recursive: true });
    await fs.symlink(path.join(outside, 'pack-outside', 'house', '1.21.6.schem'), path.join(assetPath, '1.21.6.schem'));
    await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
});

test('catalog ingress rejects version aliases instead of treating them as variants', async (t) => {
    const root = await createFixture(t);
    const alias = path.join(root, 'pack-one', 'house', 'latest.schem');
    await fs.mkdir(path.dirname(alias), { recursive: true });
    await fs.writeFile(alias, 'not a release variant');

    await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT }), /exact Java release required/);
});


test('catalog validates each configured root and child path once', async (t) => {
    const root = await createFixture(t);
    const file = await addSchematic(root, 'pack-two', 'tower', '1.20.4');
    const asset = path.dirname(file);
    const pack = path.dirname(asset);
    const ignored = path.join(asset, 'notes.txt');
    await fs.writeFile(ignored, 'not a schematic');
    const calls = new Map();
    const lstat = fs.lstat.bind(fs);
    t.mock.method(fs, 'lstat', async (candidate, ...args) => {
        calls.set(candidate, (calls.get(candidate) ?? 0) + 1);
        return lstat(candidate, ...args);
    });

    const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

    assert.equal(catalog.entries.length, 1);
    for (const candidate of [root, pack, asset, file, ignored]) {
        assert.equal(calls.get(candidate), 1, `expected one lstat for ${candidate}`);
    }
});

test('catalog rejects symlink ancestors, asset directories and ignored or dangling entries', async (t) => {
    const root = await createFixture(t);
    const content = path.join(root, 'content');
    const pack = path.join(content, 'pack-two');
    const asset = path.join(pack, 'tower');
    await fs.mkdir(asset, { recursive: true });
    const options = (directory) => ({ env: { SCHEMATICS_DIR: directory }, config: {}, projectRoot: RUNTIME_ROOT });
    const linkedAncestor = path.join(root, 'linked-ancestor');
    await fs.symlink(content, linkedAncestor, 'dir');
    await assert.rejects(discoverSchematics(options(path.join(linkedAncestor, 'pack-two'))), /symbolic link/);

    const linkedAsset = path.join(pack, 'linked-asset');
    await fs.symlink(asset, linkedAsset, 'dir');
    await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
    await fs.unlink(linkedAsset);

    const ignoredLink = path.join(asset, 'notes.txt');
    await fs.symlink(path.join(root, 'missing'), ignoredLink);
    await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
});
