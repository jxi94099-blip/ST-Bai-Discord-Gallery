
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLibrary } from '../server/bai-discord/library.mjs';
import { normalizeGenerated } from '../intake.js';

const origin = 'https://tavern.example';
const image = (index, kind = 'generated') => ({
    src: '/user/images/results/' + index + '.png', kind, role: '角色',
    source: 'fixture', sourceLabel: '测试生图',
});

test('common producer events accept only final same-origin saved image outputs', () => {
    const sources = normalizeGenerated({ version: 1, sourceId: 'other-plugin', sourceLabel: '其他生图插件', role: '角色',
        images: [
            { kind: 'generated-output', src: image(1).src },
            { kind: 'reference', src: image(2).src },
            { kind: 'face-lock', src: image(3).src },
            { kind: 'generated-output', src: 'https://other.example' + image(4).src },
            { kind: 'generated-output', src: '/user/images/%2e%2e/results/5.png' },
            { kind: 'generated-output', src: '/user/images/results%2F5.png' },
        ] }, origin);
    assert.deepEqual(normalizeGenerated({ version: 1, sourceId: 'starmap-illust', sourceLabel: '星绘',
        images: [{ kind: 'generated-output', src: image(1).src }],
    }, origin), []);
    assert.deepEqual(sources, [{ ...image(1), folder: 'results', fileName: '1.png', source: 'other-plugin', sourceLabel: '其他生图插件', chatId: '' }]);
});

test('server watches a configured output folder without a browser and only sends an enabled ten-image rule', async t => {
    const root = await mkdtemp(join(tmpdir(), 'ugd-library-'));
    const user = { directories: { root: join(root, 'user'), userImages: join(root, 'user', 'images') } };
    const other = { directories: { root: join(root, 'other'), userImages: join(root, 'other', 'images') } };
    const results = join(user.directories.userImages, 'results');
    const storageDirectory = join(root, 'gallery');
    await mkdir(results, { recursive: true });
    const put = index => writeFile(join(results, index + '.png'), Buffer.from('fixture ' + index));
    await put(0);
    const active = new Set();
    const sends = [];
    const confirmations = new Map();
    const target = { id: 'post', threadId: '120000000000000001', label: '角色' };
    function library() {
        return createLibrary({
            active, storageDirectory,
            failure: (status, message, code) => Object.assign(new Error(message), { status, code }),
            validateFile: (dir, ref) => readFile(join(dir, ref.folder, ref.fileName)).then(bytes => ({ bytes }))
                .catch(error => { throw Object.assign(error, { status: 404 }); }),
            deliver: async () => ({
                targets: [target],
                async receipt(post, shot) {
                    const messageId = confirmations.get(shot.src);
                    const bytes = await readFile(join(results, shot.fileName));
                    const rawHash = createHash('sha256').update(bytes).digest('hex');
                    return { uploaded: Boolean(messageId), messageId, ids: [], rawHash };
                },
                async send(post, shots) {
                    const id = '120000000000000002';
                    for (const shot of shots) assert.match(shot.expectedRawHash, /^[a-f0-9]{64}$/);
                    sends.push(shots.map(shot => shot.src));
                    for (const shot of shots) confirmations.set(shot.src, id);
                    return shots.map(() => ({ status: 'sent', link: 'https://discord.com/channels/example/' + id }));
                },
            }),
        });
    }
    let gallery = library();
    t.after(async () => { await gallery.close(); await rm(root, { recursive: true, force: true }); });
    async function until(predicate) {
        for (let attempt = 0; attempt < 50; attempt++) {
            if (await predicate()) return;
            await delay(120);
        }
        assert.fail('Background update did not finish');
    }
    const folder = { folder: 'results', role: '角色', source: 'fixture', sourceLabel: '测试生图' };
    await gallery.setFolder(user, 'add', folder);
    const state = () => gallery.load(user);
    assert.deepEqual(gallery.view(await state()).folders, [folder]);
    const queue = { targetId: target.id, threadId: target.threadId, enabled: false, images: [],
        rules: [{ source: 'fixture', role: '角色', seen: [], deleteAfterSend: true }] };
    await gallery.syncRuntime(user, { mode: 'vps', targets: [target], queues: [queue], excluded: [], protected: [], queueRevision: 0 });
    await Promise.all(Array.from({ length: 10 }, (_, index) => put(index + 1)));
    await until(async () => (await state()).images.length === 10);
    assert.equal(sends.length, 0);
    assert.equal((await state()).queues[0].images.length, 0);
    await gallery.close();
    gallery = library();
    await gallery.start();
    const stored = await state();
    stored.queues[0].rules[0].seen = stored.images.map(shot => shot.src);
    stored.queues[0].enabled = true;
    await gallery.syncRuntime(user, { ...stored, protected: [image(11).src] });
    await Promise.all(Array.from({ length: 10 }, (_, index) => put(index + 11)));
    await until(() => sends.length === 1);
    await until(async () => (await state()).images.length === 11);
    assert.equal(sends[0].length, 10);
    assert.equal(sends[0].includes(image(0).src), false);
    assert.equal(sends[0].includes(image(1).src), false);
    assert.ok((await stat(join(results, '11.png'))).isFile());
    await assert.rejects(stat(join(results, '12.png')), { code: 'ENOENT' });
    assert.equal((await gallery.load(other)).images.length, 0);
    await gallery.close();
    gallery = library();
    await gallery.start();
    await delay(850);
    assert.equal(sends.length, 1);
});


test('reports a 48-image queue with too few eligible images, then resumes in batches after review', async t => {
    const root = await mkdtemp(join(tmpdir(), 'ugd-marked-review-'));
    const user = { directories: { root: join(root, 'user'), userImages: root } };
    const target = { id: 'post', threadId: '120000000000000001', label: '测试帖子' };
    const images = Array.from({ length: 48 }, (_, index) => ({ ...image(index), index }));
    const pending = new Set(images.slice(0, 39).map(shot => shot.src));
    const sent = new Set();
    const batches = [];
    const gallery = createLibrary({
        storageDirectory: root, active: new Set(), validateFile: async () => {},
        failure: (status, message, code) => Object.assign(new Error(message), { status, code }),
        deliver: async () => ({
            targets: [target],
            async receipt(post, shot) {
                return { uploaded: sent.has(shot.src), pending: pending.has(shot.src), unreadable: shot.index === 47 };
            },
            async send(post, shots) {
                batches.push(shots.length);
                for (const shot of shots) sent.add(shot.src);
                return shots.map(() => ({ status: 'sent' }));
            },
        }),
    });
    t.after(async () => { await gallery.close(); await rm(root, { recursive: true, force: true }); });
    async function until(predicate) {
        for (let attempt = 0; attempt < 60; attempt++) {
            const state = await gallery.load(user);
            if (predicate(state)) return state;
            await delay(100);
        }
        assert.fail('Queued review did not finish');
    }
    const queue = { targetId: target.id, threadId: target.threadId, enabled: true, images, rules: [] };
    await gallery.syncRuntime(user, { mode: 'vps', queues: [queue], excluded: [], protected: [], queueRevision: 0 });
    const waiting = await until(state => state.status.includes('39 张待核对'));
    assert.match(waiting.status, /8\/10 张.*1 张原图不可用/);
    assert.equal(waiting.queues[0].images.length, 48);
    assert.equal(waiting.queues[0].enabled, true);
    assert.deepEqual(batches, []);
    pending.clear();
    gallery.schedule(user);
    await until(state => state.queues[0].images.length === 8 && !state.status);
    assert.deepEqual(batches, [10, 10, 10, 10]);
    assert.equal(sent.size, 40);
    assert.equal(sent.has(images[47].src), false);
});

test('archive replacement keeps manual and generated sources apart and removes the previous StarMap archive', async t => {
    const root = await mkdtemp(join(tmpdir(), 'ugd-archive-'));
    const user = { directories: { root, userImages: root } };
    const gallery = createLibrary({
        storageDirectory: root, active: new Set(), validateFile: async () => {},
        failure: (status, message) => Object.assign(new Error(message), { status }),
    });
    t.after(async () => { await gallery.close(); await rm(root, { recursive: true, force: true }); });
    assert.equal((await gallery.add(user, { images: [image(1, 'manual')] })).added, 1);
    assert.equal((await gallery.add(user, { images: [image(1, 'manual')] })).added, 0);
    await gallery.replaceArchive(user, { chatId: 'archive-1', images: [image(2)] });
    const next = await gallery.replaceArchive(user, { chatId: 'archive-2', images: [image(3)] });
    assert.deepEqual(next.images.map(shot => [shot.src, shot.source]), [[image(1).src, 'fixture'], [image(3).src, 'starmap']]);
});
test('an original changed during dispatch pauses the queue and preserves all ten marks', async t => {
    const root = await mkdtemp(join(tmpdir(), 'bai-content-change-'));
    const user = { directories: { root, userImages: root } };
    const target = { id: 'post', threadId: '120000000000000001', label: 'test' };
    const images = Array.from({length:10}, (_, i)=>image(i));
    let attempts = 0;
    const gallery = createLibrary({
        storageDirectory:root, active:new Set(), validateFile:async()=>{},
        failure:(status,message,code)=>Object.assign(new Error(message),{status,code}),
        deliver:async()=>({
            targets:[target], receipt:async()=>({rawHash:'a'.repeat(64)}),
            async send(post, batch){
                attempts++;
                assert.ok(batch.every(row=>row.expectedRawHash==='a'.repeat(64)));
                throw Object.assign(new Error('changed'),{status:409,code:'archive-changed'});
            }
        })
    });
    t.after(async()=>{await gallery.close();await rm(root,{recursive:true,force:true});});
    const queue={targetId:target.id,threadId:target.threadId,enabled:true,images,rules:[]};
    await gallery.syncRuntime(user,{mode:'vps',queues:[queue],excluded:[],protected:[],queueRevision:0});
    for(let i=0;i<40 && (await gallery.load(user)).queues[0].enabled;i++) await delay(100);
    const stored=(await gallery.load(user)).queues[0];
    assert.equal(stored.enabled,false);
    assert.equal(stored.images.length,10);
    assert.equal(stored.issue,'changed');
    gallery.schedule(user);
    await delay(500);
    assert.equal(attempts,1);
});
