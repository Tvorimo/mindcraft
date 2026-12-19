import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSchematicsDirectory } from './config.js';
import { requireExactJavaRelease } from './registry.js';

const FORMAT_EXTENSIONS = Object.freeze({
    '.schem': 'sponge',
    '.schematic': 'mcedit',
});
function requireSafeSegment(value, label) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..'
        || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(value)) {
        throw new TypeError(`safe ${label} required`);
    }
    return value;
}

function containedBy(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function assertNoSymlinkComponents(absolutePath) {
    const parsed = path.parse(absolutePath);
    let current = parsed.root;
    let stat;
    const components = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
    if (components.length === 0) components.push('');
    for (const component of components) {
        current = path.join(current, component);
        stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${current}`);
    }
    return stat;
}

async function checkedPath(root, candidate) {
    if (!containedBy(root, candidate)) throw new Error('schematic path escapes configured directory');
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${candidate}`);
    const canonical = await fs.realpath(candidate);
    if (!containedBy(root, canonical) || canonical !== candidate) {
        throw new Error(`schematic path is not canonical within configured directory: ${candidate}`);
    }
    return stat;
}

function warning(code, message, directory) {
    return Object.freeze({ code, message, directory });
}

/** Discover version-suffixed compiled files at SCHEMATICS_DIR/<pack>/<name>/<release>.<format>. */
export async function discoverSchematics(options = {}) {
    const configuredDirectory = resolveSchematicsDirectory(options);
    let rootStat;
    try {
        rootStat = await assertNoSymlinkComponents(configuredDirectory);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return Object.freeze({
                directory: configuredDirectory,
                entries: Object.freeze([]),
                warnings: Object.freeze([warning('missing-directory', 'No local compiled schematics directory is present.', configuredDirectory)]),
            });
        }
        throw error;
    }
    if (!rootStat.isDirectory()) throw new Error(`schematic directory must be a directory: ${configuredDirectory}`);

    const root = await fs.realpath(configuredDirectory);
    if (root !== configuredDirectory) throw new Error(`schematic directory is not canonical: ${configuredDirectory}`);
    const entries = [];

    for (const packName of await fs.readdir(root)) {
        const packPath = path.join(root, packName);
        if (!(await checkedPath(root, packPath)).isDirectory()) continue;
        const pack = requireSafeSegment(packName, 'pack name');

        for (const assetName of await fs.readdir(packPath)) {
            const assetPath = path.join(packPath, assetName);
            if (!(await checkedPath(root, assetPath)).isDirectory()) continue;
            const name = requireSafeSegment(assetName, 'schematic name');

            for (const versionName of await fs.readdir(assetPath)) {
                const filePath = path.join(assetPath, versionName);
                if (!(await checkedPath(root, filePath)).isFile()) continue;
                const extension = path.extname(versionName);
                const format = FORMAT_EXTENSIONS[extension];
                if (!format) continue;
                const version = versionName.slice(0, -extension.length);
                requireExactJavaRelease(version);
                entries.push(Object.freeze({ pack, name, version, format, path: filePath }));
            }
        }
    }

    entries.sort((left, right) => left.pack.localeCompare(right.pack)
        || left.name.localeCompare(right.name)
        || left.version.localeCompare(right.version)
        || left.format.localeCompare(right.format));
    const warnings = entries.length === 0
        ? [warning('empty-directory', 'The compiled schematics directory contains no versioned schematic files.', root)]
        : [];
    return Object.freeze({
        directory: root,
        entries: Object.freeze(entries),
        warnings: Object.freeze(warnings),
    });
}

/** Select one exact pack/name/release; never guess a pack or fall back to another release/format. */
export function selectSchematic(catalog, selection) {
    if (!catalog || !Array.isArray(catalog.entries)) throw new TypeError('schematic catalogue required');
    if (!selection || typeof selection !== 'object') throw new TypeError('schematic selection required');
    const pack = requireSafeSegment(selection.pack, 'pack name');
    const name = requireSafeSegment(selection.name, 'schematic name');
    const version = requireExactJavaRelease(selection.version);
    if (selection.format !== undefined && !Object.values(FORMAT_EXTENSIONS).includes(selection.format)) {
        throw new TypeError('supported schematic format required');
    }

    const matches = catalog.entries.filter((entry) => entry.pack === pack
        && entry.name === name
        && entry.version === version
        && (selection.format === undefined || entry.format === selection.format));
    if (matches.length === 0) throw new Error(`schematic variant unavailable: ${pack}/${name}@${version}`);
    if (matches.length > 1) throw new Error(`schematic selection is ambiguous; specify a format: ${pack}/${name}@${version}`);
    return matches[0];
}
