import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openQQSharePage } from '../qq-share-bridge.js';

test('only the opened HTTPS window can receive prepared images, and closing cancels the transfer', async t => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const window = new EventTarget();
    const sent = [];
    const page = { postMessage: (data, origin) => sent.push({ data, origin }) };
    let destination;
    window.open = url => { destination = new URL(url); return page; };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('http://tavern.example:8001/') });
    t.after(() => {
        for (const [name, previous] of [['window', previousWindow], ['location', previousLocation]]) {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        }
    });
    const files = [new File(['fixture'], 'a.png', { type: 'image/png' })];
    const deliver = (type, { origin = destination.origin, source = page, token = new URLSearchParams(destination.hash.slice(1)).get('token') } = {}) => {
        window.dispatchEvent(Object.assign(new Event('message'), { source, origin, data: { channel: 'bai-discord-qq-share', token, type } }));
    };
    const controller = new AbortController();
    const opened = openQQSharePage(files, controller.signal);
    try {
        assert.equal(destination.protocol, 'https:');
        assert.equal(destination.search, '');
        assert.equal(new URLSearchParams(destination.hash.slice(1)).get('origin'), 'http://tavern.example:8001');
        deliver('ready', { origin: 'https://wrong.example' });
        deliver('ready', { source: {} });
        deliver('ready', { token: 'wrong' });
        assert.equal(sent.length, 0);
        deliver('ready');
        deliver('ready');
        assert.equal(sent.length, 1);
        assert.equal(sent[0].origin, destination.origin);
        assert.deepEqual(sent[0].data.files, files);
        deliver('received');
        await opened;
    } finally {
        opened.catch(() => {});
        controller.abort();
    }

    const canceled = new AbortController();
    const request = openQQSharePage(files, canceled.signal);
    canceled.abort();
    await assert.rejects(request, { name: 'AbortError' });
    deliver('ready');
    assert.equal(sent.length, 1);
});
