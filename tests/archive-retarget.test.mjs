import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveEligible, archiveView, bindArchiveMarks, boundArchiveThread, routeConsent, visibleRouteChanges } from '../archive-marks.js';
import { createBrowserDelivery } from '../browser-delivery.js';
import { roleDistributionTarget } from '../marked-queues.js';
import { createLibrary } from '../server/bai-discord/library.mjs';
import { samplePng } from './fixtures/stealth-png.mjs';

const image = { src: '/user/images/A/illust.png', folder: 'A', fileName: 'illust.png',
    source: 'starmap', sourceLabel: 'StarMap', kind: 'generated', chatId: 'archive-A', role: 'A' };
const first = { id: 'a', label: 'A', threadId: '111111111111111111', guildId: '555555555555555555', webhookId: 'hook', roleNames: ['A'] };
const next = { ...first, id: 'b', label: 'B', threadId: '222222222222222222' };
const bytes = samplePng();
const rawHash = createHash('sha256').update(bytes).digest('hex');
const archive = archiveView(image.chatId, [image]);
const makeQueue = () => ({ targetId: roleDistributionTarget.id, threadId: '', images: [{ ...image }], rules: [], enabled: false });
const consentFor = queue => routeConsent(queue, visibleRouteChanges(queue, [next], archive, new Set()));

test('browser retarget requires consent and keeps old receipts, changed originals and old attempts safe', async () => {
    for (const reason of ['', 'receipt', 'original', 'pinned']) {
        const queue = makeQueue();
        await bindArchiveMarks([queue], archive, [first], new Set(), async () => rawHash);
        if (reason === 'pinned') queue.images[0].markedRoute = { id: first.id, threadId: first.threadId };
        assert.equal(archiveEligible(queue.images[0], archive, next), false);
        const key = 'bai-discord/browser-v2/fixture';
        const receipts = reason === 'receipt' ? { [first.threadId + ':' + rawHash]: { pending: true } } : {};
        const values = new Map([[key, JSON.stringify({ targets: [next], receipts,
            webhooks: { hook: { url: 'https://discord.com/api/webhooks/123456789012345678/fake_test_token' } } })],
        [key + '/marked-queues', JSON.stringify([queue])]]);
        const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
        const browser = createBrowserDelivery({ account: 'fixture', storage,
            fetchGallery: async () => new Response(reason === 'original' ? samplePng({ text: false }) : bytes),
            fetchDiscord: () => assert.fail('retarget should not submit an upload') });
        await browser.withMarkedQueues(async (queues, save) => {
            if (reason === 'pinned') {
                assert.deepEqual(visibleRouteChanges(queues[0], [next], archive, new Set()), []);
                return;
            }
            const consent = consentFor(queues[0]);
            assert.equal(consent.items.length, 1);
            assert.deepEqual(await save(queues, { archive, consent }), {
                moved: reason ? 0 : 1, receipts: Number(reason === 'receipt'), unavailable: Number(reason === 'original'),
            });
        });
        const [saved] = browser.readMarkedQueues();
        assert.equal(saved.enabled, !reason);
        assert.equal(boundArchiveThread(saved.images[0]), reason ? first.threadId : next.threadId);
        if (!reason) assert.deepEqual(saved.images[0].archiveMark.priorThreads, [first.threadId]);
    }
});

test('VPS retarget persists the confirmed route and checks both posts under the current queue revision', async t => {
    const root = await mkdtemp(join(tmpdir(), 'bai-retarget-'));
    const user = { directories: { root, userImages: root } };
    let pending = true;
    const gallery = createLibrary({ storageDirectory: root, active: new Set(), validateFile: async () => ({ bytes }),
        readOriginalHash: async () => rawHash, failure: (status, message) => Object.assign(new Error(message), { status }),
        deliver: async state => ({ targets: state.targets, receipt: async target => ({ rawHash, pending: pending && target.threadId === first.threadId }),
            send: () => assert.fail('single-image retarget should not submit an upload') }) });
    t.after(async () => { await gallery.close(); await rm(root, { recursive: true, force: true }); });
    const initial = await gallery.replaceArchive(user, { chatId: image.chatId, images: [image] });
    const marked = await gallery.syncRuntime(user, { mode: 'vps', queueRevision: initial.queueRevision, queues: [makeQueue()],
        excluded: [], protected: [], targets: [first], webhooks: {} });
    const settings = await gallery.syncRuntime(user, { mode: 'vps', settingsOnly: true, queueRevision: marked.queueRevision,
        queues: [], excluded: [], protected: [], targets: [next], webhooks: {} });
    const command = { mode: 'vps', queueRevision: settings.queueRevision, routeConsent: consentFor(settings.queues[0]) };
    await assert.rejects(gallery.syncRuntime(user, { ...command, queueRevision: settings.queueRevision - 1 }), { status: 409 });
    const refused = await gallery.syncRuntime(user, command);
    assert.deepEqual(refused.routeResult, { moved: 0, receipts: 1, unavailable: 0 });
    assert.equal(refused.queues[0].enabled, false);
    pending = false;
    const retargeted = await gallery.syncRuntime(user, command);
    assert.deepEqual(retargeted.routeResult, { moved: 1, receipts: 0, unavailable: 0 });
    const [saved] = (await gallery.load(user)).queues;
    assert.equal(saved.enabled, true);
    assert.equal(archiveEligible(saved.images[0], archive, next), true);
    assert.deepEqual(saved.images[0].archiveMark.priorThreads, [first.threadId]);
    await assert.rejects(gallery.syncRuntime(user, command), { status: 409 });
});
