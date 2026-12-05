import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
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
        assert.match(destination.search, /^\?v=\d+\.\d+\.\d+$/);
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

test('the sharing page lets people select files when the browser drops its opener', async () => {
    const source = readFileSync(new URL('../docs/qq-share/share.js', import.meta.url), 'utf8');
    const nodes = new Map();
    const createNode = () => ({
        hidden: true,
        children: [],
        addEventListener(type, listener) { this[type] = listener; },
        replaceChildren() { this.children = []; },
        append(node) { this.children.push(node); },
    });
    const selected = [];
    const window = createNode();
    window.top = window;
    const photo = new File(['image bytes'], 'gallery.png', { type: 'image/png' });
    const picker = { ...createNode(), files: [photo], click() { this.change(); } };
    nodes.set('#pick-files', picker);
    const querySelector = selector => {
        if (!nodes.has(selector)) nodes.set(selector, createNode());
        return nodes.get(selector);
    };
    runInNewContext(source, {
        window, File, URL, URLSearchParams,
        document: { querySelector, createElement: createNode },
        location: new URL(`https://share.example/qq-share/#origin=http%3A%2F%2Ftavern.example%3A8001&token=${'a'.repeat(32)}`),
        history: { replaceState() {} },
        navigator: { share: async ({ files }) => selected.push(...files), canShare: () => true },
    });
    try {
        assert.match(querySelector('#status').textContent, /断开/);
        assert.equal(querySelector('#choose').hidden, false);
        assert.equal(querySelector('#share').hidden, true);
        querySelector('#choose').click();
        assert.equal(querySelector('#share').hidden, false);
        assert.deepEqual(selected, []);
        await querySelector('#share').click();
        assert.deepEqual(selected, [photo]);
        picker.files = [new File(['other bytes'], 'invalid.txt', { type: 'text/plain' })];
        picker.change();
        assert.match(querySelector('#status').textContent, /请选择 1–10 张/);
        assert.equal(querySelector('#files').children[0].children[0].download, 'gallery.png');
    } finally {
        window.pagehide({ persisted: false });
    }
});
