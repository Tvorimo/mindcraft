import settings from "../../agent/settings.js";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import process from "node:process";

// The agent owns mute state; direct API users need not construct an Agent.
const agents = new WeakMap();
export function registerSchematicNoticeAgent(bot, agent) {
  agents.set(bot, agent);
}

async function sendNotice(send, check, failure) {
  let pending;
  try { pending = send(); } catch { throw new Error(failure); }
  // Mineflayer normally sends synchronously. For integrations returning a
  // promise, don't let a stalled transport hold a cancelled build lease forever.
  if (!pending || typeof pending.then !== "function") return;
  let interval, timeout;
  const interrupted = new Promise((_, reject) => {
    interval = setInterval(() => { try { check(); } catch (error) { reject(error); } }, 50);
    timeout = setTimeout(() => reject(new Error(failure)), 2000);
  });
  try {
    await Promise.race([Promise.resolve(pending).catch(() => { throw new Error(failure); }), interrupted]);
  } finally { clearInterval(interval); clearTimeout(timeout); }
}

// A unique file avoids truncating or appending to any existing user log. Sync
// both its contents and directory entry before allowing any gameplay setup.
function durableNotice(bot, message) {
  const name = agents.get(bot)?.name ?? bot.username ?? "standalone";
  if (typeof name !== "string" || !/^[a-zA-Z0-9_]{1,16}$/.test(name)) throw new Error("Schematic start log unavailable");
  const root = process.env.MINDCRAFT_SCHEMATIC_LOG_ROOT || path.resolve("bots");
  const directories = [root, path.join(root, name), path.join(root, name, "logs"), path.join(root, name, "logs", "schematic-starts")];
  let file, directory;
  try {
    for (const dir of directories) {
      let created = false;
      try { mkdirSync(dir, { mode: 0o700 }); created = true; } catch (error) { if (error.code !== "EEXIST") throw error; }
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invalid log directory");
      if (created) {
        directory = openSync(path.dirname(dir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        fsyncSync(directory);
        closeSync(directory); directory = undefined;
      }
    }
    file = openSync(path.join(directories.at(-1), `start-${randomBytes(16).toString("hex")}.log`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(file, `[Schematic] ${message}\n`);
    fsyncSync(file);
    closeSync(file); file = undefined;
    directory = openSync(directories.at(-1), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    fsyncSync(directory);
    closeSync(directory); directory = undefined;
  } catch {
    throw new Error("Schematic start log unavailable");
  } finally {
    if (file !== undefined) try { closeSync(file); } catch { /* preserve the original failure */ }
    if (directory !== undefined) try { closeSync(directory); } catch { /* preserve the original failure */ }
  }
}

function processNotice(message) {
  try { console.log(`[Schematic] ${message}`); }
  catch { throw new Error("Schematic start console log unavailable"); }
}

// Never include selectors, recipients, paths, or user-supplied text here.
export async function announceSchematicStart(bot, origin, orientation, resumed, check) {
  if (![origin.x, origin.y, origin.z].every(Number.isSafeInteger)
      || !["north", "east", "south", "west"].includes(orientation)) {
    throw new Error("Cannot announce an invalid schematic origin or orientation");
  }
  const message = `Schematic ${resumed ? "resume" : "start"} attempt: origin ${origin.x}, ${origin.y}, ${origin.z}; orientation ${orientation}.`;
  check();
  durableNotice(bot, message);
  check();
  processNotice(message);
  processNotice("Start notice persisted in a durable file.");
  const agent = agents.get(bot);
  if (agent?.shut_up || settings.chat_ingame === false) {
    processNotice("In-game start notice suppressed (chat disabled or muted).");
    return;
  }
  const recipients = settings.only_chat_with;
  if (recipients != null && !Array.isArray(recipients)) {
    processNotice("In-game start notice unavailable; privacy settings are invalid.");
    throw new Error("Schematic start notice privacy settings are invalid");
  }
  const recipientSnapshot = recipients == null ? recipients : recipients.slice();
  const chatSetting = settings.chat_ingame;
  const checkDelivery = () => {
    check();
    if (agent?.shut_up || settings.chat_ingame !== chatSetting
        || JSON.stringify(settings.only_chat_with) !== JSON.stringify(recipientSnapshot))
      throw new Error("Schematic start notice chat settings changed");
  };
  if (recipients?.length) {
    if (recipients.some(name => typeof name !== "string" || !/^[a-zA-Z0-9_]{3,16}$/.test(name))
        || typeof bot.whisper !== "function") {
      processNotice("In-game start notice unavailable; private chat is not available.");
      throw new Error("Private schematic start notice unavailable");
    }
    processNotice("In-game start notice: attempting private chat; delivery is not verified.");
    for (const name of recipientSnapshot) {
      checkDelivery();
      await sendNotice(() => bot.whisper(name, message), checkDelivery, "Private schematic start notice could not be sent");
    }
  } else if (typeof bot.chat === "function") {
    processNotice("In-game start notice: attempting public chat; delivery is not verified.");
    checkDelivery();
    await sendNotice(() => bot.chat(message), checkDelivery, "In-game schematic start notice could not be sent");
  } else if (settings.chat_ingame === true) {
    processNotice("In-game start notice unavailable; no chat transport.");
    throw new Error("In-game schematic start notice unavailable");
  } else {
    // Standalone integrations may not have a chat transport or agent settings.
    processNotice("In-game start notice unavailable; no chat transport.");
  }
  checkDelivery();
}
