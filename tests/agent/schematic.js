import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';
import settings from '../../settings.js';
import agentSettings from '../../src/agent/settings.js';
import { initBot } from '../../src/utils/mcdata.js';
import { createActiveRegistryAdapter, resolveCanonicalBlockStates } from '../../src/agent/library/schematic/registry.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';
import { transformSchematic } from '../../src/agent/library/schematic/transforms.js';
import { evaluateSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';
import { discoverCommandSchematics, readSchematicFile, createSchematicReachAccessAdapter, placeSchematicCell, removeTemporarySchematicBlock, createSchematicCreativeItemAllocator, verifyTemporaryOwnership } from '../../src/agent/commands/actions.js';
import { selectSchematic } from '../../src/agent/library/schematic/catalog.js';
const axes = ['x', 'y', 'z']; const modes = new Set(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
export const MAX_RCON_CLEANUP_VOLUME = 1_050_000; export const MAX_RCON_FILL_VOLUME = 32_768;
const usage = 'Usage: schematic.js --pack <pack> --name <name> [--username name] [--host <host>] [--port <port>] [--orientation north|east|south|west] [--elevation 0..16] [--mode policy] [--origin x,y,z] [--teleport x,y,z] [--anchor x,y,z] [--bounds minX,minY,minZ:maxX,maxY,maxZ] [--rcon-cleanup]';
const validHost = (host) => { if (typeof host !== 'string' || !host || host.length > 254) return false; if (isIP(host)) return true; if (/^[\d.]+$/.test(host)) return false; const dns = host.endsWith('.') ? host.slice(0, -1) : host; return dns.length <= 253 && dns.split('.').every((label) => label.length <= 63 && /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label)); };
const integer = (text, flag, min, max) => { const value = Number(text); if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`${flag} is out of range`); return value; };
const point = (text, flag) => { const values = text.split(','); if (values.length !== 3) throw new TypeError(`${flag} must be x,y,z`); return Object.fromEntries(axes.map((axis, i) => [axis, integer(values[i], flag, -30_000_000, 30_000_000)])); };
export function parseInclusiveBounds(text) {
    if (typeof text !== 'string' || text.split(':').length !== 2 || text.split(':').some((corner) => corner.split(',').length !== 3)) throw new TypeError('--bounds must be minX,minY,minZ:maxX,maxY,maxZ');
    const corners = text.split(':').map((corner) => Object.fromEntries(corner.split(',').map((value, i) => { if (!/^-?\d+$/.test(value)) throw new TypeError('--bounds coordinates must be an integer'); const number = Number(value); if (!Number.isSafeInteger(number) || Math.abs(number) > 30_000_000) throw new RangeError('--bounds coordinate outside the supported coordinate range'); return [axes[i], number]; })));
    if (axes.some((axis) => corners[0][axis] > corners[1][axis])) throw new RangeError('--bounds minimums must not exceed maximums'); return { min: corners[0], max: corners[1] };
}
export const isWithinInclusiveBounds = (position, bounds) => !!position && !!bounds && axes.every((axis) => Number.isSafeInteger(position[axis]) && position[axis] >= bounds.min[axis] && position[axis] <= bounds.max[axis]);
const volume = (bounds) => axes.reduce((n, axis) => n * (bounds.max[axis] - bounds.min[axis] + 1), 1);
export function parseRconConfig(env = process.env) {
    const host = env.MC_RCON_HOST ?? 'host.docker.internal'; const rawPort = env.MC_RCON_PORT ?? '25575';
    if (!validHost(host) || !/^\d+$/.test(String(rawPort)) || Number(rawPort) < 1 || Number(rawPort) > 65_535) throw new TypeError('RCON requires valid RCON host/port settings');
    if (typeof env.MC_RCON_PASSWORD !== 'string' || !env.MC_RCON_PASSWORD) throw new Error('RCON requires MC_RCON_PASSWORD'); return { host, port: Number(rawPort), password: env.MC_RCON_PASSWORD };
}
export function preflightSchematicHarnessOptions(options) {
    if (options.bounds && (!options.bounds.min || !options.bounds.max || axes.some((axis) => !Number.isSafeInteger(options.bounds.min[axis]) || !Number.isSafeInteger(options.bounds.max[axis]) || Math.abs(options.bounds.min[axis]) > 30_000_000 || Math.abs(options.bounds.max[axis]) > 30_000_000 || options.bounds.min[axis] > options.bounds.max[axis]))) throw new RangeError('invalid inclusive bounds');
    if (options.rconCleanup && (!options.bounds || !Number.isSafeInteger(volume(options.bounds)) || volume(options.bounds) < 1 || volume(options.bounds) > MAX_RCON_CLEANUP_VOLUME)) throw new RangeError(options.bounds ? 'cleanup volume exceeds safe limit' : '--rcon-cleanup requires explicit --bounds (explicit bounds)');
    if (options.rconCleanup && options.anchor && isWithinInclusiveBounds(options.anchor, options.bounds)) throw new Error('the read-only anchor must be outside cleanup bounds');
    if (options.teleport && options.bounds && !isWithinInclusiveBounds(options.teleport, options.bounds)) throw new Error('teleport target is outside inclusive bounds'); return options;
}
export function parseSchematicHarnessArgs(argv, env = process.env) {
    const options = { username: 'ProbeBuilder', host: settings.host, port: settings.port, orientation: 'north', elevation: 0, mode: 'delicate', origin: null, teleport: null, anchor: null, bounds: null, rconCleanup: false, help: false };
    const fields = new Map('pack name username host port orientation elevation mode origin teleport anchor bounds'.split(' ').map((key) => [`--${key}`, key])); const seen = new Set();
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i]; if (flag === '--help' || flag === '--rcon-cleanup') { options[flag === '--help' ? 'help' : 'rconCleanup'] = true; continue; }
        const key = fields.get(flag);
        if (!key || seen.has(flag)) throw new TypeError(`unknown or repeated option: ${flag}`); seen.add(flag); const raw = argv[++i];
        if (!raw || raw.startsWith('--')) throw new TypeError(`${flag} requires a value`); options[key] = key === 'port' ? integer(raw, flag, 1, 65_535) : key === 'elevation' ? integer(raw, flag, 0, 16) : ['origin', 'teleport', 'anchor'].includes(key) ? point(raw, flag) : key === 'bounds' ? parseInclusiveBounds(raw) : raw;
    }
    if (options.help) return options;
    if (!options.pack || !options.name) throw new TypeError('--pack and --name are required'); if (!/^[A-Za-z0-9_]{1,16}$/.test(options.username)) throw new TypeError('--username must be a valid Minecraft username');
    if (!modes.has(options.mode) || !['north', 'east', 'south', 'west'].includes(options.orientation)) throw new TypeError('invalid --mode or orientation'); if (!validHost(options.host)) throw new TypeError('--host must be a valid hostname'); preflightSchematicHarnessOptions(options);
    if (options.rconCleanup) options.anchor ??= options.teleport && { x: options.teleport.x, y: options.bounds.min.y - 1, z: options.teleport.z }; if (options.teleport || options.rconCleanup) parseRconConfig(env);
    return options;
}
function createRcon({ host, port, password }, socketFactory = createConnection) {
    const socket = socketFactory({ host, port }); const pending = new Map(); let id = 0; let buffer = Buffer.alloc(0);
    const reject = (error) => { for (const request of pending.values()) request.reject(error); pending.clear(); };
    socket.on('error', reject); socket.on('close', () => reject(new Error('RCON connection closed')));
    socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]); while (buffer.length >= 4) {
            const length = buffer.readInt32LE(); if (length < 10 || buffer.length < length + 4) return;
            const packet = buffer.subarray(4, length + 4); buffer = buffer.subarray(length + 4); const requestId = packet.readInt32LE();
            if (requestId === -1) { reject(new Error('RCON authentication rejected')); continue; } const request = pending.get(requestId);
            if (request) { pending.delete(requestId); request.resolve(packet.subarray(8, length - 2).toString()); }
        }
    });
    const send = (type, text) => {
        const requestId = ++id; const body = Buffer.from(text); const packet = Buffer.alloc(body.length + 14);
        packet.writeInt32LE(body.length + 10); packet.writeInt32LE(requestId, 4); packet.writeInt32LE(type, 8); body.copy(packet, 12); const response = new Promise((resolve, rejectRequest) => pending.set(requestId, { resolve, reject: rejectRequest })); socket.write(packet);
        return Promise.race([response, new Promise((_, fail) => setTimeout(() => fail(new Error('RCON timed out')), 12_000))]);
    };
    return { connect: async () => { await new Promise((resolve, rejectRequest) => { socket.once('connect', resolve); socket.once('error', rejectRequest); }); await send(3, password); }, command: (text) => send(2, text), close: () => socket.end() };
}
function sanitize(error, env) {
    const secrets = Object.entries(env).filter(([key, value]) => /PASSWORD|TOKEN|SECRET|CREDENTIAL/i.test(key) && value).map(([, value]) => String(value)).sort((a, b) => b.length - a.length);
    let text = String(error?.stack ?? error?.message ?? error ?? 'unknown error'); for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
    return text.replace(/\b(password|token|secret|credential)\s*([=:])\s*[^\s,;]+/gi, '$1$2[redacted]').replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@');
}
export function initializeSchematicHarnessBot(options, initialize = initBot) {
    const saved = ['host', 'port'].map((key) => [key, Object.hasOwn(agentSettings, key), agentSettings[key]]);
    try { agentSettings.host = options.host; agentSettings.port = options.port; return initialize(options.username); } finally { for (const [key, present, value] of saved) { if (present) agentSettings[key] = value; else delete agentSettings[key]; } }
}
export function attestOwnEntityNonOperator({ entityId, packets = [], declaredCommands = [] } = {}) {
    const privileged = new Set(['op', 'deop', 'ban', 'ban-ip', 'pardon', 'pardon-ip', 'whitelist', 'stop', 'save-all', 'reload']);
    if (declaredCommands.some((name) => privileged.has(String(name).replace(/^minecraft:/, '')))) throw new Error('operator-only command declared');
    const own = packets.filter((packet) => Number.isInteger(entityId) && packet.entityId === entityId);
    if (own.some((packet) => packet.entityStatus >= 25 && packet.entityStatus <= 28)) throw new Error('operator permission detected');
    if (!own.some((packet) => packet.entityStatus === 24)) throw new Error('non-operator status could not be established'); return 'own-entity status 24';
}
export function prepareOwnEntityAttestation(bot, timeoutMs = 500) {
    const client = bot._client; const packets = []; let declaredCommands = [];
    const onStatus = (packet) => packets.push(packet);
    const onCommands = ({ nodes = [], rootIndex = 0 }) => { declaredCommands.push(...(nodes[rootIndex]?.children ?? []).map((index) => nodes[index]?.name).filter(Boolean)); };
    const close = () => { client.removeListener('entity_status', onStatus); client.removeListener('declare_commands', onCommands); }; client.on('entity_status', onStatus); client.on('declare_commands', onCommands);
    return { close, attest: async () => { try { await new Promise((resolve) => setTimeout(resolve, timeoutMs)); return attestOwnEntityNonOperator({ entityId: bot.entity?.id, packets, declaredCommands }); } finally { close(); } } };
}
export async function waitForSchematicEvaluationChunks(bot, schematic, { mode, timeoutMs = 30_000 } = {}) {
    const { origin, size } = schematic; const margin = mode === 'delicate' ? 1 : 0; const positions = [];
    for (let x = Math.floor((origin.x - margin) / 16); x <= Math.floor((origin.x + size.x - 1 + margin) / 16); x++) for (let z = Math.floor((origin.z - margin) / 16); z <= Math.floor((origin.z + size.z - 1 + margin) / 16); z++) positions.push(new Vec3(x * 16, origin.y, z * 16));
    await new Promise((resolve, reject) => {
        let remaining = positions.length; let scheduled = false; let done = false;
        const finish = (error) => { if (done) return; done = true; clearTimeout(timer); bot.world.removeListener('chunkColumnLoad', onLoad); error ? reject(error) : resolve(); };
        const check = () => { if (done) return; scheduled = false; try { remaining = positions.filter((position) => !bot.world.getColumnAt(position)).length; if (!remaining) finish(); } catch (error) { finish(error); } };
        const onLoad = () => { if (!scheduled) { scheduled = true; queueMicrotask(check); } }; const timer = setTimeout(() => finish(new Error(`timed out waiting for ${remaining} schematic chunk columns`)), timeoutMs);
        bot.world.on('chunkColumnLoad', onLoad); check();
    });
}
async function spawn(bot) {
    await new Promise((resolve, reject) => {
        const finish = (error) => { clearTimeout(timer); bot.removeListener('spawn', ready); bot.removeListener('kicked', kicked); bot.removeListener('error', failed); error ? reject(error) : resolve(); };
        const ready = () => finish(); const kicked = () => finish(new Error('bot was kicked')); const failed = finish;
        const timer = setTimeout(() => finish(new Error('timed out waiting for bot spawn')), 30_000); bot.once('spawn', ready); bot.once('kicked', kicked); bot.once('error', failed);
    });
}
async function loadSchematic(bot, options, origin) {
    const catalog = await discoverCommandSchematics(); const entry = selectSchematic(catalog, { pack: options.pack, name: options.name, version: bot.version });
    const source = await readSchematicFile(catalog.directory, entry.path); const registry = createActiveRegistryAdapter(bot);
    const validated = readValidatedSchematicTree((await parseBoundedNbt(source, 'big')).parsed, entry.version, entry.format, { registry });
    const states = validated.states.map((state) => { const canonical = resolveCanonicalBlockStates(registry.getBlockByName(state.name))?.find((candidate) => candidate && JSON.stringify(Object.entries(candidate.properties ?? {}).sort()) === JSON.stringify(Object.entries(state.properties ?? {}).sort())); if (!canonical) throw new Error(`canonical block state is unavailable for ${state.name}`); return { name: state.name, stateId: canonical.stateId, properties: canonical.properties }; });
    const [x, y, z] = validated.dims; const operations = { north: [], east: ['rotate90'], south: ['rotate180'], west: ['rotate270'] }[options.orientation];
    return { entry, source, schematic: transformSchematic({ version: validated.version, size: { x, y, z }, offset: { x: validated.offset?.[0] ?? 0, y: validated.offset?.[1] ?? 0, z: validated.offset?.[2] ?? 0 }, cells: validated.indices.map((index) => states[index]) }, { operations, origin, registry }) };
}
function assertInside(position, bounds, label) { if (!isWithinInclusiveBounds(position, bounds)) throw new Error(`${label} is outside inclusive bounds`); }
export function* inclusiveFillChunks(bounds) {
    for (let x = bounds.min.x; x <= bounds.max.x; x += 32) for (let y = bounds.min.y; y <= bounds.max.y; y += 32) for (let z = bounds.min.z; z <= bounds.max.z; z += 32) yield { from: { x, y, z }, to: { x: Math.min(x + 31, bounds.max.x), y: Math.min(y + 31, bounds.max.y), z: Math.min(z + 31, bounds.max.z) } };
}
export async function runAllowlistedRconCommand(rcon, command, { username, bounds }) {
    if (!/^[A-Za-z0-9_]{1,16}$/.test(username)) throw new Error('invalid RCON username');
    const parts = command.split(' '); let allowed = command === `gamemode creative ${username}`;
    const coordinates = (values) => values.every((value) => /^-?\d+$/.test(value)) && values.map(Number).every(Number.isSafeInteger);
    if (parts.length === 5 && parts[0] === 'tp' && parts[1] === username && coordinates(parts.slice(2))) allowed = isWithinInclusiveBounds(Object.fromEntries(axes.map((axis, i) => [axis, Number(parts[i + 2])])), bounds);
    if (parts.length === 8 && parts[0] === 'fill' && parts[7] === 'air' && coordinates(parts.slice(1, 7))) {
        const from = Object.fromEntries(axes.map((axis, i) => [axis, Number(parts[i + 1])])); const to = Object.fromEntries(axes.map((axis, i) => [axis, Number(parts[i + 4])]));
        allowed = isWithinInclusiveBounds(from, bounds) && isWithinInclusiveBounds(to, bounds) && axes.every((axis) => from[axis] <= to[axis]) && volume({ min: from, max: to }) <= MAX_RCON_FILL_VOLUME;
    }
    if (!allowed) throw new Error('RCON command is not allowlisted'); return await rcon.run(command);
}
async function cleanupBounds(rcon, bounds, counts, username) {
    for (const { from, to } of inclusiveFillChunks(bounds)) {
        counts.attempted++;
        try {
            const command = `fill ${from.x} ${from.y} ${from.z} ${to.x} ${to.y} ${to.z} air`;
            const reply = await runAllowlistedRconCommand({ run: (text) => rcon.command(`minecraft:${text}`) }, command, { username, bounds });
            if (/unknown command|incorrect argument|permission/i.test(reply)) throw new Error('RCON fill was not confirmed'); counts.confirmed++;
        } catch (error) { counts.errors++; throw error; }
    }
}
export const createHarnessStatus = () => ({ status: 'running', result: 'running', phase: 'arguments', unresolvedTemporaryCount: null });
export async function runHarness(options, status, dependencies = {}) {
    let bot; let rcon; let connected = false; let memoryDir; let allocator; let cleanupError; let attestation; let temporaryKnown = true;
    const temporary = new Map(); const pendingTemporaryConfirmations = new Map(); const env = dependencies.environment ?? process.env;
    status.rconCleanup = { attempted: 0, confirmed: 0, errors: 0 }; status.unresolvedTemporaryCount = null;
    try {
        status.phase = 'preflight'; preflightSchematicHarnessOptions(options); status.phase = 'spawn';
        bot = (dependencies.initializeBot ?? initializeSchematicHarnessBot)(options);
        attestation = (dependencies.prepareAttestation ?? prepareOwnEntityAttestation)(bot); allocator = (dependencies.createSchematicCreativeItemAllocator ?? createSchematicCreativeItemAllocator)(bot);
        await (dependencies.waitForSpawn ?? spawn)(bot);
        status.phase = 'attestation'; await attestation.attest();
        if (options.teleport || options.rconCleanup) {
            status.phase = 'rcon';
            rcon = (dependencies.createRcon ?? createRcon)(dependencies.rconConfig ?? parseRconConfig(env)); await rcon.connect(); connected = true;
            const dispatch = (command) => runAllowlistedRconCommand({ run: (text) => rcon.command(text) }, command, options);
            const reply = await dispatch(`gamemode creative ${options.username}`);
            if (/unknown command|permission/i.test(reply) || bot.game?.gameMode !== 'creative') throw new Error('creative mode was not confirmed');
            if (options.teleport) { const reply = await dispatch(`tp ${options.username} ${options.teleport.x} ${options.teleport.y} ${options.teleport.z}`); if (/unknown command|incorrect argument|no player|permission/i.test(reply)) throw new Error('teleport was not confirmed'); }
        }
        const origin = options.origin ?? Object.fromEntries(axes.map((axis) => [axis, Math.floor(bot.entity.position[axis])])); status.phase = 'loading';
        const loaded = await (dependencies.loadSchematic ?? loadSchematic)(bot, options, origin); status.phase = 'chunks';
        await (dependencies.waitForEvaluationChunks ?? waitForSchematicEvaluationChunks)(bot, loaded.schematic, { mode: options.mode, timeoutMs: dependencies.chunkWaitTimeoutMs }); status.phase = 'evaluation';
        const candidate = await (dependencies.evaluateSite ?? evaluateSchematicSite)(bot, loaded.schematic, { policy: options.mode, elevation: options.elevation, Vec3Class: Vec3 }); const plan = candidate.site.plan;
        const bounds = options.bounds ?? { min: plan.origin, max: Object.fromEntries(axes.map((axis) => [axis, plan.origin[axis] + plan.size[axis] - 1])) };
        for (const cell of plan.cells) assertInside(cell.position, bounds, 'placement target'); const reach = (dependencies.createReachAccessAdapter ?? createSchematicReachAccessAdapter)({ bot, Vec3Class: Vec3 });
        const ensureAccess = (access) => { assertInside(access.position, bounds, 'access target'); return reach(access); };
        const fingerprint = createHash('sha256').update(loaded.source).digest('hex');
        const sourceIdentity = { pack: loaded.entry.pack, name: loaded.entry.name, version: loaded.entry.version, format: loaded.entry.format, path: loaded.entry.path, sha256: fingerprint };
        await fs.mkdir('tmp', { recursive: true }); memoryDir = await fs.mkdtemp(path.resolve('tmp/schematic-live-'));
        const operationMemory = (dependencies.createOperationMemory ?? createSchematicOperationMemory)({ rootDir: memoryDir, warn: () => {} }); status.phase = 'execution';
        const result = await (dependencies.executeSchematic ?? executeSchematic)(bot, loaded.schematic, {
            placementOptions: { mode: options.mode, elevation: options.elevation }, planOptions: { search: false, inventoryItems: bot.inventory?.items?.() ?? [] }, Vec3Class: Vec3, operationMemory,
            operationRecord: { schemaVersion: 1, ...sourceIdentity, release: loaded.entry.version, origin, orientation: options.orientation, mode: options.mode,
                owner: options.username, worldIdentity: 'unavailable', dimension: bot.game.dimension, contentFingerprint: fingerprint }, sourceIdentity, ensureAccess,
            placeCell: (placement) => { if (placement.temporary) temporaryKnown = false; return (dependencies.placeSchematicCell ?? placeSchematicCell)({ ...placement, ensureAccess, pendingTemporaryConfirmations, ensureCreativeScaffoldItem: (name, isTemporary) => allocator.ensureCreativeItem(name, isTemporary), onTemporaryPlaced: placement.temporary ? ({ position, expectedState }) => { temporary.set(`${position.x},${position.y},${position.z}`, expectedState); temporaryKnown = true; } : undefined }); },
            removeTemporaryBlock: async (removal) => { temporaryKnown = false; await (dependencies.removeTemporaryBlock ?? removeTemporarySchematicBlock)({ ...removal, Vec3Class: Vec3, ensureAccess }); temporary.delete(`${removal.position.x},${removal.position.y},${removal.position.z}`); temporaryKnown = true; },
            verifyTemporaryOwnership: (context) => verifyTemporaryOwnership(temporary, context),
            stop: () => {}, cleanup: async () => {}, settle: () => new Promise((resolve) => setTimeout(resolve, 50)),
        });
        if (!['completed', 'already-complete'].includes(result?.status) || !temporaryKnown || temporary.size) throw new Error('schematic execution did not clean temporary access blocks');
        status.unresolvedTemporaryCount = 0; status.status = 'completed'; status.result = 'success';
    } catch (error) {
        status.status = 'failed'; status.result = 'failure'; status.error = sanitize(error, env); status.errorCode = /^[A-Z0-9_]{1,64}$/.test(error?.code ?? '') ? error.code : 'HARNESS_ERROR'; status.unresolvedTemporaryCount = temporaryKnown ? temporary.size : null;
    } finally {
        try { await allocator?.cleanup(); } catch (error) { cleanupError = error; }
        if (options.rconCleanup && connected) try { await cleanupBounds(rcon, options.bounds, status.rconCleanup, options.username); } catch (error) { cleanupError ??= error; }
        if (memoryDir) await fs.rm(memoryDir, { recursive: true, force: true }).catch((error) => { cleanupError ??= error; });
        try { attestation?.close(); } catch (error) { cleanupError ??= error; } try { rcon?.close(); } catch (error) { cleanupError ??= error; } try { bot?.quit?.(); } catch (error) { cleanupError ??= error; }
    }
    if (cleanupError) { if (status.result === 'success') status.phase = 'cleanup'; status.status = 'failed'; status.result = 'failure'; status.error ??= sanitize(cleanupError, env); status.errorCode ??= 'CLEANUP_ERROR'; }
    else if (status.result === 'success') status.phase = 'completed';
    if (status.result !== 'success') throw Object.assign(new Error(status.error ?? 'schematic harness failed'), { code: status.errorCode });
}
export async function main(argv = process.argv.slice(2), { env = process.env, dependencies = {}, emit = console.log } = {}) {
    const status = createHarnessStatus();
    try {
        const options = parseSchematicHarnessArgs(argv, env); if (options.help) { status.status = 'completed'; status.result = 'success'; emit(usage); return; }
        await runHarness(options, status, { ...dependencies, environment: env });
    } catch (error) {
        status.status = 'failed'; status.result = 'failure'; status.errorCode ??= 'HARNESS_ERROR'; status.error ??= sanitize(error, env); throw error;
    } finally {
        const line = JSON.stringify({ type: 'schematic_harness_status', ...status }); const filePath = dependencies.statusLogPath ?? path.resolve('tmp/schematic-live-smoke.log');
        await fs.mkdir(path.dirname(filePath), { recursive: true }); await fs.appendFile(filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 }); emit(line);
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(() => { console.error('Schematic harness failed; see structured status.'); process.exitCode = 1; });
}
