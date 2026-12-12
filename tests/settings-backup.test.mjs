import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserDelivery, galleryThemeKey as theme } from '../browser-delivery.js';
import { markedDestination, roleDistributionTarget } from '../marked-queues.js';
import { sealBackup, openBackup, maxBackupBytes } from '../cloud-configuration.js';

const key = 'bai-discord/browser-v2/test';
const password = 'separate-secret-for-fixture';
const hook = '111111111111111111';
const guild = '222222222222222222';
const thread = '333333333333333333';
const token = 'fixture-webhook-token-'.repeat(3);
const portable = () => ({
    targets: [{ id: 'original', label: '私人帖子', guildId: guild, threadId: thread, webhookId: hook, folder: '柏宝绘_角色', roleNames: ['角色'] }],
    webhooks: { [hook]: { id: hook, token, name: '配套', alias: '论坛', guildId: guild, channelId: '444444444444444444' } },
    theme: 'light',
});
function fixture({ account = 'test', checkAccount, map = new Map() } = {}) {
    let failKey;
    const storage = {
        getItem: name => map.get(name) ?? null,
        setItem(name, value) {
            if (name === failKey) throw new Error('quota exceeded');
            map.set(name, value);
        },
        removeItem: name => map.delete(name),
    };
    const client = createBrowserDelivery({
        account, storage, locks: null, checkAccount,
        fetchDiscord: async () => assert.fail('opening settings must not send to Discord'),
        fetchGallery: async () => assert.fail('restoring settings must not fetch pictures'),
    });
    return { client, map, fail: name => { failKey = name; } };
}
function seed(map) {
    const { targets, webhooks } = portable();
    targets[0].other = 'not-portable';
    webhooks[hook].admin = true;
    map.set(key, JSON.stringify({ targets, webhooks, receipts: { old: 'private' }, pendingPosts: { private: true },
        preferences: { qqShare: 'private', network: 'vps' }, marked: { queues: [{ enabled: true }] },
        deleteProtection: ['private'] }));
    map.set(theme, 'light');
    for (const name of ['/sync', '/queue-device', '/qq-share', '/unsynced-receipts']) map.set(key + name, 'private');
}
test('encrypted local snapshot and downloaded file are account-scoped, different ciphertext and include only portable settings', async () => {
    const { client, map } = fixture();
    seed(map);
    const snapshot = await client.saveSettingsBackup(password);
    assert.equal(client.hasSavedBackup(), true);
    assert.equal(fixture({ account: 'other', map }).client.hasSavedBackup(), false);
    const exported = await client.exportSettingsBackup(password);
    assert.notEqual(exported, snapshot);
    assert.equal(map.get(key + '/settings-backup'), snapshot);
    for (const encrypted of [snapshot, exported]) {
        assert.doesNotMatch(encrypted, /私人帖子|角色|fixture-webhook|private|separate-secret|not-portable|qqShare|pendingPosts|webhooks/);
        assert.deepEqual(await openBackup(encrypted, password), portable());
    }
    await assert.rejects(client.saveSettingsBackup('short'), { code: 'backup-password' });
    assert.equal(map.get(key + '/settings-backup'), snapshot);
    await client.resetLocalData();
    assert.equal(client.hasSavedBackup(), false);
});

test('preview is non-mutating and non-secret; confirmed restore preserves receipts, pending operations, queue state, owner and permissions', async () => {
    const { client, map } = fixture();
    const payload = await sealBackup(portable(), password);
    const current = { targets: [], webhooks: {}, receipts: { existing: { messageId: thread } }, pendingPosts: { earlier: true },
        preferences: { theme: 'dark', qqShare: 'do-not-touch' }, deleteProtection: ['existing.png'] };
    map.set(key, JSON.stringify(current));
    map.set(theme, 'dark');
    const remaining = new Map([
        [key + '/unsynced-receipts', '{"existing":{"pending":true}}'],
        [key + '/marked-queues', '{"queues":[{"enabled":false,"images":[],"rules":[]}],"excluded":["skip.png"],"protected":["keep.png"]}'],
        [key + '/queue-device', 'old-lease'], [key + '/qq-share', 'preserved'], [key + '/network', 'browser'],
        [key + '-other', 'other-user-config'],
    ]);
    for (const [k, v] of remaining) map.set(k, v);
    const before = new Map(map);
    const preview = await client.previewSettingsBackup(payload, password);
    assert.deepEqual(before, map);
    assert.equal(preview.targets, 1);
    assert.equal(preview.roles, 1);
    assert.equal(preview.webhooks, 1);
    assert.doesNotMatch(JSON.stringify(preview), /token|原始|私人帖子|fixture-webhook|111111/);
    await preview.apply();
    await assert.rejects(preview.apply(), /已经使用过/);
    const updated = JSON.parse(map.get(key));
    assert.deepEqual(updated, { ...current, targets: portable().targets, webhooks: portable().webhooks,
        preferences: { ...current.preferences, theme: 'light' } });
    assert.equal(map.get(theme), 'light');
    for (const [k, v] of remaining) assert.equal(map.get(k), v);
    assert.doesNotMatch(JSON.stringify(await client.getSettings()), /fixture-webhook-token/);
    await client.saveSettingsBackup(password);
    map.set(theme, 'white');
    const local = await client.previewSettingsBackup(null, password);
    await local.apply();
    assert.equal(map.get(theme), 'light');
});

test('rejected decrypt, malformed or oversized file, missing hook and injected unlock or queue fields never mutate the current settings', async () => {
    const { client, map } = fixture();
    const data = portable();
    map.set(theme, 'white');
    const before = new Map(map);
    const file = await sealBackup(data, password);
    const edited = JSON.parse(file);
    edited.data = (edited.data.startsWith('A') ? 'B' : 'A') + edited.data.slice(1);
    await assert.rejects(client.previewSettingsBackup(JSON.stringify(edited), password), { code: 'backup-decrypt' });
    await assert.rejects(client.previewSettingsBackup(file, 'incorrect-password'), { code: 'backup-decrypt' });
    await assert.rejects(client.previewSettingsBackup('x'.repeat(maxBackupBytes + 1), password), { code: 'backup-size' });
    for (const malformed of ['', '{}', '{"type":"bai-discord-settings","version":2}', 'null', '{"v":1}']) {
        await assert.rejects(client.previewSettingsBackup(malformed, password), { code: 'backup-invalid' });
    }
    const first = data.targets[0];
    for (const bad of [
        { ...data, webhooks: {} },
        { ...data, targets: [{ ...first, guildId: thread }] },
        { ...data, targets: [{ ...first, folder: '../bad' }] },
        { ...data, targets: [{ ...first, roleNames: ['x', 'x'] }] },
        { ...data, targets: [{ ...first, roleNames: ['x', 2] }] },
        { ...data, targets: Array(51).fill(first) },
        { ...data, webhooks: { [hook]: { ...data.webhooks[hook], token: 'bad/url' } } },
        { ...data, theme: 'xxx' },
        { ...data, qqShare: true }, { ...data, marked: { enabled: true } },
        { ...data, ['__proto__']: { admin: true } }, { ...data, targets: [{ ...first, admin: true }] },
    ]) await assert.rejects(client.previewSettingsBackup(await sealBackup(bad, password), password), { code: 'backup-invalid' });
    assert.deepEqual(map, before);
    assert.equal({}.admin, undefined);
});

test('stale tab, login change, sync, server mode and active queue guards prevent unsafe restores', async () => {
    let changed = false;
    const { client, map } = fixture({ checkAccount: async () => { if (changed) throw new Error('login changed'); } });
    const file = await sealBackup(portable(), password);
    for (const [suffix, value] of [['/sync', 'paired'], ['/network', 'managed'], ['/network', 'vps'],
        ['/marked-queues', '[{"enabled":true}]'], ['/marked-queues', '[{"cleanup":["old.png"]}]']]) {
        map.set(key + suffix, value);
        await assert.rejects(client.previewSettingsBackup(file, password));
        map.delete(key + suffix);
    }
    const preview = await client.previewSettingsBackup(file, password);
    changed = true;
    await assert.rejects(preview.apply(), /login changed/);
    changed = false;
    map.set(key + '/unsynced-receipts', '{"new":{"pending":true}}');
    await assert.rejects(preview.apply(), /变化/);
    assert.equal(map.has(key), false);
    assert.equal(map.has(theme), false);
});

test('quota failure rolls back theme and retains the previous backup and settings', async () => {
    const { client, map, fail } = fixture();
    map.set(theme, 'dark');
    map.set(key, JSON.stringify({ targets: [], webhooks: {}, receipts: { previous: true } }));
    await client.saveSettingsBackup(password);
    const before = new Map(map);
    fail(key + '/settings-backup');
    await assert.rejects(client.saveSettingsBackup(password), /空间不足/);
    assert.deepEqual(map, before);
    const preview = await client.previewSettingsBackup(await sealBackup(portable(), password), password);
    fail(key);
    await assert.rejects(preview.apply(), /原有帖子/);
    assert.deepEqual(map, before);
});

test('native encryption and the HTTP fallback can read each other’s backups', async () => {
    const data = portable();
    assert.deepEqual(await openBackup(await sealBackup(data, password), password, null), data);
    assert.deepEqual(await openBackup(await sealBackup(data, password, null), password), data);
});

test('later local edits cannot reactivate an old cloud queue or QQ grant after import', async () => {
    const { client, map } = fixture();
    const { targets, webhooks } = portable();
    const queue = { targetId: 'original', threadId: thread, enabled: true, images: [], rules: [] };
    map.set(key, JSON.stringify({ targets, webhooks, receipts: {}, preferences: { network: 'vps', qqShare: 'old' },
        marked: { queues: [queue], excluded: [], owner: 'old-device' } }));
    map.set(key + '/marked-queues', JSON.stringify([{ ...queue, enabled: false }]));
    map.set(key + '/qq-share', 'local');
    const preview = await client.previewSettingsBackup(await sealBackup(portable(), password), password);
    await preview.apply();
    await client.setRoleTarget({ role: 'new-role', targetId: 'original' });
    assert.equal(client.readMarkedQueues()[0].enabled, false);
    assert.equal(client.getNetworkMode(), 'browser');
    assert.equal(map.get(key + '/qq-share'), 'local');
});

test('preview rejects changed destinations in paused role queues, including newly bound images; pinned routes remain safe', async () => {
    const { client, map } = fixture();
    const original = portable();
    original.targets[0].roleNames = ['R'];
    original.targets.push({ ...original.targets[0], id: 'second', threadId: '666666666666666666',
        folder: 'other', roleNames: ['S'] });
    const next = structuredClone(original);
    next.targets[0].roleNames = ['S'];
    next.targets[1].roleNames = ['R', 'new'];
    const file = await sealBackup(next, password);
    const image = { src: '/user/images/R/1.png', role: 'R', folder: 'R', source: 'starmap' };
    const setQueue = (image, target = roleDistributionTarget) => map.set(key + '/marked-queues',
        JSON.stringify([{ enabled: false, targetId: target.id, threadId: target.threadId, rules: [], images: [image] }]));
    map.set(key, JSON.stringify({ ...original, receipts: {} }));
    assert.equal(markedDestination(original.targets, image).id, 'original');
    assert.equal(markedDestination(next.targets, image).id, 'second');
    for (const pending of [image, { ...image, role: 'new' }]) {
        setQueue(pending);
        const before = new Map(map);
        await assert.rejects(client.previewSettingsBackup(file, password), /队列的投递目标/);
        assert.deepEqual(map, before);
    }
    const pinned = { ...image, markedRoute: { id: 'original', threadId: thread } };
    setQueue(pinned);
    const preview = await client.previewSettingsBackup(file, password);
    setQueue(image);
    await assert.rejects(preview.apply(), /变化/);
    setQueue(pinned);
    await (await client.previewSettingsBackup(file, password)).apply();
    assert.equal(markedDestination(JSON.parse(map.get(key)).targets, pinned).id, 'original');
    setQueue(image, original.targets[0]);
    next.targets.shift();
    await assert.rejects(client.previewSettingsBackup(await sealBackup(next, password), password), /队列的投递目标/);
});
