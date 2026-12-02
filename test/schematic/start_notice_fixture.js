import settings from "../../src/agent/settings.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

export async function captureStartNotice(bot, run, { chat, recipients = [], enabled = true, muted = false, consoleFailure = false } = {}) {
  const old = { chat: settings.chat_ingame, recipients: settings.only_chat_with };
  const oldRoot = process.env.MINDCRAFT_SCHEMATIC_LOG_ROOT;
  const root = mkdtempSync(path.join(tmpdir(), "mindcraft-notice-test-"));
  process.env.MINDCRAFT_SCHEMATIC_LOG_ROOT = root;
  const log = console.log, warn = console.warn;
  const output = { process: [], console: [], warnings: [], chats: [], whispers: [] };
  settings.chat_ingame = enabled;
  settings.only_chat_with = recipients;
  console.log = (...args) => {
    if (String(args[0]).startsWith("[Schematic]")) {
      if (consoleFailure) throw new Error("private console failure /secret");
      output.console.push(args.join(" "));
    }
  };
  console.warn = (...args) => output.warnings.push(args.join(" "));
  bot.chat = message => { output.chats.push(message); return chat?.(message); };
  bot.whisper = (recipient, message) => { output.whispers.push([recipient, message]); return chat?.(message); };
  if (muted) {
    const { registerSchematicNoticeAgent } = await import("../../src/utils/schematic/start_notice.js");
    registerSchematicNoticeAgent(bot, { shut_up: true });
  }
  try {
    output.result = await run();
    const directory = path.join(root, bot.username ?? "standalone", "logs", "schematic-starts");
    try { output.process = readdirSync(directory).map(file => readFileSync(path.join(directory, file), "utf8").trimEnd()); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return output;
  }
  finally {
    console.log = log; console.warn = warn;
    if (oldRoot === undefined) delete process.env.MINDCRAFT_SCHEMATIC_LOG_ROOT; else process.env.MINDCRAFT_SCHEMATIC_LOG_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
    if (old.chat === undefined) delete settings.chat_ingame; else settings.chat_ingame = old.chat;
    if (old.recipients === undefined) delete settings.only_chat_with; else settings.only_chat_with = old.recipients;
  }
}
