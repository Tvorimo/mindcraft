// Offline native protocol fixture: signatures are verified by minecraft-protocol,
// and authority is obtained only through the ordinary Mineflayer event chain.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { trackAuthenticatedChatConnection } from '../../src/utils/authenticated_chat.js';

const require = createRequire(import.meta.url);
const protocolChat = require('minecraft-protocol/src/client/chat.js');
const mineflayerChat = require('mineflayer/lib/plugins/chat.js');
const { concat } = require('minecraft-protocol/src/transforms/binaryStream.js');
const nbt = require('prismarine-nbt');
const data = require('minecraft-data')('1.21.4');
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sender = '11111111-1111-4111-8111-111111111111';
const botId = '22222222-2222-4222-8222-222222222222';
const session = '33333333-3333-4333-8333-333333333333';

export async function attachSignedChat(agent, playerName) {
    const client = Object.assign(new EventEmitter(), {
        state: 'play', version: '1.21.4', uuid: botId, username: agent.name,
        socket: { destroyed: false }, cipher: {}, decipher: {}, write() {}, chat() {},
        session: { selectedProfile: { id: botId.replaceAll('-', ''), name: agent.name } },
        serverFeatures: { enforcesSecureChat: true },
    });
    const bot = agent.bot = Object.assign(new EventEmitter(), agent.bot, {
        _client: client, supportFeature: data.supportFeature, autoEat: {},
        registry: { ...data, chatFormattingById: {
            1: { name: 'minecraft:chat', formatString: '<%s> %s', parameters: ['sender', 'content'] },
        } },
        players: { [playerName]: { username: playerName, uuid: sender } },
        uuidToUsername: { [sender]: playerName }, game: { dimension: 'overworld' },
    });
    trackAuthenticatedChatConnection(bot, 'microsoft');
    client.emit('encryption_begin', { shouldAuthenticate: true });
    client.emit('login', { enforcesSecureChat: true });
    protocolChat(client, {});
    mineflayerChat(bot, {});
    client.emit('player_info', { data: [{ uuid: sender, chatSession: { uuid: session,
        publicKey: { keyBytes: keys.publicKey.export({ type: 'spki', format: 'der' }) } } }] });
    await agent._setupEventHandlers(null, null);
    let delivery, index = 0;
    const handler = bot.listeners('chat').at(-1);
    bot.removeListener('chat', handler);
    bot.on('chat', (...args) => { delivery = handler(...args); return delivery; });
    return async (text, source = playerName) => {
        client.username = agent.name;
        client.session.selectedProfile.name = agent.name;
        bot.players = { [source]: { username: source, uuid: sender } };
        bot.uuidToUsername = { [sender]: source };
        const timestamp = BigInt(Date.now()), salt = BigInt(index + 1);
        const bytes = concat('i32', 1, 'UUID', sender, 'UUID', session, 'i32', index,
            'i64', salt, 'i64', timestamp / 1000n, 'i32', Buffer.byteLength(text), 'pstring', text, 'i32', 0);
        let verified;
        client.once('playerChat', event => { verified = event.verified; });
        delivery = null;
        client.emit('player_chat', { senderUuid: sender, plainMessage: text, type: 1,
            networkName: nbt.comp({ text: nbt.string(source) }),
            signature: sign('RSA-SHA256', bytes, keys.privateKey), index: index++, previousMessages: [], salt, timestamp });
        await delivery;
        assert.equal(verified, true, 'the installed protocol verified the signed fixture packet');
    };
}
