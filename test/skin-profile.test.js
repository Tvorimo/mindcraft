import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyProfileSkin } from '../src/agent/skin.js';

function commandsFor(skin) {
    const commands = [];
    applyProfileSkin({ chat: (message) => commands.push(message) }, skin);
    return commands;
}

test('historical profile skin names select player skins', () => {
    for (const [path, name] of [['alice.json', 'geysa'], ['andy.json', 'viltrumite']]) {
        const profile = JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
        assert.equal(profile.skin, name);
        assert.deepEqual(commandsFor(profile.skin), [`/skin set player ${name}`]);
    }
});

test('URL skins retain the existing object format', () => {
    assert.deepEqual(commandsFor({ model: 'slim', path: 'https://example.org/skin.png' }),
        ['/skin set URL slim https://example.org/skin.png']);
    assert.deepEqual(commandsFor({ model: 'classic', path: 'https://example.org/skin.png' }),
        ['/skin set URL classic https://example.org/skin.png']);
});

test('missing skins clear and malformed skins do not emit commands', () => {
    for (const skin of [undefined, null, false, '']) {
        assert.deepEqual(commandsFor(skin), ['/skin clear']);
    }
    const warn = console.warn;
    console.warn = () => {};
    try {
        for (const skin of ['@a', 'bad name', 'x'.repeat(17), {}, { model: 'slim' },
            { model: 'other', path: 'https://example.org/skin.png' },
            { model: 'classic', path: 'https://example.org/skin.png\n/other' }, true]) {
            assert.deepEqual(commandsFor(skin), []);
        }
    } finally {
        console.warn = warn;
    }
});
