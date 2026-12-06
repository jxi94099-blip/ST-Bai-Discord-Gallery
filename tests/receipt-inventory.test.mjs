import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createReceiptInventory } from '../server/bai-discord/receipt-inventory.mjs';

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('receipt inventory responds before reads, keeps copies, and only rehashes changed files', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'bai-receipt-inventory-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const copies = join(folder, 'copies');
    await mkdir(copies);
    const profile = { directories: { root: folder, userImages: folder } };
    const other = { directories: { root: copies, userImages: copies } };
    await writeFile(join(folder, 'A.png'), 'one');
    await writeFile(join(copies, 'A.png'), 'one');
    await writeFile(join(folder, 'oversized.png'), 'large');
    const reads = [];
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    let blockReads = true;
    const inventory = createReceiptInventory({
        isDirectoryName: () => true, isImageName: name => name.endsWith('.png'), failure: fail,
        async imageHashes(root, file) {
            if (blockReads) await gate;
            reads.push(file.path);
            const value = await readFile(file.path, 'utf8');
            if (value === 'large') throw fail(413, 'large image');
            return { values: [hash(value)] };
        },
    });
    async function complete() {
        for (let i = 0; i < 35; i++) {
            const state = inventory.status(profile, true);
            if (state.phase !== 'reading' && state.phase !== 'verifying') return state;
            await delay(12);
        }
        assert.fail('background scan did not finish');
    }
    const initial = inventory.start(profile, { lane: 'browser' });
    assert.equal(initial.phase, 'reading');
    assert.equal(inventory.start(profile, { lane: 'browser' }).id, initial.id);
    assert.equal(inventory.status(other).phase, 'idle');
    assert.deepEqual(reads, []);
    blockReads = false;
    resume();
    assert.deepEqual(await complete(), {
        id: initial.id, lane: 'browser', phase: 'complete', checked: 3, skipped: 1, error: undefined, hashes: [hash('one')],
    });
    assert.throws(() => inventory.completed(other, initial.id, 'browser'), { code: 'inventory-expired' });
    assert.throws(() => inventory.completed(profile, initial.id, 'managed'), { code: 'inventory-expired' });
    assert.equal(reads.length, 3);
    await rm(join(folder, 'A.png'));
    inventory.start(profile, { lane: 'browser' });
    assert.deepEqual((await complete()).hashes, [hash('one')]);
    assert.equal(reads.length, 3);
    await writeFile(join(copies, 'A.png'), 'two');
    inventory.start(profile, { lane: 'browser' });
    assert.deepEqual((await complete()).hashes, [hash('two')]);
    assert.equal(reads.length, 4);
});

test('failed read reports the file and does not issue a cleanup ticket', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'bai-receipt-error-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const profile = { directories: { root: folder, userImages: folder } };
    await writeFile(join(folder, 'blocked.png'), 'data');
    const inventory = createReceiptInventory({
        isDirectoryName: () => true, isImageName: () => true, failure: fail,
        imageHashes: async () => { throw new Error('read denied'); },
    });
    const { id } = inventory.start(profile, { lane: 'browser' });
    for (let i = 0; i < 35 && inventory.status(profile).phase !== 'failed'; i++) await delay(12);
    const result = inventory.status(profile, true);
    assert.equal(result.phase, 'failed');
    assert.match(result.error, /blocked\.png/);
    assert.equal(result.hashes, undefined);
    assert.throws(() => inventory.completed(profile, id, 'browser'), { code: 'inventory-expired' });
});
