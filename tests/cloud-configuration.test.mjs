import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCloudConfiguration } from '../cloud-configuration.js';
import { createBrowserDelivery } from '../browser-delivery.js';

const password = 'fixture: a unique gallery passphrase';
const path = '/user/files/bai-discord-sync-v1.txt';
const hookId = '555555555555555555';
const token = 'fixture-webhook-token-'.repeat(3);
const guild = '111111111111111111';
const first = '333333333333333333';
const second = '444444444444444444';
const channel = '222222222222222222';
const empty = () => ({ targets: [], webhooks: {}, receipts: {} });

function localStore() {
    const entries = new Map();
    return {
        getItem: key => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
        removeItem: key => entries.delete(key),
    };
}

function sharedAccount() {
    let file = '';
    let offline = false;
    return {
        get file() { return file; },
        goOffline() { offline = true; },
        async fetchFile(url, options) {
            assert.equal(url, path);
            assert.equal(options.credentials, 'same-origin');
            if (offline) throw new TypeError('fixture offline');
            return file ? new Response(file) : new Response('', { status: 404 });
        },
        async request(url, { data }) {
            assert.equal(url, '/api/files/upload');
            assert.equal(data.name, path.split('/').at(-1));
            file = Buffer.from(data.data, 'base64').toString();
            return { path: path.slice(1) };
        },
    };
}

test('old local settings migrate to the same account and a new device can edit them', async () => {
    const cloud = sharedAccount();
    const a = localStore();
    const b = localStore();
    const key = 'bai-discord/browser-v2/test';
    a.setItem(key, JSON.stringify({
        targets: [{ id: 'old-id', label: '电脑已存', guildId: guild, threadId: first, webhookId: hookId, folder: '' }],
        webhooks: { [hookId]: { id: hookId, token, alias: '旧 Webhook', guildId: guild, channelId: channel } },
        receipts: { [first + ':hash']: { messageId: '666666666666666666' } },
    }));
    const device = storage => createBrowserDelivery({ account: 'test', storage, syncRequest: cloud.request, syncFetch: cloud.fetchFile });
    const desktop = device(a);
    const mobile = device(b);
    assert.equal((await desktop.syncStatus()).exists, false);
    assert.equal((await mobile.getSettings()).targets.length, 0);
    assert.equal((await desktop.connectSync({ password, setup: true })).targets[0].id, 'old-id');
    assert.doesNotMatch(cloud.file, new RegExp(token));
    assert.doesNotMatch(cloud.file, /电脑已存|旧 Webhook|unique gallery passphrase/);
    await assert.rejects(mobile.connectSync({ password: 'wrong', setup: false }), { code: 'sync-password' });
    const synced = await mobile.connectSync({ password, setup: false });
    assert.equal(synced.targets[0].label, '电脑已存');
    assert.equal(synced.webhooks[0].alias, '旧 Webhook');
    assert.equal((await device(b).syncStatus()).connected, true);
    await device(b).saveTarget({ label: '手机新建', link: `https://discord.com/channels/${guild}/${second}`, webhookId: hookId });
    assert.equal((await desktop.getSettings()).targets.at(-1).label, '手机新建');
    assert.equal(JSON.parse(a.getItem(key)).receipts[first + ':hash'].messageId, '666666666666666666');
    cloud.goOffline();
    assert.match((await desktop.getSettings()).syncWarning, /无法连接/);
    await assert.rejects(desktop.deleteTarget('old-id'), { code: 'sync-offline' });
    assert.equal((await desktop.disconnectSync()).targets.length, 2);
    assert.equal((await desktop.getSettings()).targets.length, 2);
});

test('an HTTP client decrypts a native WebCrypto vault and stale saves fail visibly', async () => {
    const server = sharedAccount();
    const open = subtle => createCloudConfiguration({
        request: server.request, fetchFile: server.fetchFile, storage: localStore(), keyPrefix: 'fixture', subtle,
    });
    const a = open(globalThis.crypto.subtle);
    const http = open(null);
    await a.connect(password, empty(), true);
    await http.connect(password, empty(), false);
    const first = await a.start();
    const other = await http.start();
    other.state.receipts['fixture:hash'] = { messageId: '777777777777777777' };
    await other.save(other.state);
    assert.deepEqual((await a.start()).state.receipts, other.state.receipts);
    first.state.receipts['fixture:old'] = { pending: true };
    await assert.rejects(first.save(first.state), { code: 'sync-conflict' });
    assert.deepEqual((await http.start()).state.receipts, other.state.receipts);
});
