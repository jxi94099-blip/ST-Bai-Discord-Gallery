
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openGalleryDatabase } from '../server/bai-discord/gallery-database.mjs';
import { createReceiptInventory } from '../server/bai-discord/receipt-inventory.mjs';
import { imageReference } from '../server/bai-discord/intake.mjs';

const owner = 'f'.repeat(64);
const hash = 'a'.repeat(64);
const thread = '18446744073709551615';
const id = thread + ':' + hash;
const resolve = path => imageReference(path, 'http://gallery.internal');
const unsupported = () => Promise.reject(Object.assign(new Error('SQLite unavailable'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' }));

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'gallery-sqlite-'));
    let db;
    t.after(async () => { db?.close(); await rm(directory, { recursive: true, force: true }); });
    return {
        directory,
        async reopen() {
            db?.close();
            db = null;
            db = await openGalleryDatabase(directory);
            return db;
        },
    };
}

test('migrates pending and confirmed receipt data once, with isolated accounts and sending modes', async t => {
    const storage = await fixture(t);
    assert.equal(await openGalleryDatabase(storage.directory, { loadSQLite: unsupported }), null);
    let db = await storage.reopen();
    if (!db) { t.skip('Node.js without node:sqlite'); return; }
    const legacy = async () => ({ [id]: { pending: true, messageId: thread } });
    const ledger = await db.ledger(owner, 1, legacy);
    assert.deepEqual(ledger.get(id), { messageId: thread, pending: true });
    assert.equal(ledger.hasPending(thread), true);
    const other = await db.ledger('0'.repeat(64), 1, async () => ({}));
    const managed = await db.ledger(owner, 2, async () => ({}));
    assert.equal(other.hasThread(thread), false);
    assert.equal(managed.hasPending(thread), false);
    ledger.set(id, { reviewed: 'uploaded', messageId: thread });
    ledger.save();
    assert.equal(ledger.hasPending(thread), false);
    db = await storage.reopen();
    const restored = await db.ledger(owner, 1, legacy);
    assert.deepEqual(restored.get(id), { messageId: thread, reviewed: 'uploaded' });
    restored.delete(id);
    restored.save();
    db.reclaimDigests();
    db = await storage.reopen();
    assert.equal((await db.ledger(owner, 1, legacy)).get(id), undefined);
    await assert.rejects(openGalleryDatabase(storage.directory, { loadSQLite: unsupported }), /node:sqlite/);
});

test('restores exact gallery order, targets and rule history across restarts', async t => {
    const storage = await fixture(t);
    let db = await storage.reopen();
    if (!db) { t.skip('Node.js without node:sqlite'); return; }
    const photo = name => ({
        ...resolve('/user/images/' + name + '.png'), source: 'bai', sourceLabel: '柏宝绘', role: '角色', chatId: '', kind: 'generated',
    });
    const pictures = ['First', 'Second', 'Third'].map(photo);
    const user = { directories: { root: 'tavern' } };
    const state = { user, images: pictures, targets: [{ id: 'post', label: '帖子' }], webhooks: {}, queues: [{
        enabled: true, images: [pictures[0]], rules: [{ role: '角色', source: 'bai', seen: [...pictures.map(image => image.src), '/user/images/removed.png'] }],
    }], revision: 12, queueRevision: 3 };
    db.storeLibrary(owner, state);
    state.images = [pictures[2], pictures[0]];
    db.storeLibrary(owner, state);
    db = await storage.reopen();
    assert.deepEqual(db.readLibrary(owner, resolve), state);
    assert.deepEqual(db.libraryUsers(), [user]);
    assert.deepEqual(db.readDelivery(owner), { targets: state.targets, webhooks: {} });
});

test('reuses fingerprints after restart and rereads a changed original', async t => {
    const storage = await fixture(t);
    let db = await storage.reopen();
    if (!db) { t.skip('Node.js without node:sqlite'); return; }
    const userImages = join(storage.directory, 'images');
    await mkdir(userImages);
    const fileName = 'image.png';
    const file = join(userImages, fileName);
    await writeFile(file, 'first');
    const user = { directories: { root: storage.directory, userImages } };
    let reads = 0;
    const createInventory = database => createReceiptInventory({
        database, isImageName: name => name.endsWith('.png'), isDirectoryName: () => true,
        imageHashes: async () => ({ values: [(++reads === 1 ? 'a' : 'b').repeat(64)] }),
        failure: (status, message) => Object.assign(new Error(message), { status }),
    });
    assert.equal((await createInventory(db).inspect(user, { folder: '', fileName })).values[0], hash);
    db = await storage.reopen();
    assert.deepEqual((await createInventory(db).scan(user)).hashes, [hash]);
    assert.equal(reads, 1);
    await writeFile(file, 'a replacement with another size');
    assert.deepEqual((await createInventory(db).inspect(user, { folder: '', fileName })).values, ['b'.repeat(64)]);
    assert.equal(reads, 2);
});

test('delete guard reads fresh account metadata without exposing images, rules or credentials', async t => {
    const storage = await fixture(t);
    const db = await storage.reopen();
    if (!db) { t.skip('Node.js without node:sqlite'); return; }
    const state = { mode: 'vps', protected: ['a'], revision: 4, queueRevision: 3 };
    const write = () => db.storeLibrary(owner, { ...state, images: [], queues: [], webhooks: { fixture: true } });
    write();
    assert.deepEqual(db.readDeleteGuard(owner), state);
    assert.equal(db.readDeleteGuard('c'.repeat(64)), null);
    state.mode = 'browser';
    state.protected.push('b');
    state.revision++;
    state.queueRevision++;
    write();
    assert.deepEqual(db.readDeleteGuard(owner), state);
});
