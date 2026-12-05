import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserDelivery } from '../browser-delivery.js';
import { addMarks, cancelDisabledCleanup, clearMarks, collectTrackedMarks, excludeMarkedImage, forgetCleanup, groupMarkedDestinations, markedDestination, markedDispatches, markedScanScope, pinMarkedRoutes, planMarkedBatch, readyForCleanup, rememberSentForCleanup, roleDistributionTarget, trackRole } from '../marked-queues.js';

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
    assert.deepEqual(a.images.map(image => image.src), [star.src]);
    assert.deepEqual(b.images.map(image => image.src), [bai.src, harry.src]);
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

test('role distribution keeps separate per-post thresholds and retains unassigned images', async () => {
    const a = { id: 'post-a', threadId: 'thread-a', roleNames: ['Eddie'] };
    const b = { id: 'post-b', threadId: 'thread-b', roleNames: ['Harry'] };
    const makeImages = (role, count) => Array.from({ length: count }, (_, index) => ({ ...image(role + index, 'starmap', role), folder: role }));
    const queue = { ...makeQueue(), targetId: roleDistributionTarget.id, enabled: true };
    const fixed = { ...makeQueue(), targetId: a.id, threadId: a.threadId, enabled: true };
    const stars = makeImages('Eddie', 6);
    addMarks(queue, [...stars, ...makeImages('Harry', 6), ...makeImages('No post', 2)]);
    addMarks(fixed, [stars[0]]);
    const targets = [a, b];
    const scans = [];
    const delivery = {
        async findUploaded(items) {
            scans.push(items.map(item => [item.image.src, item.target.id]));
            return { uploaded: new Set(), unverified: new Set() };
        },
    };
    for (const route of markedDispatches([queue], targets)) {
        assert.equal((await planMarkedBatch(queue, route.target, delivery, 10, false, route.routePaths)).items.length, 0);
    }
    assert.deepEqual(scans, []);
    addMarks(queue, makeImages('Eddie', 10));
    const groups = groupMarkedDestinations(targets, queue.images);
    assert.equal(groups.get(a).length, 10);
    assert.equal(groups.get(b).length, 6);
    assert.equal(groups.get(null).length, 2);
    const [first] = markedDispatches([queue], targets);
    const { items } = await planMarkedBatch(queue, first.target, delivery, 10, false, first.routePaths);
    assert.equal(items.length, 10);
    assert.ok(scans[0].every(([, id]) => id === a.id));
    pinMarkedRoutes(items);
    assert.equal(fixed.images[0].markedRoute, undefined);
    const changed = [{ ...a, roleNames: [] }, { ...b, roleNames: ['Harry', 'Eddie'] }];
    assert.equal(markedDestination(changed, items[0].image).id, a.id);
    assert.equal(markedDestination([changed[1]], items[0].image), null);
    assert.equal(markedDestination(changed, { ...stars[0], src: 'newest' }).id, b.id);
});

test('one all-roles rule tracks the selected source, including roles created after setup', () => {
    const a = { id: 'post-a', threadId: 'thread-a', roleNames: ['Eddie'] };
    const b = { id: 'post-b', threadId: 'thread-b', roleNames: ['Harry'] };
    const queue = { ...makeQueue(), targetId: roleDistributionTarget.id, enabled: true };
    const old = { ...image('old-star'), folder: 'Eddie' };
    const star = { ...image('new-star'), folder: 'Eddie' };
    const bai = { ...image('new-bai', 'bai'), folder: '柏宝绘_Eddie' };
    const newRole = { ...image('new-role-star', 'starmap', 'Harry'), folder: 'Harry' };
    assert.equal(trackRole(queue, '', 'starmap', [old]), true);
    assert.equal(markedScanScope([queue]), null);
    assert.equal(collectTrackedMarks(queue, [old, star, bai, newRole]), true);
    assert.deepEqual(queue.images.map(item => item.src), [star.src, newRole.src]);
    const grouped = groupMarkedDestinations([a, b], queue.images);
    assert.deepEqual(grouped.get(a).map(item => item.src), [star.src]);
    assert.deepEqual(grouped.get(b).map(item => item.src), [newRole.src]);
    const oneRole = makeQueue();
    trackRole(oneRole, 'Eddie', 'starmap', [old]);
    assert.deepEqual([...markedScanScope([oneRole])], ['Eddie']);
});

test('role-distributed cleanup verifies the actual post used for sending', () => {
    const a = { id: 'post-a', threadId: 'thread-a', roleNames: ['Eddie'] };
    const b = { id: 'post-b', threadId: 'thread-b', roleNames: ['Harry'] };
    const queue = { ...makeQueue(), targetId: roleDistributionTarget.id, enabled: true };
    trackRole(queue, 'Eddie', 'starmap', []);
    queue.rules[0].deleteAfterSend = true;
    collectTrackedMarks(queue, [{ ...image('photo'), folder: 'Eddie' }]);
    const [photo] = queue.images;
    pinMarkedRoutes([{ image: photo, target: a }]);
    rememberSentForCleanup(queue, [{ image: photo, status: 'sent' }]);
    queue.images = [];
    const dispatches = markedDispatches([queue], [a, b]);
    assert.deepEqual(dispatches.map(route => route.target.id), [a.id]);
    assert.deepEqual(readyForCleanup(queue, [queue], b), []);
    assert.deepEqual(readyForCleanup(queue, [queue], a), [photo]);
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
    assert.deepEqual(queue.images.map(image => image.src), [next.src]);
});

test('automatic cleanup waits for every marked destination and requires an opted-in rule and confirmed send', () => {
    const first = { ...makeQueue(), enabled: true };
    const second = { ...makeQueue(), enabled: false };
    const baseline = image('old');
    const star = image('new');
    const pending = image('pending');
    const warning = image('receipt-warning');
    const duplicate = image('duplicate');
    trackRole(first, 'Eddie', 'starmap', [baseline]);
    trackRole(second, 'Eddie', 'all', [baseline]);
    addMarks(first, [baseline]);
    collectTrackedMarks(first, [star, pending, warning, duplicate]);
    collectTrackedMarks(second, [star]);
    const byPath = new Map(first.images.map(image => [image.src, image]));
    rememberSentForCleanup(first, [{ image: byPath.get('new'), status: 'sent' }]);
    assert.deepEqual(first.cleanup ?? [], []);
    first.rules[0].deleteAfterSend = true;
    rememberSentForCleanup(first, [
        { image: byPath.get('old'), status: 'sent' },
        { image: byPath.get('new'), status: 'sent' },
        { image: byPath.get('pending'), pending: true },
        { image: byPath.get('receipt-warning'), status: 'sent', receiptWarning: true },
        { image: byPath.get('duplicate'), status: 'duplicate' },
    ]);
    first.images = [];
    assert.deepEqual(first.cleanup.map(image => image.src), ['new']);
    assert.deepEqual(readyForCleanup(first, [first, second]), []);
    second.images = [];
    assert.deepEqual(readyForCleanup(first, [first, second]).map(image => image.src), ['new']);
    first.enabled = false;
    assert.deepEqual(readyForCleanup(first, [first, second]), []);
    first.enabled = true;
    first.rules[0].deleteAfterSend = false;
    cancelDisabledCleanup(first);
    assert.deepEqual(first.cleanup, []);
    first.rules[0].deleteAfterSend = true;
    rememberSentForCleanup(first, [{ image: byPath.get('new'), status: 'sent' }]);
    forgetCleanup([first, second], new Set(['new']));
    assert.deepEqual(first.cleanup, []);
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

test('an image can leave all queues and cleanup, then resume only eligible tracking', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const browser = account => createBrowserDelivery({ account, storage });
    const skip = image('skip');
    const old = image('old');
    const other = image('other');
    const first = makeQueue();
    const second = makeQueue();
    trackRole(first, 'Eddie', 'all', [old]);
    trackRole(second, 'Eddie', 'all', [old, skip]);
    collectTrackedMarks(first, [skip, other]);
    addMarks(second, [skip]);
    second.cleanup = [skip, old];
    await browser('alice').withMarkedQueues((queues, save) => { queues.push(first, second); save(queues); });

    await browser('alice').withMarkedQueues((queues, save, exclusions) => {
        exclusions.add(skip.src);
        excludeMarkedImage(queues, skip.src);
        save(queues);
    });
    const reloaded = browser('alice');
    const exclusions = reloaded.readMarkedExclusions();
    const queues = reloaded.readMarkedQueues();
    assert.deepEqual([...exclusions], ['skip']);
    assert.deepEqual([...browser('bob').readMarkedExclusions()], []);
    assert.deepEqual(queues.map(queue => queue.images.map(item => item.src)), [['other'], []]);
    assert.deepEqual(queues[1].cleanup, [old]);
    assert.equal(collectTrackedMarks(queues[0], [old, skip, other], exclusions), false);

    await reloaded.withMarkedQueues((queues, save, excluded) => {
        excluded.delete(skip.src);
        for (const queue of queues) collectTrackedMarks(queue, [old, skip, other], excluded);
        save(queues);
    });
    assert.deepEqual(browser('alice').readMarkedQueues().map(queue => queue.images.map(item => item.src)), [['other', 'skip'], ['other']]);
});

test('a concurrent queue save cannot overwrite an exclusion on browsers without Web Locks', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const browser = () => createBrowserDelivery({ account: 'alice', storage, locks: null });
    await browser().withMarkedQueues(async (queues, save) => {
        await browser().withMarkedQueues((otherQueues, otherSave, exclusions) => {
            exclusions.add('skip');
            otherSave(otherQueues);
        });
        assert.throws(() => save(queues), { status: 409 });
    });
    assert.deepEqual([...browser().readMarkedExclusions()], ['skip']);
});
