import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCloudConfiguration } from '../cloud-configuration.js';
import { createBrowserDelivery, galleryThemeKey } from '../browser-delivery.js';
import { qqShareKeyHash } from '../qq-share-key.js';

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
    // These sync fixtures represent users who already unlocked QQ sharing.
    const entries = new Map([['bai-discord/browser-v2/test/qq-share', qqShareKeyHash]]);
    return {
        getItem: key => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
        removeItem: key => entries.delete(key),
    };
}

function sharedAccount() {
    let file = '';
    let offline = false;
    let invalid = '';
    return {
        get file() { return file; },
        goOffline() { offline = true; },
        malformedResponses(mode = '') { invalid = mode; },
        async fetchFile(url, options) {
            assert.equal(url.split('?')[0], path);
            assert.equal(options.credentials, 'same-origin');
            if (offline) throw new TypeError('fixture offline');
            return new Response('', { status: 404 }); // No v2.15.1 file in this fixture.
        },
        async request(url, { method, data }) {
            assert.equal(url.split('?')[0], '/api/plugins/bai-discord/sync/vault');
            if (offline) throw new TypeError('fixture offline');
            if (invalid && (invalid === 'all' || !url.includes('?'))) return { version: 0 };
            const record = file ? JSON.parse(file) : null;
            if (method === 'GET') return { version: 1, record };
            assert.equal(method, 'POST');
            if ((record?.revision ?? null) !== data.expected) throw Object.assign(new Error('fixture stale'), { status: 409 });
            file = JSON.stringify(data.record);
            return { version: 1, revision: data.record.revision };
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

test('an already paired old address restores all portable settings and queues at a new address', async t => {
    const cloud = sharedAccount();
    const oldStorage = localStore();
    const newStorage = localStore();
    const key = 'bai-discord/browser-v2/test';
    const title = '原来的待发角色';
    const image = { src: '/user/images/test/pending.png', folder: 'test', fileName: 'pending.png', role: title };
    const queue = {
        targetId: 'fixture-post', threadId: first, enabled: true, images: [image],
        rules: [{ role: title, source: 'all', seen: [image.src], deleteAfterSend: true }],
    };
    const oldSync = createCloudConfiguration({ keyPrefix: key, storage: oldStorage, request: cloud.request, fetchFile: cloud.fetchFile });
    await oldSync.connect(password, { ...empty(), targets: [{ id: 'synced-post', guildId: guild, threadId: first }] }, true);
    oldStorage.setItem(galleryThemeKey, 'light');
    oldStorage.setItem(key + '/network', 'vps');
    oldStorage.setItem(key + '/qq-share', qqShareKeyHash);
    oldStorage.setItem(key + '/marked-queues', JSON.stringify({ queues: [queue], excluded: ['/user/images/test/skip.png'] }));
    const device = storage => createBrowserDelivery({ account: 'test', storage, syncRequest: cloud.request, syncFetch: cloud.fetchFile });
    const old = device(oldStorage);
    const fresh = device(newStorage);
    await old.getSettings();
    assert.doesNotMatch(cloud.file, /原来的待发角色|pending\.png|skip\.png/);
    assert.equal(cloud.file.includes(qqShareKeyHash), false);
    await fresh.connectSync({ password, setup: false });
    assert.equal(fresh.getGalleryTheme(), 'light');
    assert.equal(fresh.getNetworkMode(), 'vps');
    assert.equal(fresh.isQQShareUnlocked(), true);
    assert.deepEqual(fresh.readMarkedQueues(), [{ ...queue, targetId: 'synced-post' }]);
    assert.deepEqual([...fresh.readMarkedExclusions()], ['/user/images/test/skip.png']);
    assert.equal(fresh.canRunMarkedQueues(), false);
    await fresh.withMarkedQueues(() => assert.fail('only the selected device may run automatically'), { automatic: true });

    await fresh.takeOverMarkedQueues();
    await old.withMarkedQueues(() => assert.fail('the previous device should stop'), { automatic: true });
    await assert.rejects(old.send({ scheduled: true, targetId: 'fixture-post', threadId: first }), { code: 'sync-queue-owner' });
    await fresh.withMarkedQueues(async (queues, save, excluded) => {
        queues[0].images = [];
        excluded.add(image.src);
        await save(queues);
    }, { automatic: true });
    await fresh.setGalleryTheme('white');
    await fresh.setNetworkMode('browser');
    await fresh.lockQQShare();
    await old.getSettings();
    assert.equal(old.getGalleryTheme(), 'white');
    assert.equal(old.getNetworkMode(), 'browser');
    assert.equal(old.isQQShareUnlocked(), false);
    assert.deepEqual(old.readMarkedQueues()[0].images, []);
    assert.equal(old.readMarkedExclusions().has(image.src), true);

    await fresh.disconnectSync();
    assert.equal(fresh.readMarkedQueues()[0].enabled, false);
    await old.getSettings();
    assert.equal(old.readMarkedQueues()[0].enabled, true);
    await assert.rejects(old.takeOverMarkedQueues(), { code: 'feature-locked' });
    oldStorage.setItem(key + '/qq-share', qqShareKeyHash);
    // The encrypted grant has also been re-locked by the other device.
    await assert.rejects(old.takeOverMarkedQueues(), { code: 'feature-locked' });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const mock = t.mock.method(crypto.subtle, 'digest', (alg, bytes) => new TextDecoder().decode(bytes) === 'fixture-access'
        ? Buffer.from(qqShareKeyHash, 'hex') : digest(alg, bytes));
    await old.unlockFeatures('fixture-access');
    mock.mock.restore();
    await old.takeOverMarkedQueues();
    await old.withMarkedQueues(async (queues, save, excluded, protectedPaths) => {
        excluded.delete(image.src);
        protectedPaths.add(image.src);
        await save(queues);
    });
    assert.equal(await old.mayDeleteMarkedImage(image.src), false);
    assert.equal(await old.mayDeleteImage(image.src), false);
    const other = device(localStore());
    await other.connectSync({ password, setup: false });
    assert.equal(other.readProtectedImages().has(image.src), true);
    await other.withMarkedQueues(async (queues, save, excluded, protectedPaths) => {
        protectedPaths.delete(image.src);
        await save(queues);
    });
    assert.equal(await old.mayDeleteImage(image.src), true);
    assert.equal(await old.mayDeleteMarkedImage(image.src), true);
    cloud.goOffline();
    await assert.rejects(old.send({ scheduled: true, targetId: 'fixture-post', threadId: first }), { code: 'sync-offline' });
});

test('a stale marked queue edit cannot replace a concurrent edit on another address', async () => {
    const cloud = sharedAccount();
    const device = () => createBrowserDelivery({ account: 'test', storage: localStore(), syncRequest: cloud.request, syncFetch: cloud.fetchFile, locks: null });
    const a = device();
    const b = device();
    await a.connectSync({ password, setup: true });
    await b.connectSync({ password, setup: false });
    await a.withMarkedQueues(async (queues, save) => {
        await b.withMarkedQueues(async (current, commit, excluded) => {
            excluded.add('skip');
            await commit(current);
        });
        await assert.rejects(save(queues), { code: 'sync-queue-conflict' });
    });
    assert.deepEqual([...a.readMarkedExclusions()], ['skip']);
});

test('marked queue settings recover through an uncached read and confirm a dropped save response without writing twice', async () => {
    const cloud = sharedAccount();
    const storage = localStore();
    let intermittent = false;
    let dropSaveResponse = false;
    let saves = 0;
    const desktop = createBrowserDelivery({
        account: 'test', storage, locks: null,
        async syncRequest(url, options) {
            if (options.method === 'GET') {
                if (intermittent && !url.includes('?')) throw new DOMException('fixture timed out', 'TimeoutError');
                return cloud.request(url, options);
            }
            saves++;
            const result = await cloud.request(url, options);
            if (dropSaveResponse) throw new TypeError('fixture response lost after save');
            return result;
        },
        syncFetch: cloud.fetchFile,
    });
    await desktop.connectSync({ password, setup: true });
    const mobile = createBrowserDelivery({ account: 'test', storage: localStore(), syncRequest: cloud.request, syncFetch: cloud.fetchFile });
    await mobile.connectSync({ password, setup: false });
    intermittent = true;
    dropSaveResponse = true;
    assert.equal((await desktop.syncStatus()).connected, true);
    await desktop.withMarkedQueues(async (queues, save) => {
        queues.push({ targetId: '@by-role', threadId: '@by-role', enabled: true, images: [], rules: [] });
        await save(queues);
    });
    assert.equal(saves, 2);
    await mobile.getSettings();
    assert.equal(mobile.readMarkedQueues()[0].enabled, true);
    const paired = desktop.isSyncPaired();
    cloud.goOffline();
    await assert.rejects(desktop.withMarkedQueues(() => assert.fail('offline edits must leave the existing queue alone')), { code: 'sync-offline' });
    assert.equal(desktop.isSyncPaired(), paired);
    assert.equal(desktop.readMarkedQueues()[0].enabled, true);
});

test('local reset clears corrupt browser data and disconnects only this device from the cloud', async () => {
    const cloud = sharedAccount();
    const storage = localStore();
    const other = localStore();
    const legacyAccount = 'ab'.repeat(16);
    const key = 'bai-discord/browser-v2/test';
    const legacyKey = 'bai-discord/browser-v2/' + legacyAccount;
    const unrelated = 'bai-discord/browser-v2/other-account';
    const target = { id: 'existing', label: '已存帖子', guildId: guild, threadId: first, webhookId: hookId, folder: '' };
    storage.setItem(key, JSON.stringify({ ...empty(), targets: [target], webhooks: {
        [hookId]: { id: hookId, token, alias: '已存 Webhook', guildId: guild, channelId: channel },
    } }));
    storage.setItem(key + '/network', 'vps');
    const connect = store => createBrowserDelivery({ account: 'test', legacyAccount, storage: store, syncRequest: cloud.request, syncFetch: cloud.fetchFile });
    const delivery = connect(storage);
    const secondDevice = connect(other);
    await delivery.connectSync({ password, setup: true });
    await secondDevice.connectSync({ password, setup: false });
    const remote = cloud.file;
    storage.setItem(galleryThemeKey, 'white');
    storage.setItem(unrelated, 'untouched');
    storage.setItem('SillyTavern-unrelated-preference', 'untouched');
    for (const suffix of ['', '/marked-queues', '/unsynced-receipts']) storage.setItem(key + suffix, 'malformed');
    for (const suffix of ['', '/marked-queues', '/unsynced-receipts', '/network', '/sync']) storage.setItem(legacyKey + suffix, 'old');

    assert.deepEqual(await delivery.resetLocalData(), { targets: [], webhooks: [] });
    assert.equal(delivery.getNetworkMode(), 'browser');
    assert.deepEqual(delivery.readMarkedQueues(), []);
    for (const suffix of ['', '/sync', '/marked-queues', '/unsynced-receipts']) assert.equal(storage.getItem(key + suffix), null);
    for (const suffix of ['', '/sync', '/marked-queues', '/unsynced-receipts', '/network']) assert.equal(storage.getItem(legacyKey + suffix), null);
    assert.equal(storage.getItem(galleryThemeKey), null);
    assert.equal(storage.getItem(unrelated), 'untouched');
    assert.equal(storage.getItem('SillyTavern-unrelated-preference'), 'untouched');
    assert.equal(cloud.file, remote);
    assert.deepEqual((await secondDevice.getSettings()).targets, [target]);
    assert.deepEqual(await connect(storage).getSettings(), { targets: [], webhooks: [] });
    await assert.rejects(delivery.syncStatus(), { code: 'feature-locked' });
    storage.setItem(key + '/qq-share', qqShareKeyHash);
    const status = await delivery.syncStatus();
    assert.equal(status.exists, true);
    assert.equal(status.connected, false);
    assert.deepEqual((await delivery.connectSync({ password, setup: false })).targets, [target]);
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

test('a paired tablet keeps sending through a malformed sync response and later merges receipts', async () => {
    const cloud = sharedAccount();
    const a = localStore();
    const b = localStore();
    const key = 'bai-discord/browser-v2/test';
    const secretName = '要保留的电脑配置';
    const image = { src: 'fixture.png', folder: '柏宝绘_测试', fileName: 'fixture.png' };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    let posts = 0;
    const open = storage => createBrowserDelivery({
        account: 'test', storage, syncRequest: cloud.request, syncFetch: cloud.fetchFile, fetchGallery: async () => new Response(png),
        async fetchDiscord(url, options) {
            assert.equal(options.method, 'POST');
            assert.equal(new URL(url).searchParams.get('thread_id'), first);
            posts++;
            return Response.json({ id: '666666666666666666', channel_id: first });
        },
    });
    a.setItem(key, JSON.stringify({
        ...empty(),
        targets: [{ id: 'original-id', label: secretName, guildId: guild, threadId: first, webhookId: hookId, folder: '' }],
        webhooks: { [hookId]: { id: hookId, token, alias: '旧 Webhook', guildId: guild, channelId: channel } },
    }));
    const desktop = open(a);
    const tablet = open(b);
    await desktop.connectSync({ password, setup: true });
    await tablet.connectSync({ password, setup: false });

    cloud.malformedResponses('cache');
    assert.equal((await tablet.getSettings()).targets[0].label, secretName);
    assert.equal((await tablet.getSettings()).syncWarning, undefined);
    cloud.malformedResponses('all');
    const previousVault = cloud.file;
    const params = { targetId: 'original-id', threadId: first };
    const firstSend = await tablet.send({ ...params, ...image });
    assert.equal(firstSend.status, 'sent');
    assert.equal(firstSend.syncDeferred, true);
    assert.equal(cloud.file, previousVault);
    assert.equal((await open(b).sendBatch({ ...params, images: [image] })).results[0].status, 'duplicate');
    assert.equal(posts, 1);
    await assert.rejects(tablet.deleteTarget('original-id'), { code: 'sync-invalid' });
    await assert.rejects(tablet.send({ ...params, ...image, targetId: 'other' }), { code: 'sync-cache-unavailable' });

    cloud.malformedResponses();
    await desktop.saveTarget({ label: '电脑新写入的帖子', link: `https://discord.com/channels/${guild}/${second}`, webhookId: hookId });
    assert.equal((await tablet.getSettings()).targets.length, 2);
    assert.equal(b.getItem(key + '/unsynced-receipts'), null);
    const desktopSettings = await desktop.getSettings();
    assert.equal(desktopSettings.targets[1].label, '电脑新写入的帖子');
    const found = await desktop.findUploaded([{ image, target: desktopSettings.targets[0] }]);
    assert.deepEqual([...found.uploaded], [image.src]);
    assert.equal(posts, 1);
});

test('Discord success stays confirmed if saving the shared receipt fails after sending', async () => {
    const cloud = sharedAccount();
    const storage = localStore();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    const messageId = '666666666666666666';
    const key = 'bai-discord/browser-v2/test';
    let posts = 0;
    const open = () => createBrowserDelivery({
        account: 'test', storage, syncRequest: cloud.request, syncFetch: cloud.fetchFile, fetchGallery: async () => new Response(png),
        async fetchDiscord() {
            posts++;
            cloud.malformedResponses('all');
            return Response.json({ id: messageId, channel_id: first });
        },
    });
    storage.setItem(key, JSON.stringify({
        ...empty(),
        targets: [{ id: 'post', label: '帖子', guildId: guild, threadId: first, webhookId: hookId, folder: '' }],
        webhooks: { [hookId]: { id: hookId, token, guildId: guild, channelId: channel } },
    }));
    const client = open();
    await client.connectSync({ password, setup: true });
    const body = { folder: '柏宝绘_测试', fileName: 'image.png', targetId: 'post', threadId: first };
    const result = await client.send(body);
    assert.equal(result.status, 'sent');
    assert.equal(result.link, `https://discord.com/channels/${guild}/${first}/${messageId}`);
    assert.equal(result.syncDeferred, true);
    assert.equal((await open().send(body)).status, 'duplicate');
    cloud.malformedResponses();
    await open().getSettings();
    assert.equal(storage.getItem(key + '/unsynced-receipts'), null);
    assert.equal((await open().send(body)).status, 'duplicate');
    assert.equal(posts, 1);
});

test('an upload survives sync failure between loading the profile and saving its pending receipt', async () => {
    const cloud = sharedAccount();
    const tabletStorage = localStore();
    const desktopStorage = localStore();
    const key = 'bai-discord/browser-v2/test';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    let readsBeforeFailure = Infinity;
    let posts = 0;
    const open = storage => createBrowserDelivery({
        account: 'test', storage, syncFetch: cloud.fetchFile, fetchGallery: async () => new Response(png),
        async syncRequest(url, options) {
            if (readsBeforeFailure-- <= 0) return { version: 0 };
            return cloud.request(url, options);
        },
        async fetchDiscord() {
            posts++;
            return Response.json({ id: '666666666666666666', channel_id: first });
        },
    });
    tabletStorage.setItem(key, JSON.stringify({
        ...empty(),
        targets: [{ id: 'post', label: '帖子', guildId: guild, threadId: first, webhookId: hookId, folder: '' }],
        webhooks: { [hookId]: { id: hookId, token, guildId: guild, channelId: channel } },
    }));
    const tablet = open(tabletStorage);
    const desktop = open(desktopStorage);
    await tablet.connectSync({ password, setup: true });
    await desktop.connectSync({ password, setup: false });
    readsBeforeFailure = 1;
    const body = { folder: '柏宝绘_测试', fileName: 'image.png', targetId: 'post', threadId: first };
    const result = await tablet.send(body);
    assert.equal(result.status, 'sent');
    assert.equal(result.syncDeferred, true);
    readsBeforeFailure = Infinity;
    await tablet.getSettings();
    assert.equal((await desktop.send(body)).status, 'duplicate');
    assert.equal(posts, 1);
});
