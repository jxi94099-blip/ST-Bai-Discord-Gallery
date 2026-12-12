import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readdir, stat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { init } from '../server/bai-discord/index.mjs';
import { createCloudConfiguration } from '../cloud-configuration.js';
import { qqShareKeyHash } from '../qq-share-key.js';
import { createBrowserDelivery, connectBrowserDelivery } from '../browser-delivery.js';

const base = '/api/plugins/bai-discord/sync/';
const pack = size => randomBytes(size).toString('base64');
const record = (salt = pack(16)) => ({ v: 1, salt, revision: pack(16), iv: pack(12), data: pack(80) });
const password = 'local-only-test-password';
const storage = () => {
    const map = new Map();
    return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
};
const key = 'bai-discord/browser-v2/alice';
const thread = '333333333333333333', hookId = '555555555555555555', guild = '111111111111111111';
const state = () => ({
    targets: [{ id: 'abc', label: '原始配置', folder: '', threadId: thread, webhookId: hookId, guildId: guild }],
    webhooks: { [hookId]: { id: hookId, token: 'fixture-only-'.repeat(4), channelId: '222222222222222222', guildId: guild } },
    receipts: {},
});
const post = data => ({ method: 'POST', data });

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'gallery-sync-'));
    const routes = new Map();
    let plugin;
    const router = Object.fromEntries(['get', 'post', 'delete'].map(verb => [verb, (url, fn) => routes.set(verb.toUpperCase() + url, fn)]));
    const restart = async () => {
        await plugin?.close();
        plugin = await init(router, { storageDirectory: dir, fetchDiscord: () => assert.fail('Unexpected Discord request') });
    };
    await restart();
    t.after(async () => { await plugin.close(); await rm(dir, { recursive: true, force: true }); });
    const client = (handle, admin = false, session = handle, headers) => async (name, { method = 'GET', data } = {}) => {
        const path = (name.startsWith(base) ? name.slice(base.length) : name).split('?')[0];
        const handler = routes.get(method + '/sync/' + path);
        assert.ok(handler, 'Unexpected path: ' + name);
        const user = handle ? { profile: { handle, admin }, directories: { root: join(dir, 'users', handle), userImages: join(dir, 'images') } } : undefined;
        let status = 200;
        let result;
        const res = {
            status(value) { status = value; return this; },
            set(k, v) { assert.equal(k, 'Cache-Control'); assert.equal(v, 'no-store'); },
            json(body) { result = structuredClone(body); return this; },
        };
        await handler({ user, headers, session: { handle: session }, body: structuredClone(data) }, res);
        if (status >= 400) throw Object.assign(new Error(result.error), { code: result.code, status });
        return result;
    };
    return { dir, client, restart, routes, alice: client('alice'), bob: client('bob'), admin: client('boss', true) };
}

test('vault isolates accounts and has no administrator routes or lock metadata', async t => {
    const { dir, client, alice, bob, admin, restart, routes } = await fixture(t);
    await assert.rejects(client(null)('vault'), { status: 401 });
    assert.deepEqual([...routes.keys()].filter(name => name.includes('/sync/')).sort(),
        ['GET/sync/status', 'GET/sync/vault', 'POST/sync/vault']);
    const switched = client('bob', false, 'bob', { 'x-bai-sync-account': 'alice' });
    await assert.rejects(switched('vault'), { status: 403 });
    await assert.rejects(switched('vault', post({ expected: null, record: record() })), { status: 403 });
    const a = record(), b = record();
    await alice('vault', post({ expected: null, record: a, id: 'bob' }));
    await bob('vault', post({ expected: null, record: b }));
    assert.deepEqual(await alice('status'), { version: 1, exists: true });
    assert.deepEqual(await admin('status'), { version: 1, exists: false });
    await restart();
    assert.deepEqual((await bob('vault')).record, b);
    assert.deepEqual((await alice('vault')).record, a);
    assert.equal((await admin('vault')).record, null);
    const files = await readdir(join(dir, 'sync-vault'));
    assert.equal(files.length, 2);
    for (const file of files) {
        const doc = JSON.parse(await readFile(join(dir, 'sync-vault', file), 'utf8'));
        assert.deepEqual(Object.keys(doc).sort(), ['record', 'v']);
    }
    assert.ok(files.every(file => /^[a-f0-9]{64}\.json$/.test(file)));
    if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'sync-vault', files[0]))).mode & 0o777, 0o600);
});

test('first migration and concurrent updates have one winner; malformed ciphertext never replaces the vault', async t => {
    const { alice } = await fixture(t);
    const winner = async (expected, salt) => {
        const writes = await Promise.allSettled([record(salt), record(salt)].map(r => alice('vault', post({ expected, record: r }))));
        assert.equal(writes.filter(x => x.status === 'fulfilled').length, 1);
        assert.equal(writes.find(x => x.status === 'rejected').reason.status, 409);
        return (await alice('vault')).record;
    };
    const first = await winner(null);
    const current = await winner(first.revision, first.salt);
    for (const data of [{ ...record(current.salt), data: 'abcd' }, { ...record(current.salt), iv: '!' },
        { ...record(current.salt), password }, { ...record(current.salt), v: 2 }]) {
        await assert.rejects(alice('vault', post({ expected: current.revision, record: data })), { status: 400 });
    }
    await assert.rejects(alice('vault', post({ expected: current.revision, record: record() })), { status: 409 });
    assert.deepEqual((await alice('vault')).record, current);
});

// Independent v2.15.1 crypto fixture, not a second write path in the managed app.
async function legacyFile(store) {
    const salt = randomBytes(16), iv = randomBytes(12);
    const material = await crypto.subtle.importKey('raw', Buffer.from(password), 'PBKDF2', false, ['deriveBits']);
    const raw = Buffer.from(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, material, 256));
    const cipher = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const doc = { v: 1, salt: salt.toString('base64'), revision: pack(16), iv: iv.toString('base64') };
    const additionalData = Buffer.from('bai-discord:1:' + doc.salt + ':' + doc.revision);
    doc.data = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, cipher, Buffer.from(JSON.stringify(state())))).toString('base64');
    store.setItem(key + '/sync', JSON.stringify({ key: raw.toString('base64'), salt: doc.salt }));
    return doc;
}

test('an older preview document with a locked flag keeps its ciphertext and is readable only by its own account with the correct passphrase', async t => {
    const { alice, bob, dir, restart } = await fixture(t);
    const paired = storage(), fresh = storage();
    const doc = await legacyFile(paired);
    await alice('vault', post({ expected: null, record: doc }));
    const folder = join(dir, 'sync-vault');
    const file = join(folder, (await readdir(folder))[0]);
    const preview = JSON.stringify({ v: 1, handle: 'alice', record: doc, locked: true, lockRevision: 'legacy' });
    await writeFile(file, preview);
    await restart();
    assert.equal((await bob('vault')).record, null);
    assert.deepEqual(await alice('status'), { version: 1, exists: true });
    const device = store => createBrowserDelivery({
        account: 'alice', storage: store, syncRequest: alice,
        syncFetch: async () => assert.fail('never fall back to an older file'),
    });
    assert.equal((await device(paired).getSettings()).targets[0].label, '原始配置');
    fresh.setItem(key + '/qq-share', qqShareKeyHash);
    const other = device(fresh);
    await assert.rejects(other.connectSync({ password: 'wrong', setup: false }), { code: 'sync-password' });
    assert.equal(await readFile(file, 'utf8'), preview);
    assert.equal((await other.connectSync({ password, setup: false })).targets[0].label, '原始配置');
    await other.setGalleryTheme('light');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(Object.keys(saved).sort(), ['record', 'v']);
    assert.equal(saved.record.salt, doc.salt);
    assert.notEqual(saved.record.revision, doc.revision);
    assert.equal((await device(paired).getSettings()).targets[0].label, '原始配置');
    assert.equal(device(paired).getGalleryTheme(), 'light');
});

test('old device migrates only after authenticated decryption; offline manual sends preserve data and receipts', async t => {
    const { alice } = await fixture(t);
    let offline = false;
    const old = storage(), fresh = storage();
    const legacy = await legacyFile(old);
    let reads = 0, posts = 0;
    const device = store => createBrowserDelivery({
        account: 'alice', storage: store,
        syncRequest: (...args) => { if (offline) throw new TypeError('offline'); return alice(...args); },
        syncFetch: async path => { reads++; assert.match(path, /^\/user\/files\/bai-discord-sync-v1.txt\?/); return Response.json(legacy); },
        fetchGallery: async () => new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64')),
        fetchDiscord: async () => { posts++; return Response.json({ id: '777777777777777777', channel_id: thread }); },
    });
    const phone = device(fresh), pc = device(old);
    fresh.setItem(key + '/qq-share', qqShareKeyHash);
    assert.equal(pc.isFeatureUnlocked(), false); // old pairing must still work
    await assert.rejects(phone.connectSync({ password: 'wrong', setup: false }), { code: 'sync-password' });
    assert.equal((await alice('vault')).record, null);
    assert.equal((await pc.getSettings()).targets[0].label, '原始配置');
    assert.deepEqual((await alice('vault')).record, legacy);
    assert.equal(reads, 2);
    offline = true;
    assert.equal((await pc.getSettings()).syncWarningCode, 'sync-offline');
    assert.equal((await phone.syncStatus()).code, 'sync-offline');
    await assert.rejects(phone.connectSync({ password, setup: false }), { code: 'sync-offline' });
    await assert.rejects(pc.deleteTarget('abc'), { code: 'sync-offline' });
    const image = { targetId: 'abc', threadId: thread, folder: '柏宝绘_测试', fileName: 'image.png' };
    await assert.rejects(pc.send({ ...image, scheduled: true }), { code: 'sync-offline' });
    assert.equal(posts, 0);
    assert.equal((await pc.send(image)).syncDeferred, true);
    assert.equal(posts, 1);
    assert.equal((await pc.send(image)).status, 'duplicate');
    assert.equal(posts, 1);
    offline = false;
    await pc.getSettings();
    assert.equal(old.getItem(key + '/unsynced-receipts'), null);
    assert.equal((await phone.connectSync({ password, setup: false })).targets[0].label, '原始配置');
    assert.equal((await phone.send(image)).status, 'duplicate');
    assert.equal(reads, 2);
    assert.equal(posts, 1);
});

test('installed frontend uses only the private backend even for 403, 404, unsupported or offline servers', async t => {
    const store = storage();
    const original = { SillyTavern: globalThis.SillyTavern, fetch: globalThis.fetch, localStorage: globalThis.localStorage };
    t.after(() => { Object.assign(globalThis, original); });
    globalThis.localStorage = store;
    store.setItem(key + '/qq-share', qqShareKeyHash);
    globalThis.SillyTavern = { getContext: () => ({}) };
    let fileReads = 0;
    globalThis.fetch = async () => { fileReads++; return new Response('', { status: 404 }); };
    for (const [status, code] of [[403,'sync-forbidden'], [404,'sync-unavailable'], [500,'sync-offline'], [0,'sync-offline']]) {
        const calls = [];
        const client = await connectBrowserDelivery(async (url, options) => {
            if (url === '/api/users/me') return { handle: 'alice' };
            calls.push(url);
            assert.equal(options.redirect, 'error');
            throw Object.assign(new Error('fixture'), { status });
        });
        assert.equal((await client.syncStatus()).code, code);
        assert.deepEqual(calls, [base + 'vault']);
    }
    assert.equal(fileReads, 0);
});

test('lost acknowledgement reads back a private revision, never rewrites or falls back after server state loss', async t => {
    const { alice } = await fixture(t);
    let posts = 0, reads = 0, lost = false;
    const client = createCloudConfiguration({
        keyPrefix: key, storage: storage(),
        fetchFile: async () => { reads++; return new Response('', { status: 404 }); },
        request: async (path, opts) => {
            if (lost) return { version: 1, record: null };
            const result = await alice(path, opts);
            if (opts.method === 'POST') { posts++; throw new TypeError('lost response'); }
            return result;
        },
    });
    await client.connect(password, state(), true);
    assert.ok((await client.start()).state.webhooks[hookId]);
    lost = true;
    await assert.rejects(client.start(), { code: 'sync-invalid' });
    assert.equal(posts, 1);
    assert.equal(reads, 1);
});

test('a single QQ grant opens both features while the pairing passphrase remains independent', async t => {
    const { alice } = await fixture(t);
    let offline = false;
    const store = storage();
    const access = 'fixture-access-for-features';
    const requests = [];
    const open = () => createBrowserDelivery({
        account: 'alice', storage: store,
        syncFetch: async () => new Response('', { status: 404 }),
        syncRequest: (name, options) => {
            requests.push(JSON.stringify({ name, options }));
            if (offline) throw new TypeError('offline');
            return alice(name, options);
        },
    });
    const device = open();
    assert.equal(device.isFeatureUnlocked(), false);
    assert.equal(device.isQQShareUnlocked(), false);
    await assert.rejects(device.unlockFeatures('invalid'), { status: 403 });
    await assert.rejects(device.syncStatus(), { code: 'feature-locked' });
    await assert.rejects(device.connectSync({ password, setup: true }), { code: 'feature-locked' });
    await assert.rejects(device.prepareShareFiles([]), { code: 'feature-locked' });
    await assert.rejects(device.takeOverMarkedQueues(), { code: 'feature-locked' });
    assert.deepEqual(requests, []);
    // Stub only the fixture's key verification. Never use a production key.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle, 'digest', (alg, bytes) => new TextDecoder().decode(bytes) === access
        ? Buffer.from(qqShareKeyHash, 'hex') : digest(alg, bytes));
    await device.unlockFeatures(access);
    assert.equal(open().isFeatureUnlocked(), true);
    assert.equal(device.isQQShareUnlocked(), true);
    assert.equal(store.getItem(key + '/qq-share'), qqShareKeyHash);
    assert.equal(device.listSyncProfiles, undefined);
    assert.equal(device.setSyncLock, undefined);
    assert.equal((await device.syncStatus()).exists, false);
    await device.connectSync({ password, setup: true });
    const paired = store.getItem(key + '/sync');
    assert.ok(paired);
    await device.lockFeatures();
    assert.equal(device.isQQShareUnlocked(), false);
    await assert.rejects(open().connectSync({ password, setup: false }), { code: 'feature-locked' });
    assert.equal((await open().getSettings()).syncWarningCode, undefined);
    assert.equal(store.getItem(key + '/sync'), paired);
    // Leave a previously unlocked preference in the offline cache.
    assert.equal((await device.unlockFeatures(access)).localOnly, false);
    offline = true;
    assert.equal((await device.lockFeatures()).localOnly, true);
    assert.equal(device.isQQShareUnlocked(), false);
    assert.equal((await device.unlockQQShare(access)).localOnly, true);
    assert.equal(device.isQQShareUnlocked(), true);
    await assert.rejects(device.connectSync({ password, setup: false }), { code: 'sync-offline' });
    assert.equal((await device.lockFeatures()).localOnly, true);
    assert.equal(device.isFeatureUnlocked(), false);
    await device.disconnectSync();
    assert.equal(device.isSyncPaired(), false);
    assert.equal(device.isFeatureUnlocked(), false);
    assert.ok(requests.every(request => ![access, password, qqShareKeyHash].some(secret => request.includes(secret))));
});

test('sync uses the same feature dialog as QQ and no longer offers admin locking', async () => {
    const file = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
    const html = await file('panel.html');
    const dialog = html.match(/data-dialog="feature-unlock"[\s\S]*?<\/dialog>/)[0];
    assert.match(dialog, /data-action="sync" hidden/);
    assert.match(dialog, /两项功能共用原 QQ 分享密钥/);
    assert.equal(dialog.match(/name="accessKey"/g).length, 1);
    assert.doesNotMatch(html, /list-sync|sync-admin|管理同步口令|重新锁定/);
    assert.match(html, /data-action="reconnect-marked"[^>]*>恢复同步连接/);
    assert.match(dialog, /data-ref="shareUnlockForm"/);
    assert.equal(html.match(/data-action="sync"/g).length, 1);
    assert.match(html, /data-action="backup"/);
    assert.match(html, /data-action="apply-backup" hidden/);
    assert.match(await file('install-server.cjs'), /sync-vault\.mjs/);
});
