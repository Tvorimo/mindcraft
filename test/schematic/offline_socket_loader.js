import { resolve as resolvePreservation } from './settings_preservation_loader.js';

export function resolve(specifier, context, nextResolve) {
    if (specifier === './mindserver_proxy.js' && context.parentURL?.endsWith('/src/agent/agent.js')) {
        return nextResolve(specifier, context);
    }
    if (specifier === 'socket.io-client') {
        return { url: new URL('./offline_socket_fixture.js', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.endsWith('/src/mindcraft/mindserver.js')
        && (specifier === 'socket.io' || specifier === 'http')) {
        return { url: new URL('./offline_socket_fixture.js', import.meta.url).href, shortCircuit: true };
    }
    return resolvePreservation(specifier, context, nextResolve);
}
