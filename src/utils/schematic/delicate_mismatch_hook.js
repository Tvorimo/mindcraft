// Internal capability: trusted orchestration may arm exactly one subsequent
// builder invocation for this bot. Request data and public builder results do
// not carry callbacks or capabilities. Revocation also suppresses delivery.
const armed = new WeakMap();

export function registerDelicateMismatchObserver(bot, callback) {
  if (!bot || (typeof bot !== "object" && typeof bot !== "function") || typeof callback !== "function")
    throw new TypeError("A bot and mismatch observer are required");
  if (armed.has(bot)) throw new Error("A delicate mismatch observer is already armed for this bot");
  const capability = { callback, active: true };
  armed.set(bot, capability);
  return () => {
    capability.active = false;
    if (armed.get(bot) === capability) armed.delete(bot);
  };
}

export function takeDelicateMismatchObserver(bot) {
  const capability = armed.get(bot);
  if (!capability) return null;
  armed.delete(bot);
  return result => {
    if (!capability?.active) return;
    capability.active = false;
    try { Promise.resolve(capability.callback(result)).catch(() => {}); } catch { /* observer is isolated */ }
  };
}
