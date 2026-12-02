import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { createHash, randomBytes } from 'node:crypto';
import Vec3 from 'vec3';
import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, parseCommandMessage, truncCommandMessage, isAction, blacklistCommands } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { SelfPrompter } from './self_prompter.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { isTrustedCommandSender } from '../utils/command_trust.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
import { dispatchAddressedSchematicRequest, parseAddressedSchematicRequest, parseChatAddress, parseAddressedChatCommand, redactCommandFragments } from './schematic_request.js';
import { resolveContinuationPolicy, resolvePlacementOptions } from '../utils/schematic/placement_options.js';
import { conservativeBotVersion, resolveSchematicPath } from '../utils/schematic/paths.js';
import { consumeSchematicTransitionInterrupt, setPendingSchematicCancellation } from './schematic_consent_cancellation.js';
import { buildTrustedDestructiveSchematic, continueSchematic } from '../utils/schematic/build_schematic.js';
import * as schematicBuilder from '../utils/schematic/build_schematic.js';
import { wasBotExposedToGeneratedCode } from '../utils/schematic/unsafe_code_history.js';
import { authenticatedChatMessage, authenticatedPlayerName } from '../utils/authenticated_chat.js';
import { registerSchematicNoticeAgent } from '../utils/schematic/start_notice.js';
import { hasOfflineChatConnection } from '../utils/offline_chat_connection.js';
import { getBotWorldGeneration, isBotWorldLifecycleTracked } from '../utils/schematic/world_lifecycle.js';
import { registerDelicateMismatchObserver } from '../utils/schematic/delicate_mismatch_hook.js';

// Capabilities require independent authenticated player-message metadata below.
// Neither a sender label nor an object supplied to handleMessage grants one.
const humanIngress = new WeakMap();
// Each setup owns one bot/client pair; a later setup permanently supersedes it.
const chatBindings = new WeakMap();
// Retain signatures across this agent's connection replacements. Do not evict
// live entries under pressure: a full cache fails closed instead of allowing replay.
const seenHumanMessages = new WeakMap();
// Only this module can create continuation grants. The builder can check and
// consume them, but neither an exported function nor request data can mint one.
const continuationGrants = new WeakMap();
const destructiveGrants = new WeakMap();
// This is deliberately separate from humanIngress: it cannot authorize a
// general command. Offline names are server assertions, not verified identities.
const offlineSchematicIngress = new WeakMap();
const seenOfflinePackets = new WeakSet();
// Profileless chat has no delivery ID. This is a short duplicate filter, not
// proof of replay or sender identity. Keep it per client across handler resets.
const seenOfflineMessages = new WeakMap();
const offlineReplayWindowMs = 5000;
const offlineReplayMaxEntries = 256;
const offlineReplayMaxMessageLength = 1024;
const offlineReplayNow = () => performance.now();

function reserveOfflineMessage(client, source, message) {
    if (message.length > offlineReplayMaxMessageLength) return false;
    const now = offlineReplayNow();
    if (!Number.isFinite(now) || now < 0) return false;
    let seen = seenOfflineMessages.get(client);
    if (!seen) { seen = new Map(); seenOfflineMessages.set(client, seen); }
    for (const [key, expiry] of seen) if (expiry <= now) seen.delete(key);
    const key = JSON.stringify([source, message]);
    if (seen.has(key) || seen.size >= offlineReplayMaxEntries) return false;
    seen.set(key, now + offlineReplayWindowMs);
    return true;
}

function offlinePlayerIsCurrent(bot, source) {
    if (!/^[A-Za-z0-9_]{1,16}$/.test(source)) return false;
    const players = Object.entries(bot.players || {}).filter(([key, player]) =>
        key.toLowerCase() === source.toLowerCase() || player?.username?.toLowerCase?.() === source.toLowerCase());
    if (players.length !== 1 || players[0][0] !== source || players[0][1]?.username !== source) return false;
    const id = players[0][1].uuid;
    if (typeof id !== 'string' || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(id)) return false;
    const normalized = id.replaceAll('-', '').toLowerCase();
    if (/^0+$/.test(normalized)) return false;
    const names = Object.entries(bot.uuidToUsername || {}).filter(([uuid, name]) =>
        uuid.replaceAll('-', '').toLowerCase() === normalized || (typeof name === 'string' && name.toLowerCase() === source.toLowerCase()));
    return names.length === 1 && names[0][0].replaceAll('-', '').toLowerCase() === normalized && names[0][1] === source
        && Object.values(bot.players || {}).filter(player => typeof player?.uuid === 'string'
            && player.uuid.replaceAll('-', '').toLowerCase() === normalized).length === 1;
}

// Java 1.21.4 profileless_chat has no UUID or plainMessage. Accept only
// literal NBT text components and the registry's canonical public-chat type;
// decorated, translated, targeted, inline-type and other forms fail closed.
function literalNbt(component) {
    if (!component || typeof component !== 'object') return null;
    if (component.type === 'string' && typeof component.value === 'string'
        && Object.keys(component).every(k => ['type', 'value', 'name'].includes(k))) return component.value;
    if (component.type !== 'compound' || !component.value || Object.keys(component.value).length !== 1
        || Object.keys(component).some(k => !['type', 'value', 'name'].includes(k))) return null;
    const text = component.value.text;
    return text?.type === 'string' && typeof text.value === 'string'
        && Object.keys(text).every(k => ['type', 'value'].includes(k)) ? text.value : null;
}

function offlineProfilelessIdentity(bot, client, packet, data) {
    if (!hasOfflineChatConnection(bot, client) || client.version !== '1.21.4'
        || packet?.target != null || data?.targetName != null || data?.sender != null
        || data?.plainMessage != null || data?.unsignedContent != null || data?.verified !== false) return null;
    const type = packet.type;
    if (!type || typeof type !== 'object' || Object.keys(type).length !== 1 || !Number.isInteger(type.chatType)
        || data.type?.chatType !== type.chatType || Object.keys(data.type).length !== 1) return null;
    const format = bot.registry?.chatFormattingById?.[type.chatType];
    if (format?.name !== 'minecraft:chat' || format.formatString !== '<%s> %s'
        || format.parameters?.length !== 2 || format.parameters[0] !== 'sender' || format.parameters[1] !== 'content') return null;
    const source = literalNbt(packet.name), message = literalNbt(packet.message);
    if (!source || typeof message !== 'string' || !message || !offlinePlayerIsCurrent(bot, source)) return null;
    try {
        const literal = (value, expected) => {
            const parsed = JSON.parse(value);
            return parsed === expected || (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                && Object.keys(parsed).length === 1 && parsed.text === expected);
        };
        if (!literal(data.senderName, source) || !literal(data.formattedMessage, message)) return null;
    } catch { return null; }
    return { source, message, client };
}

function offlineIngressRecordCurrent(agent, source, message, ingress) {
    return Boolean(ingress && ingress.agent === agent && ingress.bot === agent.bot && ingress.isCurrent()
        && ingress.client.username === agent.name && ingress.target === agent.name && ingress.source === source
        && ingress.message === message && hasOfflineChatConnection(agent.bot, ingress.client)
        && isBotWorldLifecycleTracked(agent.bot) && getBotWorldGeneration(agent.bot) === ingress.generation
        && settings.allow_insecure_coding !== true && !wasBotExposedToGeneratedCode(agent.bot)
        && offlinePlayerIsCurrent(agent.bot, source) && routeForMessage(agent, message).authoritative
        && source.toLowerCase() !== 'system' && source.toLowerCase() !== agent.name.toLowerCase()
        && !convoManager.isOtherAgent(source)
        && !routingPeers(agent).some(name => name.toLowerCase() === source.toLowerCase())
        && isTrustedCommandSender(settings.trusted_command_senders, source)
        && Array.isArray(settings.only_chat_with)
        && (!settings.only_chat_with.length || settings.only_chat_with.includes(source)));
}

function currentOfflineSchematicIngress(agent, source, message, capability) {
    return offlineIngressRecordCurrent(agent, source, message, capability && offlineSchematicIngress.get(capability));
}

// A capability is only a one-message admission ticket, not a builder grant.
function consumeOfflineSchematicIngress(agent, source, message, capability) {
    if (!currentOfflineSchematicIngress(agent, source, message, capability)) return false;
    offlineSchematicIngress.delete(capability);
    return true;
}

// Pending state and confirmation handoff remain inaccessible to model or peer callers.
const pendingOfflineSchematic = new WeakMap();
const offlineSchematicEpoch = new WeakMap();
const offlineConsentLifetimeMs = 120000;
const offlineConsentNow = () => performance.now();

function clearOfflineSchematic(agent, expected, notify = true) {
    if (expected && pendingOfflineSchematic.get(agent) !== expected) return;
    pendingOfflineSchematic.delete(agent);
    offlineSchematicEpoch.set(agent, (offlineSchematicEpoch.get(agent) ?? 0) + 1);
    if (notify) setPendingSchematicCancellation(agent, null);
}

function offlineScopeCurrent(agent, record) {
    try {
        const bot = record.bot;
        return pendingOfflineSchematic.get(agent) === record && agent.bot === bot
            && offlineIngressRecordCurrent(agent, record.source, record.message, record.ingress)
            && bot.players?.[record.source]?.uuid === record.senderUuid
            && bot.world === record.world && bot.registry === record.registry
            && bot.game?.dimension === record.dimension && bot.version === record.version
            && getBotWorldGeneration(bot) === record.generation
            && resolveContinuationPolicy(settings) === record.policy
            && settings.schematic_placement_mode === record.configuredMode
            && JSON.stringify(resolvePlacementOptions(settings, record.overrides)) === record.optionsJson
            && (settings.allow_nonvalidated_schematic_builds === true) === record.allowNonvalidated
            && (settings.require_strict_schematic_validation === true) === record.strictValidation
            && !agent.blocked_actions?.includes('!buildSchematic') && commandExists('!buildSchematic');
    } catch { return false; }
}

async function offlineSelection(record, retain = false) {
    const selected = await resolveSchematicPath(record.selector, undefined, {
        version: conservativeBotVersion(record.bot), returnSnapshot: true,
        allowNonvalidatedSchematic: record.allowNonvalidated,
        requireStrictSchematicValidation: record.strictValidation,
    });
    const identity = continuationSelectionIdentity(selected);
    return retain ? { path: selected.path, source: Buffer.from(selected.source),
        provenance: structuredClone(selected.provenance), identity } : identity;
}

function continuationSelectionIdentity(selected) {
    if (typeof selected?.path !== 'string' || !Buffer.isBuffer(selected.source) || !selected.provenance)
        throw new Error('Invalid schematic selection snapshot');
    return JSON.stringify({ path: selected.path,
        sha256: createHash('sha256').update(selected.source).digest('hex'),
        provenance: selected.provenance });
}

// Consume the private pending scope before any asynchronous revalidation, whether
// authorization came from a confirmation or an explicitly configured policy.
async function executeOfflineSchematic(agent, record, source, message, ingress) {
        clearOfflineSchematic(agent, record);
        const epoch = offlineSchematicEpoch.get(agent);
        const transition = setPendingSchematicCancellation(agent, () => {
            if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent, undefined, false);
        });
        // Temporarily retain a private, consumed scope while checking the snapshot.
        // It is never restored to pending and cannot be used by another confirmation.
        const check = () => offlineSchematicEpoch.get(agent) === epoch
            && offlineIngressRecordCurrent(agent, source, message, ingress)
            && offlineIngressRecordCurrent(agent, record.source, record.message, record.ingress)
            && agent.bot === record.bot && record.bot.players?.[record.source]?.uuid === record.senderUuid
            && record.bot.world === record.world
            && record.bot.registry === record.registry && record.bot.game?.dimension === record.dimension
            && record.bot.version === record.version && getBotWorldGeneration(record.bot) === record.generation
            && resolveContinuationPolicy(settings) === record.policy
            && settings.schematic_placement_mode === record.configuredMode
            && JSON.stringify(resolvePlacementOptions(settings, record.overrides)) === record.optionsJson
            && (settings.allow_nonvalidated_schematic_builds === true) === record.allowNonvalidated
            && (settings.require_strict_schematic_validation === true) === record.strictValidation
            && !agent.blocked_actions?.includes('!buildSchematic') && commandExists('!buildSchematic');
        try {
            const selection = record.ordinary ? record.selection : await offlineSelection(record);
            let ordinaryEntered = false;
            let ordinaryMismatch = null;
            const valid = () => transition && check() && selection === record.selection
                && (ordinaryEntered || (Number.isFinite(offlineConsentNow()) && offlineConsentNow() < record.expires))
                && (record.ordinary || record.destructive || ['ask', 'allow'].includes(record.policy));
            if (!valid()) {
                if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent);
                await agent.routeResponse(source, 'Schematic scope changed or approval expired; no build was started.');
                return true;
            }
            const result = await agent.actions.runSchematicConsentAction(transition, 'action:buildSchematic', async () => {
                if (!valid()) return;
                const [x, y, z] = record.origin;
                if (record.ordinary) {
                    ordinaryEntered = true;
                    const snapshot = record.snapshot;
                    // The builder consults this during preflight and edits. The
                    // private session is never registered for automatic resume.
                    let cancelled = false;
                    const session = { get cancelled() { return cancelled || !valid(); },
                        set cancelled(value) { cancelled = value; } };
                    const options = {
                        placementOptions: JSON.parse(record.optionsJson),
                        allowNonvalidatedSchematic: record.allowNonvalidated,
                        requireStrictSchematicValidation: record.strictValidation,
                        resumeSession: session,
                        requireSelectionSnapshot: true,
                        resolvePath: () => {
                            if (!valid()) throw new Error('Schematic request cancelled');
                            return { path: snapshot.path, source: Buffer.from(snapshot.source),
                                provenance: structuredClone(snapshot.provenance) };
                        },
                        writeLog: text => { record.bot.output += `${text}\n`; },
                    };
                    let mismatch = null, success;
                    // Arm only immediately before the synchronous builder entry;
                    // the callback captures data, never routes or starts another action.
                    const revoke = options.placementOptions.mode === 'delicate'
                        ? registerDelicateMismatchObserver(record.bot, value => {
                            if (valid() && !record.bot.interrupt_code && value?.eligible === true
                                && value.kind === 'delicate_occupied_mismatch')
                                mismatch = Object.freeze({ eligible: true, kind: value.kind });
                        }) : () => {};
                    try {
                        success = await schematicBuilder.buildSchematic(record.bot, record.selector, x, y, z, options);
                    } finally { revoke(); }
                    // The builder itself cancels this non-resumable session during
                    // cleanup; action scope, not that flag, governs disclosure.
                    if (!success && mismatch && valid() && !record.bot.interrupt_code) ordinaryMismatch = mismatch;
                    record.bot.output += success ? 'Schematic build completed and verified. Verification reflects observed state, not a transactional guarantee.\n'
                        : 'Schematic build did not complete; see details above.\n';
                    return;
                }
                const grant = Object.freeze({});
                const grants = record.destructive ? destructiveGrants : continuationGrants;
                grants.set(grant, {
                    bot: record.bot, filename: record.selector, x, y, z,
                    options: record.optionsJson, allowNonvalidated: record.allowNonvalidated,
                    strictValidation: record.strictValidation, claimed: false,
                    policy: record.policy, selection: record.selection, current: valid,
                });
                try {
                    const build = record.destructive ? buildTrustedDestructiveSchematic : continueSchematic;
                    const success = await build(record.bot, record.selector, x, y, z, {
                        placementOptions: JSON.parse(record.optionsJson),
                        allowNonvalidatedSchematic: record.allowNonvalidated,
                        requireStrictSchematicValidation: record.strictValidation,
                        ...(record.destructive ? { destructiveGrant: grant } : { continuationGrant: grant }),
                        writeLog: text => { record.bot.output += `${text}\n`; },
                    });
                    const operation = record.destructive ? 'Destructive schematic build' : 'Schematic continuation';
                    record.bot.output += success ? `${operation} completed and verified. Verification reflects observed state, not a transactional guarantee.\n`
                        : `${operation} did not complete; see details above.\n`;
                } finally { grants.delete(grant); }
            }, valid, { timeout: -1 });
            // The action manager can emit idle before returning. A reentrant
            // replacement must not disclose a result from the old scope.
            const advisory = ordinaryMismatch && !result?.interrupted && !result?.superseded && valid() && !record.bot.interrupt_code;
            const status = result?.interrupted
                ? `Schematic ${record.ordinary ? 'build' : 'continuation'} interrupted; it will not automatically resume. Earlier confirmed edits are not rolled back.`
                : (result?.message || `Schematic ${record.ordinary ? 'build' : 'continuation'} stopped without a status report; no unconfirmed edits are treated as complete.`);
            if (advisory) {
                // Settlement disarmed the action transition. Re-arm cancellation for
                // delivery: translation can yield while a replacement or interrupt
                // invalidates this scope. Never let an old cleanup cancel a new one.
                const delivery = setPendingSchematicCancellation(agent, () => {
                    if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent, undefined, false);
                });
                const current = () => Boolean(delivery && !result?.superseded && !result?.interrupted
                    && valid() && !record.bot.interrupt_code);
                try {
                    await agent.routeResponse(source, status + '\nThe initial delicate mismatch was inspected without edits. Automatic follow-up is unavailable; review the site manually.', current);
                } finally {
                    if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent);
                }
            } else {
                if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent, undefined, false);
                await agent.routeResponse(source, status);
            }
        } catch {
            if (offlineSchematicEpoch.get(agent) === epoch) clearOfflineSchematic(agent);
            await agent.routeResponse(source, 'Schematic scope could not be revalidated; no build was started.');
        }
        return true;
}

async function handleOfflineSchematic(agent, source, message, capability) {
    const address = parseChatAddress(message, agent.name, routingPeers(agent));
    if (!address || address.addressedTo !== agent.name) return false;
    const response = /^(confirm|deny) schematic ([0-9a-f]{32})$/.exec(address.text);
    const direct = !response && /^!buildSchematic(?=\s|\(|$)/.test(address.text);
    let request = response || direct ? null : parseAddressedSchematicRequest(message, agent.name, routingPeers(agent));
    if (!response && !request && !direct) return false;
    const ingress = capability && offlineSchematicIngress.get(capability);
    if (!consumeOfflineSchematicIngress(agent, source, message, capability)) return false;

    if (response) {
        const record = pendingOfflineSchematic.get(agent);
        const now = offlineConsentNow();
        if (!record || !Number.isFinite(now) || now >= record.expires || !offlineScopeCurrent(agent, record)) {
            if (record) clearOfflineSchematic(agent, record);
            await agent.routeResponse(source, 'No current schematic approval is available; no build was started.');
            return true;
        }
        if (record.source !== source || record.ingress.client !== ingress.client || record.token !== response[2]) {
            await agent.routeResponse(source, 'Schematic approval does not match the pending request; no build was started.');
            return true;
        }
        if (response[1] === 'deny') {
            clearOfflineSchematic(agent, record);
            await agent.routeResponse(source, 'Schematic request denied; no build was started.');
            return true;
        }
        return executeOfflineSchematic(agent, record, source, message, ingress);
    }

    // Replacements also invalidate requests currently resolving their selector.
    clearOfflineSchematic(agent);
    if (direct) {
        const parsed = parseCommandMessage(address.text);
        if (typeof parsed === 'string' || parsed.commandName !== '!buildSchematic') {
            await agent.routeResponse(source, typeof parsed === 'string' ? parsed : 'Invalid schematic command; no build was started.');
            return true;
        }
        const [selector, x, y, z, mode, radius, threshold, orientation, strategy, step, policy, bisectDepth] = parsed.args;
        // Only an explicit request mode or the operator-owned configured mode
        // supplies destructive consent. All offline builds have a fixed origin.
        if (!((mode === 'destructive') || (mode == null && settings.schematic_placement_mode === 'destructive'))
            || ![x, y, z].every(Number.isSafeInteger)) {
            await agent.routeResponse(source, 'Offline direct builds require destructive consent and fixed coordinates; no build was started.');
            return true;
        }
        request = { selector, coordinates: [x, y, z], destructive: true,
            overrides: { mode, radius, threshold, orientation, strategy, step, policy, bisectDepth } };
    }
    if (request.error) { await agent.routeResponse(source, request.error); return true; }
    let record;
    try {
        const policy = resolveContinuationPolicy(settings);
        if (request.continuation && (policy === 'deny' || policy === 'off')) {
            await agent.routeResponse(source, 'Continuation is disabled by operator policy; no build was started.');
            return true;
        }
        const overrides = request.continuation ? { mode: 'delicate', orientation: request.orientation ?? 'north' }
            : request.overrides ?? request.placementOverrides ?? {};
        const bot = agent.bot;
        if (!bot.world || !bot.registry || typeof bot.game?.dimension !== 'string' || !conservativeBotVersion(bot))
            throw new Error('Current world, dimension or version is unavailable');
        const now = offlineConsentNow();
        if (!Number.isFinite(now) || now < 0) throw new Error('Monotonic clock unavailable');
        const options = resolvePlacementOptions(settings, overrides);
        let origin = request.coordinates;
        if (!origin) {
            if (typeof schematicBuilder.createPosition !== 'function') throw new Error('Shared schematic origin helper unavailable');
            const position = schematicBuilder.createPosition(bot, null, null, null, Vec3);
            origin = [position.x, position.y, position.z];
            if (!origin.every(Number.isSafeInteger)) throw new Error('Invalid schematic origin');
        }
        const destructive = options.mode === 'destructive';
        record = { agent, bot, source, message, ingress, selector: request.selector,
            origin: [...origin], senderUuid: bot.players[source].uuid,
            world: bot.world, registry: bot.registry, dimension: bot.game.dimension,
            version: bot.version, generation: getBotWorldGeneration(bot), policy, overrides,
            destructive, ordinary: !request.continuation && !destructive, configuredMode: settings.schematic_placement_mode,
            optionsJson: JSON.stringify(options),
            allowNonvalidated: settings.allow_nonvalidated_schematic_builds === true,
            strictValidation: settings.require_strict_schematic_validation === true,
            expires: now + offlineConsentLifetimeMs,
            token: request.continuation && policy === 'ask' ? randomBytes(16).toString('hex') : null };
        pendingOfflineSchematic.set(agent, record);
        if (!setPendingSchematicCancellation(agent, () => clearOfflineSchematic(agent, record))) {
            clearOfflineSchematic(agent, record, false);
            throw new Error('Schematic request was superseded');
        }
        if (record.ordinary) {
            record.snapshot = await offlineSelection(record, true);
            record.selection = record.snapshot.identity;
        } else record.selection = await offlineSelection(record);
        if (!offlineScopeCurrent(agent, record) || offlineConsentNow() >= record.expires) {
            clearOfflineSchematic(agent, record);
            await agent.routeResponse(source, 'Schematic scope changed while resolving; no build was started.');
            return true;
        }
        if (record.ordinary || record.destructive) {
            return executeOfflineSchematic(agent, record, source, message, ingress);
        } else if (policy === 'allow') {
            return executeOfflineSchematic(agent, record, source, message, ingress);
        } else {
            const selected = JSON.parse(record.selection);
            await agent.routeResponse(source, `Send ${agent.name} confirm schematic ${record.token} or ${agent.name} deny schematic ${record.token} within 120 seconds. Continuation: ${request.selector} (${selected.path}, sha256 ${selected.sha256}, ${selected.provenance.validationStatus}) at ${record.origin.join(' ')} facing ${overrides.orientation} in ${record.dimension}.`,
                () => offlineScopeCurrent(agent, record) && Number.isFinite(offlineConsentNow()) && offlineConsentNow() < record.expires);
        }
    } catch (error) {
        if (record) clearOfflineSchematic(agent, record);
        await agent.routeResponse(source, `Schematic request could not be scoped: ${error.message}; no build was started.`);
    }
    return true;
}

function routingPeers(agent) {
    return [...(Array.isArray(settings.known_bot_peers) ? settings.known_bot_peers : []),
        ...convoManager.getInGameAgents(),
        ...(serverProxy.getAgents?.() || []).map(entry => entry?.name)]
        .filter(name => typeof name === 'string' && name && name !== agent.name);
}

function routeForMessage(agent, message) {
    const peers = routingPeers(agent);
    const names = [...new Set([agent.name, ...peers])];
    // Case-insensitive addresses cannot identify exactly one of these names.
    if (new Set(names.map(name => name.toLowerCase())).size !== names.length)
        return { allowed: false };
    const address = parseChatAddress(message, agent.name, peers);
    if (address && address.addressedTo !== agent.name) return { allowed: false };
    // Agent membership comes from an untrusted relay and may be incomplete.
    // Require a local explicit address even when the relay claims one bot.
    if (!address && /^\s*(?:@[A-Za-z0-9_]{1,16}\b|[A-Za-z0-9_]{1,16}\s*:|[A-Za-z0-9_]{1,16}\s+(?:!\w+|build\b|continue\b))/i.test(message))
        return { allowed: false };
    return { allowed: true, authoritative: Boolean(address), peers };
}

function currentHumanIngress(agent, source, capability) {
    const ingress = capability && humanIngress.get(capability);
    return Boolean(ingress?.claimed && ingress.agent === agent && ingress.isCurrent() && ingress.bot === agent.bot
        && ingress.target === agent.name && ingress.source === source
        && ingress.client.username === agent.name && ingress.client.session?.selectedProfile?.name === agent.name
        && settings.allow_insecure_coding !== true && !wasBotExposedToGeneratedCode(agent.bot)
        && authenticatedPlayerName(agent.bot, ingress.sender, ingress.client) === source
        && routeForMessage(agent, ingress.message).authoritative
        && source !== 'system' && source !== agent.name && !convoManager.isOtherAgent(source)
        && isTrustedCommandSender(settings.trusted_command_senders, source)
        && Array.isArray(settings.only_chat_with)
        && (!settings.only_chat_with.length || settings.only_chat_with.includes(source)));
}

function consumeSignedPacket(agent, packet, identity) {
    if (!identity || !Buffer.isBuffer(packet?.signature) || packet.signature.length === 0
        || packet.signature.length > 1024 || packet.senderUuid !== identity.sender
        || packet.plainMessage !== identity.message || packet.unsignedChatContent != null
        || typeof packet.timestamp !== 'bigint') return false;
    const timestamp = Number(packet.timestamp), now = Date.now();
    if (!Number.isSafeInteger(timestamp) || timestamp > now || now - timestamp > 420000) return false;
    let seen = seenHumanMessages.get(agent);
    if (!seen) { seen = new Map(); seenHumanMessages.set(agent, seen); }
    for (const [key, expiry] of seen) if (expiry < now) seen.delete(key);
    const key = `${identity.sender.replaceAll('-', '').toLowerCase()}:${packet.signature.toString('base64')}`;
    if (seen.has(key) || seen.size >= 10000) return false;
    seen.set(key, timestamp + 420000);
    return true;
}

export function checkHumanDestructiveGrant(grant, bot, filename, x, y, z, options, allowNonvalidated, strictValidation, claim = false) {
    try {
        const record = grant && destructiveGrants.get(grant);
        if (!record || record.bot !== bot || record.filename !== filename || record.x !== x || record.y !== y || record.z !== z
            || record.options !== JSON.stringify(options) || record.allowNonvalidated !== allowNonvalidated
            || record.strictValidation !== strictValidation || (claim ? record.claimed : !record.claimed)
            || !record.current() || destructiveGrants.get(grant) !== record) return false;
        if (claim) record.claimed = true;
        return true;
    } catch { return false; }
}

export function checkHumanContinuationGrant(grant, bot, filename, x, y, z, options, allowNonvalidated, strictValidation, claim = false) {
    try {
        const record = grant && continuationGrants.get(grant);
        if (!record || record.bot !== bot || record.filename !== filename || record.x !== x || record.y !== y || record.z !== z
            || record.options !== JSON.stringify(options) || record.allowNonvalidated !== allowNonvalidated
            || record.strictValidation !== strictValidation || (claim ? record.claimed : !record.claimed)
            || resolveContinuationPolicy(settings) !== record.policy
            || !record.current() || continuationGrants.get(grant) !== record) return false;
        if (claim) record.claimed = true;
        return true;
    } catch { return false; }
}

// The builder compares its own resolved bytes and provenance, not caller input.
// Online grants retain their existing behavior; only offline grants carry a snapshot.
export function checkHumanContinuationSelection(grant, selection) {
    try {
        const record = grant && continuationGrants.get(grant);
        return !!record && record.claimed && record.current() && continuationGrants.get(grant) === record
            && (record.selection === undefined || record.selection === continuationSelectionIdentity(selection));
    } catch { return false; }
}

// Only offline destructive grants carry a selection snapshot. Preserve the
// existing online semantics while binding offline consent to the resolved bytes.
export function checkHumanDestructiveSelection(grant, selection) {
    try {
        const record = grant && destructiveGrants.get(grant);
        return !!record && record.claimed && record.current() && destructiveGrants.get(grant) === record
            && (record.selection === undefined || record.selection === continuationSelectionIdentity(selection));
    } catch { return false; }
}

function continuationIngressAllowed(agent, source, capability) {
    return currentHumanIngress(agent, source, capability);
}

async function executeHumanContinuation(agent, source, capability, message) {
    if (!continuationIngressAllowed(agent, source, capability))
        return 'Continuation requires an explicitly trusted authenticated human player and insecure code generation disabled; no build was started.';
    if (resolveContinuationPolicy(settings) !== 'allow')
        return `Explicit authenticated continuation is unavailable under policy ${resolveContinuationPolicy(settings)}; no build was started.`;
    const prepared = prepareHumanBuild(agent, source, capability, message);
    if (prepared.error || prepared.options.mode !== 'delicate') return prepared.error || 'Continuation requires delicate mode.';
    const result = await agent.actions.runAction('action:buildSchematic', async () => {
        const current = prepareHumanBuild(agent, source, capability, message);
        if (!continuationIngressAllowed(agent, source, capability) || current.error
            || JSON.stringify(current.options) !== JSON.stringify(prepared.options)) {
            agent.bot.output += 'Continuation authorization or settings changed; no build was started.\n';
            return;
        }
        const allowNonvalidated = settings.allow_nonvalidated_schematic_builds === true;
        const strictValidation = settings.require_strict_schematic_validation === true;
        const bot = agent.bot;
        const grant = {};
        continuationGrants.set(grant, {
            bot, filename: current.filename, x: current.x, y: current.y, z: current.z,
            options: JSON.stringify(current.options), allowNonvalidated, strictValidation, claimed: false, policy: 'allow',
            current: () => {
                const latest = prepareHumanBuild(agent, source, capability, message);
                return agent.bot === bot && continuationIngressAllowed(agent, source, capability) && !latest.error
                    && latest.filename === current.filename && latest.x === current.x && latest.y === current.y && latest.z === current.z
                    && JSON.stringify(latest.options) === JSON.stringify(current.options)
                    && (settings.allow_nonvalidated_schematic_builds === true) === allowNonvalidated
                    && (settings.require_strict_schematic_validation === true) === strictValidation
                    && !agent.blocked_actions?.includes('!buildSchematic') && commandExists('!buildSchematic');
            },
        });
        let success;
        try {
            success = await continueSchematic(bot, current.filename, current.x, current.y, current.z, {
                placementOptions: current.options,
                allowNonvalidatedSchematic: allowNonvalidated,
                requireStrictSchematicValidation: strictValidation,
                continuationGrant: grant,
                writeLog: text => { bot.output += `${text}\n`; },
            });
        } finally { continuationGrants.delete(grant); }
        agent.bot.output += success ? 'Schematic continuation completed and verified. Verification reflects observed state, not a transactional guarantee.\n' : 'Schematic continuation did not complete; see details above.\n';
    }, { timeout: -1, resume: false });
    if (result?.interrupted) return 'Schematic continuation interrupted; it will not automatically resume. Earlier confirmed edits are not rolled back.';
    return result?.message || 'Schematic continuation stopped without a status report.';
}

function prepareHumanBuild(agent, source, capability, message) {
    const parsed = parseCommandMessage(message);
    if (typeof parsed === 'string') return { error: parsed };
    if (parsed.commandName !== '!buildSchematic') return { error: 'Invalid schematic command; no build was started.' };
    try {
        const [filename, x, y, z, mode, radius, threshold, orientation, strategy, step, policy, bisectDepth] = parsed.args;
        const options = resolvePlacementOptions(settings, { mode, radius, threshold, orientation, strategy, step, policy, bisectDepth });
        if (options.mode === 'destructive') {
            // Generated code receives the mutable bot, including its event emitter.
            // It can forge native chat events; do not treat them as human ingress
            // while that execution facility is enabled.
            if (settings.allow_insecure_coding === true || wasBotExposedToGeneratedCode(agent.bot))
                return { error: 'Destructive schematic mode requires insecure code generation to be disabled and a bot not previously exposed to generated code; restart after disabling it. No build was started.' };
            const ingress = capability && humanIngress.get(capability);
            if (!ingress || !currentHumanIngress(agent, source, capability)) {
                console.warn('[DestructiveAuthorization] denied: authenticated player-message provenance unavailable or changed');
                return { error: 'Destructive schematic mode requires an explicitly listed human sender with authenticated player-message provenance from supported public chat; no build was started.' };
            }
            const peers = [...(settings.known_bot_peers || []), ...convoManager.getInGameAgents()];
            if (source === 'system' || source === agent.name || peers.includes(source) || convoManager.isOtherAgent(source)
                || !Array.isArray(settings.trusted_command_senders)
                || !isTrustedCommandSender(settings.trusted_command_senders, source)
                || !Array.isArray(settings.only_chat_with)
                || (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(source))) {
                return { error: 'Destructive schematic mode requires an explicitly listed human sender through authenticated public player chat; no build was started.' };
            }
            if (agent.blocked_actions?.includes('!buildSchematic') || !commandExists('!buildSchematic'))
                return { error: '!buildSchematic is unavailable or blocked by this agent configuration.' };
        }
        return { filename, x, y, z, options };
    } catch (error) {
        return { error: `Schematic placement rejected: ${error.message}; no build was started.` };
    }
}

async function executeHumanBuild(agent, source, capability, message) {
    if (!currentHumanIngress(agent, source, capability))
        return 'Schematic requests require verified native human provenance; no build was started.';
    const prepared = prepareHumanBuild(agent, source, capability, message);
    if (prepared.error) return prepared.error;
    if (prepared.options.mode !== 'destructive') return executeCommand(agent, message);
    const result = await agent.actions.runAction('action:buildSchematic', async () => {
        const current = prepareHumanBuild(agent, source, capability, message);
        if (current.error || JSON.stringify(current.options) !== JSON.stringify(prepared.options)) {
            agent.bot.output += `${current.error || 'Schematic authorization or settings changed; no build was started.'}\n`;
            return;
        }
        const bot = agent.bot;
        const allowNonvalidated = settings.allow_nonvalidated_schematic_builds === true;
        const strictValidation = settings.require_strict_schematic_validation === true;
        const grant = {};
        destructiveGrants.set(grant, {
            bot, filename: current.filename, x: current.x, y: current.y, z: current.z,
            options: JSON.stringify(current.options), allowNonvalidated, strictValidation, claimed: false,
            current: () => {
                const latest = prepareHumanBuild(agent, source, capability, message);
                return agent.bot === bot && !latest.error && JSON.stringify(latest) === JSON.stringify(current)
                    && (settings.allow_nonvalidated_schematic_builds === true) === allowNonvalidated
                    && (settings.require_strict_schematic_validation === true) === strictValidation;
            },
        });
        let success;
        try { success = await buildTrustedDestructiveSchematic(bot, current.filename, current.x, current.y, current.z, {
            placementOptions: current.options,
            allowNonvalidatedSchematic: allowNonvalidated,
            requireStrictSchematicValidation: strictValidation,
            destructiveGrant: grant,
            writeLog: text => { agent.bot.output += `${text}\n`; },
        }); } finally { destructiveGrants.delete(grant); }
        agent.bot.output += success ? 'Destructive schematic build completed and verified. Verification reflects observed state, not a transactional guarantee.\n' : 'Destructive schematic build did not complete; see details above.\n';
    }, { timeout: -1, resume: false });
    if (result?.interrupted) return 'Destructive schematic build interrupted; it will not automatically resume. Earlier confirmed edits are not rolled back.';
    return result?.message || 'Destructive schematic build stopped without a status report.';
}

export class Agent {
    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.self_prompter = new SelfPrompter(this);
        convoManager.initAgent(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        registerSchematicNoticeAgent(this.bot, this);
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            if (this.prompter.profile.skin)
                this.bot.chat(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.bot.chat(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
              
                if (settings.task && this.task.task_type === 'schematic') {
                    await this.task.initBotTask();
                } else if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(settings.task?.type === 'schematic' ? 2 : 0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const bot = this.bot;
        const client = bot._client;
        const previousBinding = chatBindings.get(this);
        if (previousBinding) previousBinding.revoke();
        else clearOfflineSchematic(this);
        const binding = { active: true };
        chatBindings.set(this, binding);
        let restoreOfflineEmitter = () => {};
        const revoke = () => {
            if (!binding.active) return;
            binding.active = false;
            clearOfflineSchematic(this);
            restoreOfflineEmitter();
            bot.removeListener('end', revoke);
            bot.removeListener('kicked', revoke);
            bot.removeListener('disconnect', revoke);
            bot.removeListener('world', worldChanged);
            client?.removeListener?.('respawn', worldChanged);
            client?.removeListener?.('end', revoke);
            client?.removeListener?.('error', revoke);
        };
        const worldChanged = () => {
            if (binding.active && this.bot === bot && bot._client === client) clearOfflineSchematic(this);
        };
        binding.revoke = revoke;
        const isCurrent = () => {
            if (this.bot !== bot || bot._client !== client || chatBindings.get(this) !== binding)
                revoke();
            return binding.active;
        };
        bot.once('end', revoke);
        bot.once('kicked', revoke);
        bot.once('disconnect', revoke);
        bot.on('world', worldChanged);
        client?.on?.('respawn', worldChanged);
        client?.once?.('end', revoke);
        client?.once?.('error', revoke);

        const playerMessages = new WeakMap();
        let playerMessage = null;
        let rawPlayerPacket = null;
        const offlineMessages = new WeakMap();
        let offlineFrame = null;
        // The protocol emits playerChat synchronously inside profileless_chat.
        // A stack-scoped frame, rather than a next-tick cache, prevents a later
        // derived or display event from being paired with an earlier packet.
        if (hasOfflineChatConnection(bot, client) && typeof client.emit === 'function') {
            const originalEmit = client.emit;
            const wrappedEmit = function (event, ...args) {
                if (this !== client || event !== 'profileless_chat') return originalEmit.call(this, event, ...args);
                const packet = args[0];
                const outer = offlineFrame;
                if (outer) outer.invalid = true;
                const fresh = packet && typeof packet === 'object' && !seenOfflinePackets.has(packet);
                if (fresh) seenOfflinePackets.add(packet);
                offlineFrame = fresh && !outer && isCurrent() && isBotWorldLifecycleTracked(bot)
                    ? { packet, generation: getBotWorldGeneration(bot), identity: null, derived: false, invalid: false } : null;
                try { return originalEmit.call(this, event, ...args); }
                finally { offlineFrame = outer; }
            };
            client.emit = wrappedEmit;
            restoreOfflineEmitter = () => { if (client.emit === wrappedEmit) client.emit = originalEmit; };
        }
        client?.prependListener?.('player_chat', packet => {
            if (!isCurrent()) return;
            rawPlayerPacket = packet;
            queueMicrotask(() => { if (rawPlayerPacket === packet) rawPlayerPacket = null; });
        });
        client?.prependListener?.('playerChat', data => {
            if (offlineFrame && !offlineFrame.invalid) {
                if (offlineFrame.derived) offlineFrame.invalid = true;
                else {
                    offlineFrame.derived = true;
                    offlineFrame.identity = offlineProfilelessIdentity(bot, client, offlineFrame.packet, data);
                }
            }
            const packet = rawPlayerPacket;
            rawPlayerPacket = null;
            if (!isCurrent()) { playerMessage = null; return; }
            const identity = authenticatedChatMessage(bot, data, client);
            playerMessage = consumeSignedPacket(this, packet, identity) ? identity : null;
            const current = playerMessage;
            queueMicrotask(() => { if (playerMessage === current) playerMessage = null; });
        });
        bot.on('message', (jsonMessage, position, sender, verified) => {
            const frame = offlineFrame;
            const offline = frame && !frame.invalid && frame.identity;
            if (isCurrent() && offline && position === 'chat' && verified === false && sender == null
                && !jsonMessage?.unsigned && !jsonMessage?.extra?.length
                && Array.isArray(jsonMessage?.with) && jsonMessage.with.length === 2
                && jsonMessage.with[0]?.toString() === offline.source
                && jsonMessage.with[1]?.toString() === offline.message) {
                offlineMessages.set(jsonMessage, { ...offline, generation: frame.generation, frame });
                queueMicrotask(() => offlineMessages.delete(jsonMessage));
            }
            const identity = playerMessage;
            playerMessage = null;
            if (!isCurrent() || !identity || position !== 'chat' || verified !== true || sender !== identity.sender
                || jsonMessage?.unsigned || jsonMessage?.extra?.length
                || !Array.isArray(jsonMessage?.with) || jsonMessage.with.length !== 2
                || jsonMessage.with[0]?.toString() !== identity.source
                || jsonMessage.with[1]?.toString() !== identity.message) return;
            playerMessages.set(jsonMessage, identity);
            // Mineflayer synchronously emits its display-pattern event for this
            // exact object. Do not retain authorization for later/replayed events.
            queueMicrotask(() => playerMessages.delete(jsonMessage));
        });
        const receiveMessage = async (username, message, ingress) => {
            if (!isCurrent()) return;
            if (message === "") return;
            if (username === this.name) return;
            // This source label is reserved for internal prompts, not Minecraft players.
            if (username === 'system') return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;
                const route = routeForMessage(this, message);
                if (!route.allowed) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('Ignoring public chat from a configured bot peer.');
                    return;
                }

                // Deterministic offline requests are parsed from the literal native
                // message, never from a translator or model-derived text.
                const offlineAddress = ingress?.offline && parseChatAddress(message, this.name, route.peers);
                const offlineDeterministic = offlineAddress && (parseAddressedSchematicRequest(message, this.name, route.peers)
                    || /^(?:confirm|deny) schematic [0-9a-f]{32}$/.test(offlineAddress.text)
                    || /^!buildSchematic(?=\s|\(|$)/.test(offlineAddress.text));
                let translation = offlineDeterministic ? message : await handleEnglishTranslation(message);
                if (!isCurrent()) return;
                const capability = ingress && !ingress.offline && ingress.source === username && ingress.message === message
                    && translation === message && route.authoritative
                    && ingress.client === client && settings.allow_insecure_coding !== true && !wasBotExposedToGeneratedCode(bot)
                    && authenticatedPlayerName(bot, ingress.sender, client) === username ? {} : null;
                if (capability) humanIngress.set(capability, { ...ingress, agent: this, bot,
                    target: this.name, claimed: false, isCurrent });
                const offlineCapability = ingress?.offline && ingress.source === username && ingress.message === message
                    && translation === message ? {} : null;
                if (offlineCapability) {
                    offlineSchematicIngress.set(offlineCapability, { ...ingress, agent: this, bot, target: this.name, isCurrent });
                    if (!currentOfflineSchematicIngress(this, username, message, offlineCapability)
                        || !reserveOfflineMessage(client, username, message))
                        offlineSchematicIngress.delete(offlineCapability);
                }
                // Never pass the capability through an overridable public method.
                try {
                    if (capability || (offlineCapability && offlineSchematicIngress.has(offlineCapability)))
                        await nativeHandleMessage.call(this, username, translation, null, capability, offlineCapability);
                    else await this.handleMessage(username, translation);
                }
                finally {
                    if (capability) humanIngress.delete(capability);
                    if (offlineCapability) offlineSchematicIngress.delete(offlineCapability);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = (username, message) => receiveMessage(username, message, null);

        bot.on('whisper', (username, message) => receiveMessage(username, message, null));
        
        bot.on('chat', (username, message, _translate, jsonMessage) => {
            let ingress = jsonMessage && playerMessages.get(jsonMessage);
            const offline = jsonMessage && offlineMessages.get(jsonMessage);
            if (jsonMessage) { playerMessages.delete(jsonMessage); offlineMessages.delete(jsonMessage); }
            if (!ingress && offline && offline.frame === offlineFrame && !offlineFrame.invalid) {
                offlineFrame.invalid = true; // one derived/display delivery per raw packet
                ingress = { ...offline, offline: true };
            }
            // Each bot independently verifies its own native event; the socket relay
            // cannot carry or mint the grant. Multi-agent authority needs an address.
            return receiveMessage(username, message, ingress);
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt(transitionPermit) {
        if (!consumeSchematicTransitionInterrupt(this, transitionPermit)) clearOfflineSchematic(this);
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    async handleMessage(source, message, max_responses=null, capability=null, offlineCapability=null) {
        if (typeof source !== 'string' || !source || typeof message !== 'string' || !message) {
            console.warn('Received invalid or empty message');
            return false;
        }
        const routing = routeForMessage(this, message);
        if (!routing.allowed) return true;
        // Claim synchronously before any await. The record stays private for
        // current-connection checks during a long-running build, and is revoked
        // when the native event's handler completes.
        const ingress = capability && humanIngress.get(capability);
        if (ingress && !ingress.claimed && ingress.agent === this && ingress.bot === this.bot
            && ingress.target === this.name && ingress.source === source && ingress.message === message) {
            ingress.claimed = true;
        } else {
            capability = null;
        }
        await this.checkTaskDone();

        if (offlineCapability && await handleOfflineSchematic(this, source, message, offlineCapability)) return true;

        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        // Public callers and forwarded socket data can supply any source label.
        // Do not let those labels become system/assistant history or authority.
        if (source === 'system' || source === this.name) source = 'Untrusted message';
        const self_prompt = false;
        const from_other_bot = convoManager.isOtherAgent(source);
        const trustedCommandSender = currentHumanIngress(this, source, capability);

        if (!self_prompt) {
            const addressPeers = routing.peers;
            const address = parseChatAddress(message, this.name, addressPeers);
            if (address && address.addressedTo !== this.name) return true;
            const routedSchematic = await dispatchAddressedSchematicRequest(this, source, message, {
                agentName: this.name,
                knownBotPeers: addressPeers,
                trusted: trustedCommandSender,
                checkBuild: command => currentHumanIngress(this, source, capability)
                    ? prepareHumanBuild(this, source, capability, command).error
                    : 'Schematic requests require verified native human provenance; no build was started.',
                executeBuild: (agent, command) => executeHumanBuild(agent, source, capability, command),
                executeContinuation: (agent, command) => executeHumanContinuation(agent, source, capability, command),
            });
            if (routedSchematic) return true;

            const addressedCommand = parseAddressedChatCommand(message, this.name, addressPeers);
            if (addressedCommand) {
                if (addressedCommand.addressedTo !== this.name) return true;
                message = addressedCommand.command;
            }
        }

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!message.trimStart().startsWith(user_command_name)
                    || truncCommandMessage(message).trimEnd() !== message.trimEnd()) {
                    await this.routeResponse(source, 'Command fragments embedded in chat are not executed. Send only a complete command, optionally addressed to this bot.');
                    return false;
                }
                if (!trustedCommandSender) {
                    console.warn('[ChatAuthorization] denied command: verified native human provenance unavailable');
                    await this.routeResponse(source, 'Chat commands are restricted to configured trusted command senders.');
                    return false;
                }
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                if (user_command_name === '!buildSchematic') {
                    const refusal = prepareHumanBuild(this, source, capability, message).error;
                    if (refusal) {
                        await this.routeResponse(source, refusal);
                        return false;
                    }
                }
                if (!currentHumanIngress(this, source, capability)) {
                    console.warn('[ChatAuthorization] denied command: native human provenance changed');
                    return false;
                }
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                this.actions.cancelManagedResumeForUserCommand?.();
                this.self_prompter.handleUserPromptedCmd(false, isAction(user_command_name));
                if (!currentHumanIngress(this, source, capability)) {
                    console.warn('[ChatAuthorization] denied command: native human provenance changed');
                    return false;
                }
                let execute_res = user_command_name === '!buildSchematic'
                    ? await executeHumanBuild(this, source, capability, message)
                    : await executeCommand(this, message);
                if (execute_res) 
                    this.routeResponse(source, execute_res);
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Do not pass executable command snippets from known bot peers into inference/history.
        if (from_other_bot && containsCommand(message)) {
            message = message.replace(/!(\w+)(?:\([^\r\n)]*(?:\)|$))?/g, '[command fragment omitted from peer message]');
        }

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        this.history.save();

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            let history = this.history.getHistory();
            let res = await this.prompter.promptConvo(history);

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                console.warn('no response');
                break; // empty response ends loop
            }

            let command_name = containsCommand(res);

            if (command_name) { // contains query or command
                // The model output is not the exact authenticated human message.
                console.warn('[ChatAuthorization] denied model-generated command');
                await this.routeResponse(source, 'Model-generated commands are disabled; send a verified direct command instead.');
                break;
            }
            else { // conversation response
                this.history.add(this.name, res);
                this.routeResponse(source, res);
                break;
            }
            
        }

        return false;
    }

    async routeResponse(to_player, message, deliveryCurrent = null) {
        if (this.shut_up) return;
        const current = () => {
            try { return !deliveryCurrent || deliveryCurrent() === true; } catch { return false; }
        };
        if (!current()) return;
        let self_prompt = to_player === 'system' || to_player === this.name;
        if (self_prompt && this.last_sender) {
            // this is for when the agent is prompted by system while still in conversation
            // so it can respond to events like death but be routed back to the last sender
            to_player = this.last_sender;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            const safeMessage = redactCommandFragments(message);
            // Peer display starts an unguarded asynchronous openChat. Disable that
            // optional display for scoped responses; the peer dispatch is synchronous.
            if (current()) convoManager.sendToBot(to_player, safeMessage, false, !deliveryCurrent);
        }
        else {
            // otherwise, use open chat
            await this.openChat(message, deliveryCurrent);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
    }

    async openChat(message, deliveryCurrent = null) {
        const current = () => {
            try { return !deliveryCurrent || deliveryCurrent() === true; } catch { return false; }
        };
        if (!current()) return;
        if ((settings.known_bot_peers || []).length > 0) {
            message = redactCommandFragments(message);
        }
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                if (!current()) return;
                this.bot.whisper(username, message);
            }
        }
        else {
            // Scoped responses must not enter the asynchronous TTS queue: their
            // authorization may expire before preprocessing or playback finishes.
            if (settings.speak && !deliveryCurrent) {
                if (!current()) return;
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (!current()) return;
            if (settings.chat_ingame) {this.bot.chat(message);}
            if (!current()) return;
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            clearOfflineSchematic(this, undefined, false);
            this.actions.stopForDeath();
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position' if you want to return. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.update(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        await this.checkTaskDone();
    }

    isIdle() {
        return !this.actions.executing;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        this.history.add('system', msg);
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        process.exit(code);
    }
    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                if (this.task.task_type === 'schematic' && process.env.TASK_RESULT_FILE) {
                    const { writeFileSync } = await import('node:fs');
                    writeFileSync(process.env.TASK_RESULT_FILE, JSON.stringify({ task_id: this.task.data.task_id, ...res }));
                }
                if (this.task.task_type === 'schematic' && res.message !== 'Task successful') process.exit(2);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}

// Capture the implementation, rather than looking up a potentially replaced
// public method while handing it the ingress capability.
const nativeHandleMessage = Agent.prototype.handleMessage;
