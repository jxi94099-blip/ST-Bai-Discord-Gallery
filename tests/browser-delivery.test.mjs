import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserDelivery } from '../browser-delivery.js';

const guild = '111111111111111111';
const channel = '222222222222222222';
const firstId = '333333333333333333';
const secondId = '444444444444444444';
const webhookId = '555555555555555555';
const webhookUrl = `https://discord.com/api/v10/webhooks/${webhookId}/${'fixture'.repeat(6)}`;
const first = `https://discord.com/channels/${guild}/${firstId}`;
const second = `https://discord.com/channels/${guild}/${secondId}`;

test('browser reuses a named Webhook and identifies uploaded images per destination', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    const text = Buffer.from('parameters\0metadata-fixture');
    const chunk = Buffer.alloc(12 + text.length);
    chunk.writeUInt32BE(text.length);
    chunk.write('tEXt', 4);
    text.copy(chunk, 8);
    const decorated = Buffer.concat([original.subarray(0, 33), chunk, original.subarray(33)]);
    const image = { src: 'fixture', folder: '柏宝绘_测试', fileName: 'image.png' };
    const posts = [];
    const connect = () => createBrowserDelivery({
        account: 'fixture', storage, fetchGallery: async () => new Response(decorated),
        async fetchDiscord(url, options) {
            assert.equal(options.credentials, 'omit');
            if (url === webhookUrl) return Response.json({ id: webhookId, name: 'Discord name', guild_id: guild, channel_id: channel, type: 1 });
            const threadId = new URL(url).searchParams.get('thread_id');
            posts.push(threadId);
            assert.equal(options.method, 'POST');
            return Response.json({ id: '666666666666666666', channel_id: threadId });
        },
    });
    const delivery = connect();
    let settings = await delivery.saveWebhook({ alias: '图库', webhookUrl });
    assert.equal(settings.webhooks[0].alias, '图库');
    assert.equal(settings.webhooks[0].token, undefined);
    await delivery.saveWebhook({ id: webhookId, alias: '画廊', webhookUrl: '' });
    settings = await delivery.importTargets({ webhookId, entries: [
        { label: '帖子 A', link: first, line: 1 },
        { link: first, line: 2 },
        { link: 'bad', line: 3 },
        { label: '帖子 B', link: second, line: 4 },
    ] });
    assert.equal(settings.added, 2);
    assert.equal(settings.duplicates, 1);
    assert.equal(settings.errors[0].line, 3);
    assert.equal(settings.webhooks[0].alias, '画廊');
    const [targetA, targetB] = settings.targets;
    assert.equal((await delivery.send({ ...image, targetId: targetA.id, threadId: firstId, stripMetadata: false })).status, 'sent');
    assert.equal((await delivery.send({ ...image, targetId: targetA.id, threadId: firstId, stripMetadata: true })).status, 'duplicate');

    const reopened = connect();
    assert.deepEqual([...((await reopened.findUploaded([{ image, target: targetA }])).uploaded)], ['fixture']);
    assert.equal((await reopened.findUploaded([{ image, target: targetB }])).uploaded.size, 0);
    assert.deepEqual(posts, [firstId]);
    await assert.rejects(reopened.deleteWebhook(webhookId), { status: 409 });
    await reopened.deleteTarget(targetA.id);
    await reopened.deleteTarget(targetB.id);
    assert.equal(reopened.getSettings().webhooks[0].alias, '画廊');
    assert.deepEqual((await reopened.deleteWebhook(webhookId)).webhooks, []);
});
