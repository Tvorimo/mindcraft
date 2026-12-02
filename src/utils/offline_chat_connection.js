// Capture the requested login mode at bot creation, not from mutable settings
// or a failed authentication attempt. Offline names are NOT authenticated.
const connections = new WeakMap();

export function trackOfflineChatConnection(bot, auth) {
    const client = bot?._client;
    if (!client || connections.has(client)) return;
    const state = { bot, client, offline: auth === 'offline', socket: null, loggedIn: false, revoked: false };
    connections.set(client, state);
    const revoke = () => { state.revoked = true; };
    client.once('encryption_begin', revoke);
    client.once('login', () => {
        state.socket = client.socket;
        state.loggedIn = !state.revoked && state.offline && !!state.socket;
    });
    client.once('end', revoke);
    client.once('error', revoke);
    bot.once('end', revoke);
    bot.once('kicked', revoke);
    bot.once('disconnect', revoke);
}

export function hasOfflineChatConnection(bot, client) {
    const state = client && connections.get(client);
    return Boolean(state?.offline && state.loggedIn && !state.revoked && state.bot === bot
        && bot._client === client && client.state === 'play' && client.socket === state.socket
        && state.socket.destroyed === false);
}
