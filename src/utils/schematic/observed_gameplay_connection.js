import { getBotWorldGeneration, isBotWorldLifecycleTracked, trackBotWorldLifecycle } from "./world_lifecycle.js";

// This is transport lifetime evidence, not server or player authentication. Install
// at bot creation before login; it is deliberately private to gameplay read-back.
const connections = new WeakMap();

export function trackObservedGameplayConnection(bot) {
  const client = bot?._client;
  if (!client || connections.has(bot)) return;
  trackBotWorldLifecycle(bot);
  const state = { client, socket: null, login: false, revoked: false, world: null, dimension: null, generation: null };
  connections.set(bot, state);
  const revoke = () => { state.revoked = true; };
  client.on("login", () => {
    if (state.login || state.revoked || bot._client !== client || client.state !== "play" || !client.socket
        || client.socket.destroyed !== false || client.ended) { revoke(); return; }
    state.socket = client.socket;
    state.login = true;
    state.socket.once?.("close", revoke);
    state.socket.once?.("error", revoke);
  });
  client.on("state", next => { if (state.login && next !== "play") revoke(); });
  client.on("respawn", () => { if (state.world) revoke(); });
  client.once("end", revoke);
  client.once("error", revoke);
  for (const event of ["end", "error", "kicked", "disconnect"]) bot.once(event, revoke);
  bot.on("world", () => { if (state.world) revoke(); });
}

export function hasObservedGameplayConnection(bot, expectedClient = bot?._client) {
  const state = connections.get(bot);
  if (!state || state.revoked || !state.login) return false;
  const client = state.client;
  if (bot._client !== client || expectedClient !== client || client.state !== "play" || client.ended
      || client.socket !== state.socket || state.socket.destroyed !== false
      || !isBotWorldLifecycleTracked(bot)) {
    state.revoked = true;
    return false;
  }
  const generation = getBotWorldGeneration(bot);
  if (!bot.world || bot.game?.dimension == null || generation == null) {
    if (state.world) state.revoked = true;
    return false;
  }
  if (!state.world) {
    state.world = bot.world;
    state.dimension = bot.game.dimension;
    state.generation = generation;
  } else if (state.world !== bot.world || state.dimension !== bot.game.dimension || state.generation !== generation) {
    state.revoked = true;
    return false;
  }
  return true;
}
