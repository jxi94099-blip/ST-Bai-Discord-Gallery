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

test('concurrent fresh fingerprints commit in one batch, persist failures invalidate only the new cache rows', async t => {
    const folder=await mkdtemp(join(tmpdir(),'bai-receipt-batch-'));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    const user={directories:{root:folder,userImages:folder}};
    await writeFile(join(folder,'a.png'),'a');await writeFile(join(folder,'b.png'),'b');
    const databaseRows=new Map(),writes=[];
    let reads=0,failWrite=false;
    const inventory=createReceiptInventory({isDirectoryName:()=>true,isImageName:()=>true,failure:fail,
        async imageHashes(root,file){reads++;await delay(3);return {values:[hash(await readFile(file.path))]};},
        database:{fingerprint:(_,path)=>databaseRows.get(path),storeFingerprints:(_,rows)=>{
            if(failWrite)throw Error('simulated SQLite write failure');
            writes.push(rows.size);for(const [path,row] of rows)databaseRows.set(path,row);
        }},
    });
    const refs=['a.png','b.png'].map(fileName=>({folder:'',fileName}));
    const batch=new Map();
    const before=await Promise.all(refs.map(ref=>inventory.inspect(user,ref,batch)));
    assert.equal(batch.size,2);assert.equal(writes.length,0);
    inventory.persist(user,batch);
    assert.deepEqual(writes,[2]);assert.deepEqual(before.map(row=>row.values[0]),[hash('a'),hash('b')]);
    await Promise.all(refs.map(ref=>inventory.inspect(user,ref)));
    assert.equal(reads,2);
    await writeFile(join(folder,'a.png'),'new');
    const fresh=new Map();await inventory.inspect(user,refs[0],fresh);failWrite=true;
    assert.throws(()=>inventory.persist(user,fresh),/simulated/);
    failWrite=false;
    const result=await inventory.inspect(user,refs[0]);
    assert.deepEqual(result.values,[hash('new')]);assert.equal(reads,4);
    assert.deepEqual(writes,[2,1]);
});

test('an interrupted fingerprint batch cannot seed the next lookup before persistence',async t=>{
    const folder=await mkdtemp(join(tmpdir(),'bai-interrupted-'));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    const user={directories:{root:folder,userImages:folder}};
    await writeFile(join(folder,'a.png'),'a');
    let reads=0,writes=0;
    const inventory=createReceiptInventory({isDirectoryName:()=>true,isImageName:()=>true,failure:fail,
        async imageHashes(){reads++;return {values:[hash('a')]};},
        database:{fingerprint:()=>undefined,storeFingerprints:()=>{writes++;}},
    });
    const ref={folder:'',fileName:'a.png'};
    const discarded=new Map();
    await inventory.inspect(user,ref,discarded);
    await inventory.inspect(user,ref,discarded);
    assert.equal(reads,1);
    await inventory.inspect(user,ref);
    assert.equal(writes,1);
    assert.equal(reads,2);
});
