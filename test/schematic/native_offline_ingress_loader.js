// Test-only instrumentation: the production capability and consumer stay private.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { resolve as resolveOffline } from './offline_socket_loader.js';

const require = createRequire(process.env.MINDCRAFT_TEST_MODULES || import.meta.url);
export async function resolve(specifier, context, nextResolve) {
    if (specifier === '../utils/translator.js' && context.parentURL?.endsWith('/src/agent/agent.js'))
        return { url: 'data:text/javascript,export const handleTranslation = async value => globalThis.__consentOutgoingTranslate?.(value) ?? value; export const handleEnglishTranslation = async value => globalThis.__consentTranslate?.(value) ?? value;', shortCircuit: true };
    if (specifier === '../utils/mcdata.js' && context.parentURL?.endsWith('/src/agent/agent.js'))
        return { url: 'data:text/javascript,export const initBot = () => %7B%7D;', shortCircuit: true };
    try { return await resolveOffline(specifier, context, nextResolve); }
    catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.startsWith('/')) throw error;
        return nextResolve(pathToFileURL(require.resolve(specifier)).href, context);
    }
}

export async function load(url, context, nextLoad) {
    const result = await nextLoad(url, context);
    if (process.env.MINDCRAFT_OFFLINE_PROBE !== '1' || !url.endsWith('/src/agent/agent.js')) return result;
    const source = String(result.source);
    const marker = '        await this.checkTaskDone();\n\n        if (offlineCapability && await handleOfflineSchematic(this, source, message, offlineCapability)) return true;';
    if (source.split(marker).length !== 2) throw new Error('Unexpected agent fixture insertion point');
    const clock = 'const offlineReplayNow = () => performance.now();';
    if (source.split(clock).length !== 2) throw new Error('Unexpected offline replay clock');
    return { ...result, source: source.replace(clock, 'const offlineReplayNow = () => globalThis.__offlineReplayNow?.() ?? performance.now();')
        .replace('const offlineConsentNow = () => performance.now();', 'const offlineConsentNow = () => globalThis.__offlineConsentNow?.() ?? performance.now();')
        .replace('const selected = await resolveSchematicPath(record.selector, undefined, {', 'const selected = await (globalThis.__offlineSelection ?? resolveSchematicPath)(record.selector, undefined, {')
        .replace('record.destructive ? buildTrustedDestructiveSchematic : continueSchematic', 'record.destructive ? (globalThis.__offlineDestructive ?? buildTrustedDestructiveSchematic) : (globalThis.__offlineContinue ?? continueSchematic)')
        .replace('schematicBuilder.buildSchematic(record.bot', '(globalThis.__offlineOrdinary ?? schematicBuilder.buildSchematic)(record.bot')
        .replace("randomBytes(16).toString('hex')", "(globalThis.__offlineRandomBytes ?? randomBytes)(16).toString('hex')")
        .replace(marker, `        await this.checkTaskDone();\n        if (offlineSchematicIngress.has(offlineCapability) && globalThis.__offlineIngressProbe) await globalThis.__offlineIngressProbe({ source, message, consume: (who = source, text = message) => consumeOfflineSchematicIngress(this, who, text, offlineCapability) });\n\n        if (offlineCapability && await handleOfflineSchematic(this, source, message, offlineCapability)) return true;`) };
}
