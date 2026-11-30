import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { realpath, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import nbt from 'prismarine-nbt';
import { loadRelease, requireSecureReferencePlatform, validateBlueprint, validateState } from '../../../schematics/tooling/history_registry.mjs';
import { convertBlueprint } from '../../../schematics/tooling/convert_history.mjs';
import { validateSpongeStructure } from './sponge_structure.js';
import { parseBoundedNbt } from './bounded_nbt.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const inventoryPath = path.join(projectRoot, 'schematics/tooling/historical_artifacts.v1.json');
const inventoryHash = '815a8dc6780bf7bc1e11c7c5ea6b50409a5bb6a4b5e496117e418aae0f49b174';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
export const referenceLimit = 32 * 1024 * 1024;
const reportLimit = 1024 * 1024;

// JSON.parse establishes the grammar; this bounded traversal then compares the
// decoded member names separately within each object, including nested objects.
function parseProvenance(text, limit = reportLimit) {
  if (text.length > limit) throw new Error('provenance too large');
  const result = JSON.parse(text);
  let i = 0;
  const whitespace = () => { while (i < text.length && /[\x20\t\r\n]/.test(text[i])) i++; };
  const string = () => {
    const start = i++;
    while (i < text.length) {
      const c = text[i++];
      if (c === '\\') i++;
      else if (c === '"') return JSON.parse(text.slice(start, i));
    }
    throw new Error('unterminated provenance string');
  };
  const value = depth => {
    if (depth > 128) throw new Error('provenance nesting limit');
    whitespace();
    if (text[i] === '"') { string(); return; }
    if (text[i] === '{') {
      i++; whitespace();
      const keys = new Set();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        whitespace();
        const key = string();
        if (keys.has(key)) throw new Error('duplicate provenance fields');
        keys.add(key);
        whitespace(); i++; // colon, already checked by JSON.parse
        value(depth + 1); whitespace();
        if (text[i++] === '}') return;
      }
    }
    if (text[i] === '[') {
      i++; whitespace();
      if (text[i] === ']') { i++; return; }
      for (;;) {
        value(depth + 1); whitespace();
        if (text[i++] === ']') return;
      }
    }
    while (i < text.length && !/[\x20\t\r\n,\]}]/.test(text[i])) i++;
  };
  value(0);
  return result;
}

// Node has no openat interface. On Linux, /proc/self/fd provides descriptor-
// relative traversal: every component is opened without following symlinks.
// Verify the opened path and inode again after reading; unsupported platforms
// and concurrent replacement/rename fail closed. Never reopen bytes by name.
export async function readReference(filename, { limit = referenceLimit, missing = false } = {}) {
  requireSecureReferencePlatform();
  const absolute = path.resolve(filename);
  const parts = absolute.split('/').filter(Boolean);
  const handles = [];
  try {
    let current = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    handles.push(current);
    for (const part of parts.slice(0, -1)) {
      current = await open(`/proc/self/fd/${current.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(current);
    }
    if (!parts.length) throw new Error('reference is not a regular file');
    const verifyDirectories = async () => {
      for (let n = 0; n < handles.length; n++) {
        const expected = n === 0 ? '/' : `/${parts.slice(0, n).join('/')}`;
        const held = await handles[n].stat({ bigint: true });
        const named = await lstat(expected, { bigint: true });
        if (!held.isDirectory() || !named.isDirectory() || held.dev !== named.dev || held.ino !== named.ino
            || await realpath(`/proc/self/fd/${handles[n].fd}`) !== expected) throw new Error('reference directory changed');
      }
    };
    await verifyDirectories();
    let file;
    try {
      file = await open(`/proc/self/fd/${current.fd}/${parts.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (!missing || error.code !== 'ENOENT') throw error;
      await verifyDirectories();
      return null;
    }
    handles.push(file);
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error('invalid or oversized reference file');
    // Read at most the initial size plus one byte, even if a writer keeps
    // extending the file while the verification is in progress.
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const data = buffer.subarray(0, length);
    const after = await file.stat({ bigint: true });
    const named = await lstat(absolute, { bigint: true });
    const relativeNamed = await lstat(`/proc/self/fd/${current.fd}/${parts.at(-1)}`, { bigint: true });
    if (await realpath(absolute) !== absolute || !named.isFile() || named.dev !== before.dev || named.ino !== before.ino
        || !relativeNamed.isFile() || relativeNamed.dev !== before.dev || relativeNamed.ino !== before.ino
        || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || BigInt(data.length) !== before.size) {
      throw new Error('reference changed during read');
    }
    handles.pop();
    try { await verifyDirectories(); } finally { handles.push(file); }
    return data;
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

export function historicalInventoryFromBytes(bytes) {
  if (hash(bytes) !== inventoryHash) throw new Error('historical inventory is untrusted');
  return JSON.parse(bytes).artifacts;
}

// This format asserts only membership of an exact path and hash in the pinned
// inventory. Its canonical encoding also makes duplicate/extra fields invalid.
export function historicalInventoryMetadata(artifactPath, sha256, targetVersion) {
  return JSON.stringify({ format: 'historical-inventory-v1', artifactPath,
    artifact: path.posix.basename(artifactPath), targetVersion, sha256,
    inventorySha256: inventoryHash, validation: 'HISTORICAL_UNKNOWN' }, null, 2) + '\n';
}

export async function validateHistoricalMetadata(text, report, relativePath, historicalHash, digest, data) {
  const variant = /^(.+)\.mc(\d+(?:\.\d+)+)\.schem$/.exec(path.posix.basename(relativePath));
  if (!variant || /(?:^|\.)mc\d/i.test(variant[1]) || !historicalHash || historicalHash !== digest
      || text !== historicalInventoryMetadata(relativePath, digest, variant[2])
      || report.format !== 'historical-inventory-v1') throw new Error('invalid historical inventory provenance');
  const { parsed } = await parseBoundedNbt(data);
  validateSpongeStructure(parsed);
  if (nbt.simplify(parsed).DataVersion !== loadRelease(variant[2]).dataVersion) throw new Error('historical target DataVersion mismatch');
}

// Status is an assertion about these exact bytes, not the name used to find them.
// STRICT_VALIDATED checks content and blueprint correspondence, not authorship.
// Mutable sidecars and checksums are not signatures.
async function verifyProvenance(filename, bytes, snapshot) {
  try {
    const absolute = path.resolve(filename);
    const actual = await readReference(absolute);
    if (snapshot) snapshot.source = actual;
    const data = bytes ?? actual;
    if (bytes && !actual.equals(bytes)) throw new Error('artifact snapshot mismatch');
    const digest = hash(data);
    const inventoryBytes = await readReference(inventoryPath, { limit: reportLimit });
    const inventory = historicalInventoryFromBytes(inventoryBytes);
    const relativePath = path.relative(projectRoot, absolute).split(path.sep).join('/');
    const historicalHash = Object.hasOwn(inventory, relativePath) ? inventory[relativePath] : undefined;
    if (historicalHash && historicalHash !== digest) throw new Error('historical artifact hash mismatch');
    const sidecar = `${absolute}.provenance.json`;
    const digestPath = `${absolute}.provenance.sha256`;
    const sidecarBytes = await readReference(sidecar, { limit: reportLimit, missing: true });
    if (!sidecarBytes) {
      // Absence of two names cannot be observed atomically. Never grant the
      // historical exception based on this uncertain observation.
      if (historicalHash) throw new Error('pinned historical artifact requires historical provenance');
      if (await readReference(digestPath, { limit: 65, missing: true })) throw new Error('provenance digest without report');
      return { validationStatus: 'UNKNOWN', sha256: digest, reason: 'missing provenance' };
    }
    const text = utf8(sidecarBytes);
    const checksum = await readReference(digestPath, { limit: 65 });
    if (utf8(checksum) !== `${hash(sidecarBytes)}\n`) throw new Error('provenance digest mismatch');
    const report = parseProvenance(text);
    if (report?.format === 'historical-inventory-v1') {
      await validateHistoricalMetadata(text, report, relativePath, historicalHash, digest, data);
      return { validationStatus: 'HISTORICAL_UNKNOWN', sha256: digest, identity: `sidecar:${hash(sidecarBytes)}` };
    }
    if (historicalHash) throw new Error('pinned historical artifact requires historical provenance');
    if (Object.keys(report).sort().join(',') !== 'artifact,blueprint,blueprintSha256,convertTo,packReport,packReportSha256,schemaVersion,sha256,targetVersion,validation'
        || report.schemaVersion !== 1 || report.artifact !== path.basename(absolute)
        || report.sha256 !== digest || !['NONVALIDATED', 'STRICT_VALIDATED'].includes(report.validation)
        || typeof report.blueprint !== 'string' || !/^[a-f0-9]{64}$/.test(report.blueprintSha256)
        || !(report.convertTo === null || typeof report.convertTo === 'string')
        || !(report.targetVersion === null || typeof report.targetVersion === 'string')) throw new Error('invalid or mismatched provenance');
    const variant = /^(.*)\.mc(\d+(?:\.\d+)+)(\.nonvalidated)?\.schem$/.exec(report.artifact);
    if (/(?:^|\.)mc\d/i.test(report.artifact.slice(0, -6))
        && (!variant || /(?:^|\.)mc\d/i.test(variant[1]))) throw new Error('invalid schematic variant pattern');
    if (report.validation === 'NONVALIDATED') {
      if (report.targetVersion !== null && report.convertTo !== null) throw new Error('conflicting target versions');
      const declared = report.convertTo ?? report.targetVersion;
      if (declared !== null) {
        const profile = loadRelease(declared);
        if (variant && declared !== variant[2]) throw new Error('provenance target filename mismatch');
        const { parsed } = await parseBoundedNbt(data);
        validateSpongeStructure(parsed);
        if (nbt.simplify(parsed).DataVersion !== profile.dataVersion) throw new Error('provenance target DataVersion mismatch');
      }
    }
    const derivative = variant?.[3] ? variant : null;
    if (derivative) {
      if (report.validation !== 'NONVALIDATED' || report.convertTo !== derivative[2] || report.targetVersion !== null) throw new Error('nonvalidated derivative label mismatch');
      const { parsed } = await parseBoundedNbt(data);
      validateSpongeStructure(parsed);
      if (nbt.simplify(parsed).DataVersion !== loadRelease(derivative[2]).dataVersion) throw new Error('nonvalidated derivative DataVersion mismatch');
    }
    if (report.packReport !== null || report.packReportSha256 !== null) {
      if (typeof report.packReport !== 'string' || path.basename(report.packReport) !== report.packReport
          || !/^[a-f0-9]{64}$/.test(report.packReportSha256)) throw new Error('invalid pack report reference');
      const packReportPath = path.join(path.dirname(absolute), report.packReport);
      const packReportBytes = await readReference(packReportPath);
      if (hash(packReportBytes) !== report.packReportSha256) throw new Error('pack report mismatch');
      const packReport = parseProvenance(utf8(packReportBytes), referenceLimit);
      if (packReport.schemaVersion !== 2 || packReport.validation !== report.validation
          || packReport.targetVersion !== report.convertTo || !Array.isArray(packReport.entries)
          || packReport.entries.filter(entry => entry.schematic === report.artifact && entry.sha256 === digest && entry.validation === report.validation).length !== 1) throw new Error('pack report entry mismatch');
    }
    const blueprint = path.resolve(projectRoot, report.blueprint);
    if (!blueprint.startsWith(projectRoot + path.sep)) throw new Error('blueprint provenance mismatch');
    const blueprintBytes = await readReference(blueprint);
    if (hash(blueprintBytes) !== report.blueprintSha256) throw new Error('blueprint provenance mismatch');
    if (report.validation === 'STRICT_VALIDATED') {
      const blueprintData = parseProvenance(utf8(blueprintBytes), referenceLimit);
      if (report.targetVersion && report.convertTo) throw new Error('conflicting target versions');
      const sourceProfile = loadRelease(blueprintData.minecraft_version);
      validateBlueprint(blueprintData, sourceProfile, false);
      if (report.targetVersion && report.targetVersion !== blueprintData.minecraft_version) throw new Error('blueprint target version mismatch');
      let legend = blueprintData.legend;
      const version = report.convertTo ?? report.targetVersion ?? blueprintData.minecraft_version;
      if (report.convertTo) {
        const history = parseProvenance(utf8(await readReference(path.join(projectRoot, 'schematics/tooling/block_history.v1.json'))), referenceLimit);
        legend = convertBlueprint(blueprintData, version, history).legend;
      }
      const profile = loadRelease(version);
      const { parsed } = await parseBoundedNbt(data);
      const root = nbt.simplify(parsed);
      const { dims, states, indices } = validateSpongeStructure(parsed, { compilerShape: true });
      if (profile.config.coverage === 'partial' || root.DataVersion !== profile.dataVersion) throw new Error('strict profile mismatch');
      for (const state of states) validateState(state, profile, false);
      const expectedStates = new Set(Object.values(legend));
      if (states.length !== expectedStates.size || states.some(state => !expectedStates.has(state))) throw new Error('blueprint palette mismatch');
      const expectedDims = [blueprintData.width_x, blueprintData.height_y, blueprintData.length_z];
      if (JSON.stringify(dims) !== JSON.stringify(expectedDims) || !Array.isArray(blueprintData.layers) || blueprintData.layers.length !== dims[1]) throw new Error('blueprint dimensions mismatch');
      let index = 0;
      for (const layer of blueprintData.layers) {
        if (!Array.isArray(layer) || layer.length !== dims[2]) throw new Error('invalid blueprint layers');
        for (const row of layer) {
          if (typeof row !== 'string' || row.length !== dims[0]) throw new Error('invalid blueprint row');
          for (const char of row) {
            if (!Object.hasOwn(legend, char) || states[indices[index++]] !== legend[char]) throw new Error('blueprint voxel mismatch');
          }
        }
      }
    }
    return { validationStatus: report.validation, sha256: digest, identity: `sidecar:${hash(sidecarBytes)}` };
  } catch (error) {
    return { validationStatus: 'INVALID', reason: error.message };
  }
}

export function schematicProvenance(filename, bytes) {
  return verifyProvenance(filename, bytes);
}

// The selector consumes only the bytes read and verified by this operation.
export async function schematicProvenanceSnapshot(filename) {
  const snapshot = {};
  const provenance = await verifyProvenance(filename, undefined, snapshot);
  return { provenance, source: snapshot.source };
}

export function provenanceAllowed(provenance, options = {}) {
  return provenance.validationStatus === 'STRICT_VALIDATED' || (!options.requireStrictSchematicValidation && (provenance.validationStatus === 'HISTORICAL_UNKNOWN'
    || (provenance.validationStatus === 'NONVALIDATED' && options.allowNonvalidatedSchematic === true)));
}
