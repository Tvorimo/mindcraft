import { createSchematicScanContext, planClearingSchematicSite, planRaiseSchematicSite } from './planner.js';
import { planDelicateSchematicSite, schematicAirNames, snapshotSchematicPlan,
    isSafeDestructiveSiteCell, isUnsafeSchematicPreparationHazard,
    validateDelicatePlacementSupport } from './site-validation.js';
import { planTerrainGradingSite } from './terrain-grading.js';

const EVALUATORS = Object.freeze(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
const evaluatorError = (code, message) => Object.assign(new Error(message), { code });
const keyOf = ({ x, y, z }) => `${x},${y},${z}`;

/** Read-only full-footprint destructive preflight, including the upper boundary and live footing. */
export async function planDestructiveSchematicSite(bot, schematic, {
    Vec3Class, scanContext, attemptIdentity,
} = {}) {
    if (typeof Vec3Class !== 'function' || typeof scanContext?.readSnapshot !== 'function') {
        throw new TypeError('destructive evaluation requires a vector implementation and shared scan context');
    }
    const plan = snapshotSchematicPlan(schematic);
    const identity = scanContext.identity;
    if (attemptIdentity && identity !== attemptIdentity) throw new TypeError('destructive evaluation identity does not match its scan context');
    const feet = bot.entity?.position;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'Cannot protect live bot footing for destructive evaluation');
    }
    const footingPosition = Object.freeze({ x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) });
    const snapshots = [];
    for (const cell of plan.cells) {
        scanContext.check();
        snapshots.push(await scanContext.readSnapshot(Vec3Class, cell.position));
    }
    for (let z = 0; z < plan.size.z; z++) for (let x = 0; x < plan.size.x; x++) {
        scanContext.check();
        const position = { x: plan.origin.x + x, y: plan.origin.y + plan.size.y, z: plan.origin.z + z };
        const snapshot = await scanContext.readSnapshot(Vec3Class, position);
        if (!schematicAirNames.has(snapshot.name)) {
            throw evaluatorError('SCHEMATIC_SITE_UNSAFE',
                `Destructive rebuild refuses an occupied outside top boundary at ${position.x},${position.y},${position.z}`);
        }
    }
    const footing = await scanContext.readSnapshot(Vec3Class, footingPosition);
    for (let index = 0; index < plan.cells.length; index++) {
        const cell = plan.cells[index];
        const snapshot = snapshots[index];
        if (!schematicAirNames.has(snapshot.name) &&
            !isSafeDestructiveSiteCell(snapshot, { bot, position: cell.position })) {
            throw evaluatorError('SCHEMATIC_SITE_UNSAFE',
                `Destructive preflight found an unsafe, protected, or bot-support block at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
    }
    if (footing.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(footing)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'Live bot footing is not a verified safe solid support');
    }
    scanContext.check();
    const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), footing,
        footingPosition, complete: true });
    const occupied = snapshots.filter((snapshot) => !schematicAirNames.has(snapshot.name)).length;
    return Object.freeze({ dx: 0, dy: 0, dz: 0, obstructions: occupied, complete: true, site,
        search: Object.freeze({ reads: scanContext.stats.reads, candidatesVisited: 1, candidatesTotal: 1,
            strategy: 'fixed', selection: 'first_valid' }) });
}

/** The single policy boundary used for every read-only site evaluation. */
export async function evaluateSchematicSite(bot, schematic, options = {}) {
    const policy = options.policy ?? options.mode;
    if (!EVALUATORS.includes(policy)) throw new RangeError(`unsupported schematic evaluation policy: ${policy}`);
    const maxWorldReads = Math.min(options.maxWorldReads ?? 250_000, policy === 'raise' ? 100_000 : 250_000);
    const scanContext = options.scanContext ?? createSchematicScanContext(bot, {
        attemptIdentity: options.attemptIdentity ?? null,
        isInterrupted: options.isInterrupted,
        now: options.now,
        yieldControl: options.yieldControl,
        maxWorldReads,
        maxDurationMs: options.maxDurationMs,
    });
    if (typeof scanContext.enableSnapshotReuse !== 'function') {
        throw new TypeError('a valid shared schematic scan context is required');
    }
    scanContext.enableSnapshotReuse();
    if (policy === 'grading') scanContext.constrainWorldReads?.(options.gradingMaxReads ?? 4096);
    const evaluation = { ...options, attemptIdentity: scanContext.identity, scanContext, policy };
    let result;
    switch (policy) {
    case 'delicate':
        result = await planDelicateSchematicSite(bot, schematic, evaluation);
        await validateDelicatePlacementSupport(bot, result, result.site.snapshots, {
            Vec3Class: options.Vec3Class,
            isInterrupted: options.isInterrupted,
            ...(options.now ? { now: options.now } : {}),
            ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
            maxWorldReads: scanContext.maxWorldReads ?? 250_000,
            maxDurationMs: scanContext.maxDurationMs ?? 2_000,
            scanContext,
        });
        break;
    case 'clearing':
        result = await planClearingSchematicSite(bot, schematic, evaluation);
        break;
    case 'raise':
        result = await planRaiseSchematicSite(bot, schematic, evaluation);
        break;
    case 'grading':
        result = await planTerrainGradingSite(bot, schematic, evaluation);
        break;
    case 'destructive':
        result = await planDestructiveSchematicSite(bot, schematic, evaluation);
        break;
    }
    scanContext.check();
    const stats = scanContext.stats;
    if (result.site.tracker) result.site.tracker.reads = Math.max(result.site.tracker.reads, stats.reads);
    return Object.freeze({ ...result, site: Object.freeze({ ...result.site,
        snapshots: Object.freeze([...result.site.snapshots]) }),
    search: Object.freeze({ ...result.search, reads: stats.reads, scannedCells: stats.scannedCells,
        candidatesVisited: Math.max(result.search.candidatesVisited ?? 1, stats.candidatesVisited) }) });
}

/** Context-bound read helper shared by focused evaluator tests and policy implementations. */
export async function readSiteEvaluationSnapshot(bot, Vec3Class, position, scanContext) {
    if (typeof scanContext?.readSnapshot !== 'function') throw new TypeError('shared scan context required');
    const snapshot = await scanContext.readSnapshot(Vec3Class, position);
    if (!snapshot || snapshot.position && keyOf(snapshot.position) !== keyOf(position)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'A site evaluator returned a mismatched world snapshot');
    }
    return snapshot;
}

export const schematicSiteEvaluatorPolicies = EVALUATORS;
