import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { init } from '../server/bai-discord/index.mjs';

const ids = { hook: '111111111111111111', guild: '222222222222222222', parent: '333333333333333333', thread: '444444444444444444', other: '555555555555555555', message: '666666666666666666' };
const token = 'fixture-only-token-not-a-real-discord-credential';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');

test('saves redacted routes, sends attachments, and prevents duplicates after uncertain responses', async t => {
    const directory = await mkdtemp(fileURLToPath(new URL('./.fixture-', import.meta.url)));
    t.after(() => rm(directory, { recursive: true, force: true }));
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
    await writeFile(join(user.directories.userImages, folder, '伪装.png'), 'invalid');
    const routes = new Map();
    const methods = ['get', 'post', 'delete'];
    const router = Object.fromEntries(methods.map(method => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
    let calls = 0;
    let verified = 0;
    let failure;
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
        assert.ok([ids.thread, ids.other].includes(thread));
        const attachment = options.body.get('files[0]');
        assert.ok(['示例.png', '带参数.png'].includes(attachment.name));
        assert.equal(attachment.type, 'image/png');
        const expected = calls === 5 ? rawImage : png;
        assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), expected);
        if (failure) return Response.json({ code: 0 }, { status: failure });
        return Response.json({ id: ids.message, channel_id: thread });
    };
    await init(router, { storageDirectory, fetchDiscord });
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
    await init(router, { storageDirectory, fetchDiscord });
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
    assert.equal((await call('post', '/send', { ...attachment, fileName: '带参数.png', stripMetadata: false })).data.status, 'sent');
    assert.equal(calls, 5);

    await call('delete', '/targets/:id', null, user, { id: first.data.selectedId });
    assert.equal((await call('get', '/settings')).data.webhooks.length, 1);
    await call('delete', '/targets/:id', null, user, { id: second.data.selectedId });
    assert.deepEqual((await call('get', '/settings')).data, { targets: [], webhooks: [] });
});
