import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserDelivery } from '../browser-delivery.js';
import { addMarks, clearMarks, collectTrackedMarks, planMarkedBatch, trackRole } from '../marked-queues.js';

const image = (src, source = 'starmap', role = 'Eddie') => ({ src, source, role });
const makeQueue = () => ({ images: [], rules: [] });

test('two posts can follow the same role independently with different sources', () => {
    const a = makeQueue();
    const b = makeQueue();
    const before = [image('old-star'), image('old-bai', 'bai')];
    assert.equal(trackRole(a, 'Eddie', 'starmap', before), true);
    assert.equal(trackRole(a, 'Eddie', 'starmap', before), false);
    assert.equal(trackRole(b, 'Eddie', 'bai', before), true);
    assert.equal(trackRole(b, 'Harry', 'all', before), true);
    const star = image('new-star');
    const bai = image('new-bai', 'bai');
    const harry = image('harry-star', 'starmap', 'Harry');
    assert.equal(addMarks(a, [star, star]), 1);
    const after = [...before, star, bai, harry];
    assert.equal(collectTrackedMarks(a, after), true);
    assert.equal(collectTrackedMarks(a, after), false);
    assert.equal(collectTrackedMarks(b, after), true);
    assert.deepEqual(a.images, [star]);
    assert.deepEqual(b.images, [bai, harry]);
});

test('automatic batches wait for ten eligible images for the specific post', async () => {
    const queue = makeQueue();
    const target = { id: 'post-a' };
    const delivery = {
        async findUploaded(items) {
            assert.ok(items.every(item => item.target === target));
            return { uploaded: new Set(['already']), unverified: new Set(['pending']) };
        },
    };
    addMarks(queue, [image('already'), image('pending'), ...Array.from({ length: 8 }, (_, i) => image(`${i}`))]);
    const first = await planMarkedBatch(queue, target, delivery, 10, false);
    assert.deepEqual(first, { items: [], blocked: 1 });
    assert.equal(queue.images.length, 9);
    assert.equal((await planMarkedBatch(queue, target, delivery, 10, true)).items.length, 8);
    addMarks(queue, [image('8'), image('9'), image('10')]);
    const { items, blocked } = await planMarkedBatch(queue, target, delivery, 10, false);
    assert.equal(blocked, 1);
    assert.deepEqual(items.map(item => item.image.src), Array.from({ length: 10 }, (_, i) => `${i}`));
});

test('clearing marks keeps tracking and automatic sending without re-collecting removed images', () => {
    const queue = { ...makeQueue(), enabled: true, issue: '待核对' };
    const old = image('already marked');
    const next = image('new image');
    trackRole(queue, 'Eddie', 'starmap', []);
    addMarks(queue, [old]);
    clearMarks(queue);
    assert.equal(queue.enabled, true);
    assert.equal(queue.rules.length, 1);
    assert.equal(queue.issue, '');
    assert.deepEqual(queue.images, []);
    collectTrackedMarks(queue, [old, next]);
    assert.deepEqual(queue.images, [next]);
});

test('marked queues persist locally under the current Tavern account', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const browser = account => createBrowserDelivery({ account, storage });
    const queue = { targetId: 'post-a', threadId: 'thread-a', images: [image('marked')], rules: [], enabled: true };
    await browser('alice').withMarkedQueues((queues, save) => { queues.push(queue); save(queues); });
    assert.deepEqual(browser('alice').readMarkedQueues(), [queue]);
    assert.deepEqual(browser('bob').readMarkedQueues(), []);
});
