import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { init } from '../server/bai-discord/index.mjs';
import { createBrowserDelivery } from '../browser-delivery.js';
import { inspectPng, samplePng } from './fixtures/stealth-png.mjs';

const ids = { hook: '111111111111111111', guild: '222222222222222222', parent: '333333333333333333', thread: '444444444444444444', other: '555555555555555555', message: '666666666666666666', batch: '777777777777777777' };
const token = 'fixture-only-token-not-a-real-discord-credential';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');
const red = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z6D0HwAFRAIhkOgwuQAAAABJRU5ErkJggg==', 'base64');

test('VPS mode reuses browser settings, sends validated files and shares deduplication with direct mode', async t => {
    const directory = await mkdtemp(fileURLToPath(new URL('./.relay-fixture-', import.meta.url)));
    let plugin;
    t.after(async () => {
        await plugin?.close();
        await rm(directory, { recursive: true, force: true });
    });
    const folder = '柏宝绘_示例';
    const fileName = '测试图.png';
    const directories = { root: directory, userImages: join(directory, 'images') };
    await mkdir(join(directories.userImages, folder), { recursive: true });
    await writeFile(join(directories.userImages, folder, fileName), png);
    const routes = new Map();
    const router = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (path, fn) => routes.set(method + ' ' + path, fn)]));
    const webhook = { id: ids.hook, token, guildId: ids.guild, channelId: ids.parent, name: '已保存' };
    const hookUrl = `https://discord.com/api/v10/webhooks/${ids.hook}/${token}`;
    const replies = [];
    let browserReads = 0;
    let reachable = true;
    let libraryAvailable = false;
    plugin = await init(router, {
        storageDirectory: join(directory, 'private'),
        async fetchDiscord(url, options) {
            assert.equal(options.redirect, 'error');
            if (url === 'https://discord.com/api/v10/gateway') {
                return new Response('fixture', { status: reachable ? 200 : 502 });
            }
            const parsed = new URL(url);
            assert.equal(parsed.origin + parsed.pathname, hookUrl);
            if (options.method === 'GET') return Response.json({ ...webhook, type: 1, guild_id: ids.guild, channel_id: ids.parent });
            const metadata = JSON.parse(options.body.get('payload_json'));
            assert.deepEqual(metadata.allowed_mentions, { parse: [] });
            replies.push({ thread: parsed.searchParams.get('thread_id'), metadata });
            if (metadata.thread_name) return Response.json({ id: ids.message, channel_id: ids.other });
            const file = options.body.get('files[0]');
            assert.equal(file.name, fileName);
            assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
            return Response.json({ id: ids.message, channel_id: ids.thread });
        },
    });
    async function relayRequest(path, { method = 'GET', data, redirect } = {}, user = { directories }) {
        assert.equal(redirect, 'error');
        if (!libraryAvailable && path === '/api/plugins/bai-discord/library') {
            throw Object.assign(new Error('older server'), { status: 404 });
        }
        let status = 200;
        let result;
        const response = { set() {}, status(value) { status = value; return this; }, json(value) { result = value; return this; } };
        await routes.get(method.toLowerCase() + ' ' + path.replace('/api/plugins/bai-discord', ''))({ user, body: data }, response);
        if (status >= 400) throw Object.assign(new Error(result.error), { status, code: result.code });
        return result;
    }
    const reference = { folder, fileName, sha256: createHash('sha256').update(png).digest('hex') };
    const path = '/api/plugins/bai-discord/relay';
    const routeData = { operation: 'execute', webhook, threadId: ids.thread, images: [reference] };
    const options = data => ({ method:'POST', redirect:'error', data });
    await assert.rejects(relayRequest(path, options(routeData), {}), { status: 401 });
    await assert.rejects(relayRequest(path, options({ ...routeData, webhook: { ...webhook, token: 'invalid/url' } })), { code:'relay-not-sent' });
    await assert.rejects(relayRequest(path, options({ ...routeData, images: [{ ...reference, fileName:'../测试图.png' }] })), { code:'relay-not-sent' });
    await assert.rejects(relayRequest(path, options({ ...routeData, images: [{ ...reference, sha256:'a'.repeat(64) }] })), { status:409, code:'relay-not-sent' });
    assert.equal(replies.length, 0);
    const settingsKey = 'bai-discord/browser-v2/test';
    const values = new Map([[settingsKey, JSON.stringify({
        targets: [{id:'target', label:'已保存', folder:'', guildId:ids.guild, threadId:ids.thread, webhookId:ids.hook}],
        webhooks: { [ids.hook]: webhook }, receipts: {},
    })]]);
    const makeDelivery = () => createBrowserDelivery({
        account:'test', storage: { getItem:key => values.get(key), setItem:(key,value) => values.set(key,value) }, relayRequest,
        fetchGallery:async () => { browserReads++; return new Response(png); },
        fetchDiscord:async () => assert.fail('a relay upload must not reach Discord from the browser'),
    });
    const delivery = makeDelivery();
    reachable = false;
    await assert.rejects(delivery.setNetworkMode('vps'), { status:503 });
    assert.equal(delivery.getNetworkMode(),'browser');
    reachable = true;
    await delivery.setNetworkMode('vps');
    assert.equal(makeDelivery().getNetworkMode(), 'vps');
    assert.equal(delivery.serverRunsMarked(), false);
    const body = { folder, fileName, targetId:'target', threadId:ids.thread };
    assert.equal((await makeDelivery().send(body)).status, 'sent');
    const target = (await delivery.getSettings()).targets[0];
    libraryAvailable = true;
    await makeDelivery().setNetworkMode('vps');
    await delivery.getSettings();
    assert.equal(delivery.serverRunsMarked(), true);
    assert.equal((await delivery.send(body)).status, 'duplicate');
    const checkedUploads = await delivery.findUploaded([{ image: { folder, fileName, src: 'photo' }, target }]);
    assert.deepEqual([...checkedUploads.uploaded], ['photo']);
    assert.equal(browserReads, 0);
    const inspectPath = path + '/inspect';
    const inspected = await relayRequest(inspectPath, options({ images: [{ folder, fileName: '../测试图.png' }] }));
    assert.equal(inspected.results[0].httpStatus, 400);
    await assert.rejects(relayRequest(inspectPath, options({ images: [reference] }), {}), { status: 401 });
    const created = await delivery.createPost({ title:'新帖子', content:'首楼', webhookId:ids.hook });
    assert.equal(created.targets.at(-1).threadId, ids.other);
    assert.equal(replies[1].metadata.content, '首楼');
    await delivery.setNetworkMode('browser');
    assert.equal((await delivery.send(body)).status, 'duplicate');
    assert.equal(replies.length, 2);
    assert.deepEqual((await readdir(directory)).sort(), ['images', 'private']);
    const checked = await relayRequest(path, options({operation:'verify', webhook}));
    assert.ok(!JSON.stringify(checked).includes(token));
    const confirmed = `${ids.thread}:${reference.sha256}`;
    const pending = `${ids.thread}:${'b'.repeat(64)}`;
    const snapshot = JSON.parse(values.get(settingsKey));
    snapshot.receipts[pending] = { messageId: ids.message, pending: true };
    const otherConfirmed = `${ids.other}:${'c'.repeat(64)}`;
    snapshot.receipts[otherConfirmed] = { messageId: ids.message };
    values.set(settingsKey, JSON.stringify(snapshot));
    const nested = join(directories.userImages, '星航仪', '另一角色');
    await mkdir(nested, { recursive: true });
    const remaining = join(nested, 'illust_20261205_101402_8.png');
    await writeFile(remaining, png);
    await rm(join(directories.userImages, folder, fileName));
    assert.equal(await delivery.pruneMissingReceipts([confirmed]), 0, 'an equivalent image elsewhere should keep the receipt');
    await writeFile(remaining, 'broken image');
    await assert.rejects(delivery.pruneMissingReceipts(), { status: 409 });
    assert.ok(JSON.parse(values.get(settingsKey)).receipts[confirmed]);
    await rm(remaining);
    assert.equal(await delivery.pruneMissingReceipts([confirmed]), 1);
    assert.deepEqual(JSON.parse(values.get(settingsKey)).receipts, {
        [pending]: snapshot.receipts[pending], [otherConfirmed]: snapshot.receipts[otherConfirmed],
    });

    const oldRecords = JSON.parse(values.get(settingsKey));
    oldRecords.receipts[confirmed] = { messageId: ids.message };
    values.set(settingsKey, JSON.stringify(oldRecords));
    await writeFile(join(nested, '副本.jpg'), png);
    await writeFile(join(nested, '损坏.png'), 'broken image');
    const phases = [];
    let skipped = 0;
    assert.equal(await delivery.pruneMissingReceipts(undefined, progress => {
        phases.push(progress.phase);
        skipped = progress.skipped;
    }), 1);
    assert.equal(phases[0], 'reading');
    assert.equal(phases.at(-1), 'complete');
    assert.equal(skipped, 2);
    assert.deepEqual(JSON.parse(values.get(settingsKey)).receipts, {
        [pending]: snapshot.receipts[pending], [confirmed]: { messageId: ids.message },
    });
});

test('HTTP personal forwarding encrypts the request, supports saved and new posts, and refuses envelope replay', async t => {
    const priorLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('http://tavern.example:8001/') });
    t.after(() => {
        if (priorLocation) Object.defineProperty(globalThis, 'location', priorLocation);
        else delete globalThis.location;
    });
    const directory = await mkdtemp(fileURLToPath(new URL('./.sealed-fixture-', import.meta.url)));
    let plugin;
    t.after(async () => {
        await plugin?.close();
        await rm(directory, { recursive: true, force: true });
    });
    const folder = '角色';
    const fileName = 'illust_20261204_101402_7.png';
    const movedFolder = '星航仪/角色';
    const movedFileName = 'illust_20261205_101402_8.png';
    const hidden = samplePng();
    const importedFile = `illust_import_${createHash('sha256').update(png).digest('hex')}.png`;
    const directories = { root: directory, userImages: join(directory, 'images') };
    const user = { directories };
    await mkdir(join(directories.userImages, folder), { recursive: true });
    await writeFile(join(directories.userImages, folder, fileName), png);
    await writeFile(join(directories.userImages, folder, importedFile), png);
    await writeFile(join(directories.userImages, folder, 'ordinary.png'), png);
    await mkdir(join(directories.userImages, movedFolder), { recursive: true });
    await writeFile(join(directories.userImages, movedFolder, movedFileName), hidden);
    const routes = new Map();
    const router = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (path, fn) => routes.set(method + ' ' + path, fn)]));
    const hook = `https://discord.com/api/v10/webhooks/${ids.hook}/${token}`;
    const posts = [];
    const install = async () => {
        await plugin?.close();
        plugin = await init(router, {
            storageDirectory: join(directory, 'private'),
            async fetchDiscord(url, options) {
                const parsed = new URL(url);
                if (parsed.pathname === '/api/v10/gateway') return Response.json({});
                assert.equal(parsed.origin + parsed.pathname, hook);
                if (options.method === 'GET') {
                    return Response.json({ type: 1, id: ids.hook, channel_id: ids.parent, guild_id: ids.guild, name: 'Fixture' });
                }
                const payload = JSON.parse(options.body.get('payload_json'));
                posts.push({ threadId: parsed.searchParams.get('thread_id'), title: payload.thread_name });
                if (!payload.thread_name) {
                    const file = options.body.get('files[0]');
                    const bytes = Buffer.from(await file.arrayBuffer());
                    if (file.name === movedFileName) {
                        const actual = inspectPng(bytes);
                        assert.equal(actual.types.includes('tEXt'), false);
                        assert.notEqual(actual.magic, 'stealth_pngcomp');
                        assert.deepEqual(actual.pixels, inspectPng(samplePng({ hidden: false })).pixels);
                    } else assert.deepEqual(bytes, png);
                }
                return Response.json({ id: ids.message, channel_id: payload.thread_name ? ids.other : ids.thread });
            },
        });
    };
    await install();
    const requests = [];
    async function request(path, { method = 'GET', data, redirect } = {}, actor = user) {
        assert.equal(redirect, 'error');
        if (data) {
            assert.ok(!JSON.stringify(data).includes(token));
            if (path.endsWith('/relay/sealed')) assert.deepEqual(Object.keys(data).sort(), ['ciphertext', 'nonce', 'receiver', 'sender']);
        }
        requests.push({path, data});
        const route = routes.get(method.toLowerCase() + ' ' + path.replace('/api/plugins/bai-discord', ''));
        let status = 200;
        let result;
        await route({ user: actor, body: data }, { set() {}, status(value) { status = value; return this; }, json(value) { result = value; return this; } });
        if (status >= 400) throw Object.assign(new Error(result.error), { status, code: result.code });
        return result;
    }
    const values = new Map();
    let browserReads = 0;
    const makeDelivery = () => createBrowserDelivery({
        account: 'test', storage: { getItem:key => values.get(key), setItem:(key,value) => values.set(key,value) },
        fetchGallery: async path => { browserReads++; return new Response(path.endsWith(movedFileName) ? hidden : png); },
        fetchDiscord: async () => assert.fail('the HTTP browser must not contact Discord directly'),
        relayRequest: request,
    });
    const delivery = makeDelivery();
    await delivery.getSettings();
    assert.equal(delivery.getNetworkMode(), 'vps');
    assert.equal(delivery.serverRunsMarked(), false);
    await delivery.setNetworkMode('vps');
    const { webhookId } = await delivery.saveWebhook({ webhookUrl: hook });
    const saved = await delivery.saveTarget({ label: '已有帖子', link: `https://discord.com/channels/${ids.guild}/${ids.thread}`, webhookId, folder });
    assert.equal(saved.targets[0].folder, folder);
    const movedImage = { folder: movedFolder, fileName: movedFileName, targetId: saved.selectedId, threadId: ids.thread };
    assert.equal(posts.length, 0);
    browserReads = 0;
    const result = await delivery.send({ folder, fileName, targetId: saved.selectedId, threadId: ids.thread });
    assert.equal(result.status, 'sent');
    const used = requests.findLast(({ path }) => path.endsWith('/relay/sealed'));
    assert.equal(used.path, '/api/plugins/bai-discord/relay/sealed');
    const post = data => ({ method: 'POST', redirect: 'error', data });
    await assert.rejects(request(used.path, post(used.data)), { code: 'relay-pending' });
    await assert.rejects(request(used.path, post(used.data), { directories: { ...directories, root: join(directory, 'another-account') } }), { code: 'relay-not-sent' });
    const { ciphertext } = used.data;
    const tampered = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
    await assert.rejects(request(used.path, post({ ...used.data, ciphertext: tampered })), { code: 'relay-not-sent' });
    const created = await delivery.createPost({ webhookId, title: '用户新建', content: '首楼' });
    assert.equal(created.targets.at(-1).threadId, ids.other);
    assert.deepEqual(posts, [{ threadId:ids.thread, title:undefined }, { threadId:null, title:'用户新建' }]);
    assert.ok(requests.some(({ path }) => path.endsWith('/personal/send')));
    assert.equal((await delivery.send({ folder, fileName: importedFile, targetId: saved.selectedId, threadId: ids.thread, resendUploaded: true })).status, 'sent');
    assert.equal((await delivery.send(movedImage)).status, 'sent');
    assert.equal(browserReads, 0);

    let status = 401;
    let legacy = false;
    const unavailable = createBrowserDelivery({
        account: 'unavailable', storage: { getItem() {}, setItem() { assert.fail('a failed probe must not save VPS mode'); } },
        relayRequest: async path => {
            if (legacy && path.endsWith('/status')) return { version: 1, connected: true };
            throw Object.assign(new Error('test HTTP failure'), { status });
        },
    });
    await assert.rejects(unavailable.setNetworkMode('vps'), { status: 401, message: /重新登录/ });
    status = 404;
    await assert.rejects(unavailable.setNetworkMode('vps'), { status: 404, message: /服务端插件是否已加载/ });
    legacy = true;
    await assert.rejects(unavailable.setNetworkMode('vps'), { status: 503, message: /缺少 HTTP 加密接口/ });
    assert.equal(unavailable.getNetworkMode(), 'browser');
});

test('managed relay exposes only assigned targets and reuses receipts across devices without sending their secrets', async t => {
    const directory = await mkdtemp(fileURLToPath(new URL('./.managed-fixture-', import.meta.url)));
    let plugin;
    t.after(async () => {
        await plugin?.close();
        await rm(directory, { recursive: true, force: true });
    });
    const folder = '柏宝绘_角色';
    const fileName = '图库.png';
    const directories = { root: join(directory, 'alice'), userImages: join(directory, 'alice', 'images') };
    const storageDirectory = join(directory, 'private');
    const managedFile = join(storageDirectory, 'managed-targets.json');
    const user = { directories, profile: { handle: 'alice' } };
    const denied = { directories: { ...directories, root: join(directory, 'bob') }, profile: { handle: 'bob' } };
    const webhookUrl = `https://discord.com/api/v10/webhooks/${ids.hook}/${token}`;
    const targetId = `managed:${ids.thread}`;
    await mkdir(join(directories.userImages, folder), { recursive: true });
    await mkdir(storageDirectory);
    await writeFile(join(directories.userImages, folder, fileName), png);
    await writeFile(join(directories.userImages, folder, '另一张.png'), red);
    await writeFile(managedFile, JSON.stringify([{
        account: 'alice', label: '角色', link: `https://discord.com/channels/${ids.guild}/${ids.thread}`, webhookUrl,
    }]));
    const routes = new Map();
    const router = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (path, fn) => routes.set(method + ' ' + path, fn)]));
    const requests = [];
    const posts = [];
    let uncertain = false;
    plugin = await init(router, {
        storageDirectory,
        async fetchDiscord(url, options) {
            const parsed = new URL(url);
            assert.equal(parsed.origin + parsed.pathname, webhookUrl);
            assert.equal(parsed.searchParams.get('thread_id'), ids.thread);
            assert.equal(options.redirect, 'error');
            assert.equal(options.method, 'POST');
            assert.deepEqual(JSON.parse(options.body.get('payload_json')).allowed_mentions, { parse: [] });
            posts.push([...options.body.keys()].filter(key => key.startsWith('files')));
            if (uncertain) return Response.json({}, { status: 502 });
            return Response.json({ id: ids.message, channel_id: ids.thread });
        },
    });
    async function relayRequest(path, { method = "GET", data, redirect }, actor = user) {
        assert.equal(redirect, 'error');
        assert.match(path, /^\/api\/plugins\/bai-discord\/(managed\/|library|relay\/gallery-inventory)/);
        const entry = await routes.get(method.toLowerCase() + ' ' + path.replace('/api/plugins/bai-discord', ''));
        let status = 200;
        let result;
        await entry({ user: actor, body: data }, { set() {}, status(value) { status = value; return this; }, json(value) { result = value; return this; } });
        assert.ok(!JSON.stringify({ data, result }).includes(token));
        requests.push({ path, data });
        if (status >= 400) throw Object.assign(new Error(result.error), { status, code: result.code });
        return result;
    }
    const directKey = 'bai-discord/browser-v2/alice';
    const localConfig = JSON.stringify({ targets: [{ id: 'saved', label: '原目标' }], webhooks: {}, receipts: {} });
    const device = (actor, values = new Map()) => createBrowserDelivery({
        account: 'alice',
        storage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
        relayRequest: (path, options) => relayRequest(path, options, actor),
        fetchGallery: async () => assert.fail('managed mode must read gallery files on the VPS'),
        fetchDiscord: async () => assert.fail('managed mode must not contact Discord from the browser'),
    });
    const values = new Map([[directKey, localConfig]]);
    const first = device(user, values);
    const second = device(user);
    const other = device(denied);
    const body = { targetId, threadId: ids.thread, folder, fileName };
    await assert.rejects(other.setNetworkMode('managed'), { status: 403 });
    assert.equal(other.getNetworkMode(), 'browser');
    for (const instance of [first, second]) await instance.setNetworkMode('managed');
    assert.equal(device(user, values).getNetworkMode(), 'managed');
    const settings = await first.getSettings();
    assert.deepEqual(settings.targets, [{id: targetId, guildId: ids.guild, threadId: ids.thread, label: '角色', folder: ''}]);
    assert.deepEqual(settings.webhooks, []);
    await assert.rejects(first.send({ ...body, threadId: ids.other }), { status: 409 });
    await assert.rejects(relayRequest('/api/plugins/bai-discord/managed/send', { method: 'POST', redirect: 'error', data: body }, denied), { status: 409 });
    await assert.rejects(relayRequest('/api/plugins/bai-discord/managed/settings', { method: 'GET', redirect: 'error' }, {}), { status: 401 });
    assert.equal(posts.length, 0);
    assert.equal((await first.send({ ...body, webhook: { token } })).status, 'sent');
    assert.equal((await second.send(body)).status, 'duplicate');
    // The assigned-target endpoint must remain available even from a device in personal VPS mode.
    values.set(directKey + '/network', 'vps');
    const switching = device(user, values);
    await switching.setNetworkMode('managed');
    assert.equal(switching.getNetworkMode(), 'managed');
    const uploaded = await second.findUploaded([{image: { folder, fileName, src: 'photo' }, target: settings.targets[0]}]);
    assert.deepEqual([...uploaded.uploaded], ['photo']);
    const results = await second.sendBatch({ ...body, images: [{ folder, fileName }, { folder, fileName: '另一张.png' }] });
    assert.deepEqual(results.results.map(result => result.status), ['duplicate', 'sent']);
    assert.equal(posts.length, 2);
    const resent = await second.sendBatch({ ...body, resendUploaded: true, images: [{ folder, fileName }, { folder, fileName: '另一张.png' }] });
    assert.deepEqual(resent.results.map(result => result.status), ['sent', 'sent']);
    assert.deepEqual(posts.at(-1), ['files[0]', 'files[1]']);
    const fixture = { image: { folder, fileName, src: 'photo' }, target: settings.targets[0] };
    uncertain = true;
    await assert.rejects(second.send({ ...body, resendUploaded: true }), { code: 'pending' });
    assert.deepEqual([...(await second.findUploaded([fixture], false, { pendingOnly: true })).pending], ['photo']);
    assert.deepEqual([...(await first.resolvePending([fixture], 'new'))], ['photo']);
    assert.equal((await second.findUploaded([fixture], false, { pendingOnly: true })).pending.size, 0);
    uncertain = false;
    assert.equal((await second.send(body)).status, 'sent');
    const confirmed = await second.findUploaded([fixture], true);
    const keys = confirmed.receiptKeys.get('photo');
    assert.equal(keys.length, 1);
    assert.equal(await first.pruneMissingReceipts(keys), 0);
    await rm(join(directories.userImages, folder, fileName));
    const phases = [];
    assert.equal(await first.pruneMissingReceipts(undefined, progress => phases.push(progress.phase)), 1);
    assert.equal(phases[0], 'reading');
    assert.equal(phases.at(-1), 'complete');
    await writeFile(managedFile, '[]');
    await assert.rejects(second.send(body), { status: 409 });
    assert.equal(posts.length, 5);
    assert.ok(requests.every(({ data }) => data?.webhook === undefined));
    await first.setNetworkMode('browser');
    assert.equal((await first.getSettings()).targets[0].label, '原目标');
    assert.equal(values.get(directKey), localConfig);
});

test('sends individual and grouped replies, persists receipts, and safely splits rejected batches', async t => {
    const directory = await mkdtemp(fileURLToPath(new URL('./.fixture-', import.meta.url)));
    let plugin;
    t.after(async () => {
        await plugin?.close();
        await rm(directory, { recursive: true, force: true });
    });
    const user = { directories: { root: join(directory, 'user'), userImages: join(directory, 'user', 'images') } };
    const storageDirectory = join(directory, 'private');
    const folder = '柏宝绘_示例角色';
    await mkdir(join(user.directories.userImages, folder), { recursive: true });
    await writeFile(join(user.directories.userImages, folder, '示例.png'), png);
    const text = Buffer.from('parameters\0Artist string');
    const chunk = Buffer.alloc(text.length + 12);
    chunk.writeUInt32BE(text.length);
    chunk.write('tEXt', 4);
    text.copy(chunk, 8);
    const rawImage = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
    await writeFile(join(user.directories.userImages, folder, '带参数.png'), rawImage);
    await writeFile(join(user.directories.userImages, folder, '红色.png'), red);
    await writeFile(join(user.directories.userImages, folder, '伪装.png'), 'invalid');
    const routes = new Map();
    const methods = ['get', 'post', 'delete'];
    const router = Object.fromEntries(methods.map(method => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
    let calls = 0;
    let verified = 0;
    let failure;
    const posts = [];
    const fetchDiscord = async (url, options) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://discord.com');
        assert.equal(parsed.pathname, `/api/v10/webhooks/${ids.hook}/${token}`);
        assert.equal(options.redirect, 'error');
        if (!options.method) {
            verified++;
            return Response.json({ id: ids.hook, name: '测试 Webhook', type: 1, channel_id: ids.parent, guild_id: ids.guild });
        }
        calls++;
        const thread = parsed.searchParams.get('thread_id');
        assert.equal(parsed.searchParams.get('wait'), 'true');
        assert.ok([ids.thread, ids.other, ids.batch].includes(thread));
        const attachments = [...options.body.entries()].filter(([name]) => name.startsWith('files['));
        posts.push(attachments.map(([, file]) => file.name));
        for (const [index, [name, attachment]] of attachments.entries()) {
            assert.equal(name, `files[${index}]`);
            assert.equal(attachment.type, 'image/png');
            const expected = { '示例.png': png, '带参数.png': rawImage, '红色.png': red }[attachment.name];
            assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), expected);
        }
        if (failure) return Response.json({ code: 0 }, { status: failure });
        return Response.json({ id: ids.message, channel_id: thread });
    };
    plugin = await init(router, { storageDirectory, fetchDiscord });
    const call = async (method, path, body, profile = user, params = {}) => {
        let status = 200;
        let data;
        const response = { set() {}, status(code) { status = code; return this; }, json(value) { data = value; return this; } };
        await routes.get(`${method} ${path}`)({ user: profile, body, params }, response);
        return { status, data };
    };
    const newTarget = { label: '示例帖', link: `https://discord.com/channels/${ids.guild}/${ids.thread}`, folder, webhookUrl: `https://discord.com/api/webhooks/${ids.hook}/${token}` };

    assert.equal((await call('post', '/targets', { ...newTarget, link: 'https://example.org/not-discord' })).status, 400);
    assert.equal((await call('post', '/targets', { ...newTarget, webhookUrl: newTarget.webhookUrl.replace('discord.com', 'localhost') })).status, 400);
    assert.equal(verified, 0);
    const first = await call('post', '/targets', newTarget);
    assert.equal(first.status, 200);
    assert.equal(first.data.targets[0].folder, folder);
    assert.ok(!JSON.stringify(first.data).includes(token));
    const second = await call('post', '/targets', { label: '另一个帖', link: `https://discord.com/channels/${ids.guild}/${ids.other}/${ids.message}`, webhookId: ids.hook });
    assert.equal(second.status, 200);
    assert.equal(verified, 1);
    assert.equal((await call('get', '/settings', null, { directories: { ...user.directories, root: `${directory}/another-user` } })).data.targets.length, 0);

    const attachment = { targetId: first.data.selectedId, threadId: ids.thread, folder, fileName: '示例.png' };
    assert.equal((await call('post', '/send', { ...attachment, threadId: ids.other })).status, 409);
    assert.equal((await call('post', '/send', { ...attachment, fileName: '../secret.png' })).status, 400);
    assert.equal((await call('post', '/send', { ...attachment, fileName: '伪装.png' })).status, 415);
    assert.equal(calls, 0);
    failure = 403;
    assert.equal((await call('post', '/send', attachment)).status, 422);
    failure = undefined;
    const sent = await call('post', '/send', attachment);
    assert.equal(sent.data.status, 'sent');
    assert.equal(sent.data.link, `${newTarget.link}/${ids.message}`);
    await plugin.close();
    plugin = await init(router, { storageDirectory, fetchDiscord });
    assert.equal((await call('post', '/send', attachment)).data.status, 'duplicate');
    assert.equal(calls, 2);

    const another = { ...attachment, targetId: second.data.selectedId, threadId: ids.other };
    failure = 502;
    assert.equal((await call('post', '/send', another)).data.code, 'pending');
    assert.equal((await call('post', '/send', another)).data.code, 'pending');
    assert.equal(calls, 3);
    failure = undefined;
    assert.equal((await call('post', '/send', { ...another, retryPending: true })).data.status, 'sent');
    assert.equal(calls, 4);

    assert.equal((await call('post', '/send', { ...attachment, fileName: '带参数.png' })).data.status, 'duplicate');
    assert.equal((await call('post', '/send', { ...attachment, fileName: '带参数.png', stripMetadata: false, resendUploaded: false })).data.status, 'duplicate');
    assert.equal((await call('post', '/send', { ...attachment, fileName: '带参数.png', stripMetadata: false })).data.status, 'sent');
    assert.equal(calls, 5);

    const third = await call('post', '/targets', { label: '合并帖', link: `https://discord.com/channels/${ids.guild}/${ids.batch}`, webhookId: ids.hook });
    const batch = {
        targetId: third.data.selectedId,
        threadId: ids.batch,
        images: ['示例.png', '伪装.png', '红色.png', '带参数.png'].map(fileName => ({ folder, fileName })),
    };
    const tooMany = await call('post', '/send-batch', { ...batch, images: Array(11).fill(batch.images[0]) });
    assert.equal(tooMany.data.code, 'split-batch');
    assert.equal(calls, 5);

    failure = 413;
    assert.equal((await call('post', '/send-batch', batch)).data.code, 'split-batch');
    assert.equal(calls, 6);
    failure = 502;
    const uncertain = await call('post', '/send-batch', batch);
    assert.deepEqual(uncertain.data.results.map(item => item.code ?? item.httpStatus), ['pending', 415, 'pending', 'pending']);
    assert.equal(calls, 7);
    failure = undefined;
    assert.equal((await call('post', '/send-batch', batch)).data.results[0].code, 'pending');
    assert.equal(calls, 7);
    const together = await call('post', '/send-batch', { ...batch, retryPending: true });
    assert.deepEqual(together.data.results.map(item => item.status ?? item.httpStatus), ['sent', 415, 'sent', 'duplicate']);
    assert.equal(together.data.results[0].link, together.data.results[2].link);
    assert.equal(calls, 8);
    assert.deepEqual(posts.slice(0, 5).map(post => post.length), [1, 1, 1, 1, 1]);
    assert.deepEqual(posts.slice(5), Array(3).fill(['示例.png', '红色.png']));

    await call('delete', '/targets/:id', null, user, { id: third.data.selectedId });

    await call('delete', '/targets/:id', null, user, { id: first.data.selectedId });
    assert.equal((await call('get', '/settings')).data.webhooks.length, 1);
    await call('delete', '/targets/:id', null, user, { id: second.data.selectedId });
    assert.deepEqual((await call('get', '/settings')).data, { targets: [], webhooks: [] });
});
