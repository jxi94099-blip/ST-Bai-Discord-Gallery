import { access, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const persist = value => deflateRawSync(JSON.stringify(value));
const restore = value => JSON.parse(inflateRawSync(value).toString());
const receiptId = /^(\d{17,20}):([a-f0-9]{64})$/;
const maxSigned = 9223372036854775807n;
const discordId = value => {
    if (typeof value !== 'string' || !/^[1-9]\d{16,19}$/.test(value)) return value ?? null;
    const number = BigInt(value);
    return number <= maxSigned ? number : value;
};

export async function openGalleryDatabase(directory, { loadSQLite = () => import('node:sqlite') } = {}) {
    const file = join(directory, 'gallery.sqlite');
    let DatabaseSync;
    try { ({ DatabaseSync } = await loadSQLite()); }
    catch (error) {
        if (!['ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_MODULE_NOT_FOUND'].includes(error.code)) throw error;
        const migrated = await access(file).then(() => true, failure => {
            if (failure.code === 'ENOENT') return false;
            throw failure;
        });
        if (migrated) throw new Error('图库投递已有 SQLite 记录，请使用支持 node:sqlite 的 Node.js 启动，以免重新发送旧图片。');
        return null;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await open(file, 'a', 0o600).then(handle => handle.close());
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=250;');
        db.exec(
            'CREATE TABLE IF NOT EXISTS profiles(id INTEGER PRIMARY KEY, key BLOB NOT NULL UNIQUE);' +
            'CREATE TABLE IF NOT EXISTS digests(bytes BLOB PRIMARY KEY CHECK(length(bytes)=32), id INTEGER NOT NULL UNIQUE) WITHOUT ROWID;' +
            'CREATE TABLE IF NOT EXISTS receipts(owner INTEGER NOT NULL, lane INTEGER NOT NULL, thread NOT NULL, digest INTEGER NOT NULL REFERENCES digests(id), message, flags INTEGER NOT NULL, PRIMARY KEY(owner,lane,thread,digest)) WITHOUT ROWID;' +
            'CREATE INDEX IF NOT EXISTS pending_receipts ON receipts(owner,lane,thread) WHERE flags & 1 = 1;' +
            'CREATE TABLE IF NOT EXISTS migrated(owner INTEGER NOT NULL, lane INTEGER NOT NULL, PRIMARY KEY(owner,lane)) WITHOUT ROWID;' +
            'CREATE TABLE IF NOT EXISTS libraries(owner INTEGER PRIMARY KEY, value BLOB NOT NULL);' +
            'CREATE TABLE IF NOT EXISTS labels(id INTEGER PRIMARY KEY, owner INTEGER NOT NULL, value TEXT NOT NULL, UNIQUE(owner,value));' +
            'CREATE TABLE IF NOT EXISTS image_paths(id INTEGER PRIMARY KEY, owner INTEGER NOT NULL, path TEXT NOT NULL, UNIQUE(owner,path));' +
            'CREATE TABLE IF NOT EXISTS gallery_images(owner INTEGER NOT NULL, path INTEGER NOT NULL REFERENCES image_paths(id), source INTEGER NOT NULL REFERENCES labels(id), label INTEGER NOT NULL REFERENCES labels(id), role INTEGER NOT NULL REFERENCES labels(id), chat INTEGER NOT NULL REFERENCES labels(id), kind INTEGER NOT NULL, PRIMARY KEY(owner,path)) WITHOUT ROWID;' +
            'CREATE TABLE IF NOT EXISTS queues(owner INTEGER NOT NULL, slot INTEGER NOT NULL, value BLOB NOT NULL, PRIMARY KEY(owner,slot)) WITHOUT ROWID;' +
            'CREATE TABLE IF NOT EXISTS fingerprints(owner INTEGER NOT NULL, path TEXT NOT NULL, stamp TEXT NOT NULL, raw INTEGER REFERENCES digests(id), clean INTEGER REFERENCES digests(id), invalid INTEGER NOT NULL, PRIMARY KEY(owner,path)) WITHOUT ROWID;'
        );
    } catch (error) { db.close(); throw error; }

    const statement = sql => db.prepare(sql);
    const profiles = statement('SELECT id FROM profiles WHERE key=?');
    const addProfile = statement('INSERT INTO profiles(key) VALUES(?) ON CONFLICT DO NOTHING');
    const digests = statement('SELECT id FROM digests WHERE bytes=?');
    const addDigest = statement('INSERT INTO digests(bytes,id) VALUES(?,(SELECT COALESCE(MAX(id),0)+1 FROM digests)) ON CONFLICT DO NOTHING');
    const labelFind = statement('SELECT id FROM labels WHERE owner=? AND value=?');
    const labelAdd = statement('INSERT INTO labels(owner,value) VALUES(?,?) ON CONFLICT DO NOTHING');
    const pathFind = statement('SELECT id FROM image_paths WHERE owner=? AND path=?');
    const pathAdd = statement('INSERT INTO image_paths(owner,path) VALUES(?,?) ON CONFLICT DO NOTHING');
    const pathValue = statement('SELECT path FROM image_paths WHERE owner=? AND id=?');
    const migrated = statement('SELECT 1 FROM migrated WHERE owner=? AND lane=?');
    const markMigrated = statement('INSERT INTO migrated VALUES(?,?) ON CONFLICT DO NOTHING');
    const readReceipt = statement('SELECT CAST(message AS TEXT) AS message, flags FROM receipts WHERE owner=? AND lane=? AND thread=? AND digest=?');
    const writeReceipt = statement('INSERT INTO receipts VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET message=excluded.message, flags=excluded.flags');
    const deleteReceipt = statement('DELETE FROM receipts WHERE owner=? AND lane=? AND thread=? AND digest=?');
    const allReceipts = statement('SELECT CAST(r.thread AS TEXT) AS thread, hex(d.bytes) AS digest, CAST(r.message AS TEXT) AS message, r.flags FROM receipts r JOIN digests d ON d.id=r.digest WHERE r.owner=? AND r.lane=?');
    const pendingThread = statement('SELECT 1 FROM receipts WHERE owner=? AND lane=? AND thread=? AND flags & 1 = 1 LIMIT 1');
    const threadExists = statement('SELECT 1 FROM receipts WHERE owner=? AND lane=? AND thread=? LIMIT 1');

    function transaction(action) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = action();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    function profile(key) {
        if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('图库账号键无效。');
        const binary = Buffer.from(key, 'hex');
        let row = profiles.get(binary);
        if (!row) { addProfile.run(binary); row = profiles.get(binary); }
        return row.id;
    }
    function digestId(hash, create = false) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('图片指纹无效。');
        const bytes = Buffer.from(hash, 'hex');
        let row = digests.get(bytes);
        if (!row && create) { addDigest.run(bytes); row = digests.get(bytes); }
        return row?.id;
    }
    function intern(find, add, owner, value) {
        let row = find.get(owner, value);
        if (!row) { add.run(owner, value); row = find.get(owner, value); }
        return row.id;
    }
    function decodeReceipt(row) {
        if (!row) return undefined;
        return {
            ...(row.message !== null && { messageId: row.message }),
            ...(row.flags & 1 && { pending: true }),
            ...(row.flags & 2 && { reviewed: 'new' }),
            ...(row.flags & 4 && { reviewed: 'uploaded' }),
        };
    }
    function write(owner, lane, key, value) {
        const match = receiptId.exec(key);
        if (!match) return;
        const digest = digestId(match[2], value !== undefined);
        if (!digest) return;
        const thread = discordId(match[1]);
        if (!value) { deleteReceipt.run(owner,lane,thread,digest); return; }
        const flags = Number(value.pending === true) | (value.reviewed === 'new' ? 2 : value.reviewed === 'uploaded' ? 4 : 0);
        writeReceipt.run(owner,lane,thread,digest,discordId(value.messageId),flags);
    }
    function ledger(key, lane, loadLegacy) {
        const owner = profile(key);
        return (async () => {
            if (!migrated.get(owner,lane)) {
                const legacy = await loadLegacy();
                transaction(() => {
                    if (migrated.get(owner,lane)) return;
                    for (const [id, value] of Object.entries(legacy ?? {})) {
                        if (value && typeof value === 'object') write(owner,lane,id,value);
                    }
                    markMigrated.run(owner,lane);
                });
            }
            const staged = new Map();
            return {
                get(id) {
                    if (staged.has(id)) return staged.get(id);
                    const match = receiptId.exec(id);
                    if (!match) return undefined;
                    const digest = digestId(match[2]);
                    return digest && decodeReceipt(readReceipt.get(owner,lane,discordId(match[1]),digest));
                },
                set(id, value) { staged.set(id, value); },
                delete(id) { staged.set(id, undefined); },
                entries() {
                    const result = new Map(allReceipts.all(owner,lane).map(row => [
                        row.thread + ':' + row.digest.toLowerCase(), decodeReceipt(row),
                    ]));
                    for (const [id, value] of staged) {
                        if (value === undefined) result.delete(id);
                        else result.set(id, value);
                    }
                    return [...result];
                },
                hasPending(thread) { return Boolean(pendingThread.get(owner, lane, discordId(thread))); },
                hasThread(thread) { return Boolean(threadExists.get(owner,lane,discordId(thread))); },
                save() {
                    if (!staged.size) return;
                    transaction(() => { for (const [id,value] of staged) write(owner,lane,id,value); });
                    staged.clear();
                },
            };
        })();
    }

    const loadLibrary = statement('SELECT value FROM libraries WHERE owner=?');
    const listLibraries = statement('SELECT value FROM libraries');
    const saveLibrary = statement('INSERT INTO libraries VALUES(?,?) ON CONFLICT DO UPDATE SET value=excluded.value');
    const pictures = statement('SELECT g.path AS id, p.path, g.kind, s.value AS source, l.value AS label, r.value AS role, c.value AS chat FROM gallery_images g JOIN image_paths p ON p.id=g.path JOIN labels s ON s.id=g.source JOIN labels l ON l.id=g.label JOIN labels r ON r.id=g.role JOIN labels c ON c.id=g.chat WHERE g.owner=? ORDER BY g.path');
    const addPicture = statement('INSERT INTO gallery_images VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET source=excluded.source,label=excluded.label,role=excluded.role,chat=excluded.chat,kind=excluded.kind');
    const removePicture = statement('DELETE FROM gallery_images WHERE owner=? AND path=?');
    const queues = statement('SELECT slot,value FROM queues WHERE owner=? ORDER BY slot');
    const putQueue = statement('INSERT INTO queues VALUES(?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value');
    const pruneQueues = statement('DELETE FROM queues WHERE owner=? AND slot>=?');
    const kindNames = ['folder','manual','generated'];

    function compressSeen(owner, seen, ids) {
        const ranges = [];
        for (const pathname of seen ?? []) {
            if (typeof pathname !== 'string') continue;
            const id = ids.get(pathname) ?? intern(pathFind, pathAdd, owner, pathname);
            const last = ranges.at(-1);
            if (last && last[0] + last[1] === id) last[1]++;
            else ranges.push([id, 1]);
        }
        return ranges;
    }

    // Scope path IDs and persisted sort order to the exact loaded inventory.
    // Only explicit queue-only commits may reuse them under the account lock.
    const loaded = new WeakMap();
    function readLibrary(key, reference) {
        const owner = profile(key);
        const row = loadLibrary.get(owner);
        if (!row) return null;
        const state = restore(row.value);
        const locations = pictures.all(owner);
        const resolvedPaths = new Map(locations.map(item=>[item.id,item.path]));
        const pathFromId = id => {
            if (!resolvedPaths.has(id)) resolvedPaths.set(id,pathValue.get(owner,id)?.path);
            return resolvedPaths.get(id);
        };
        const byId = new Map(locations.map(item => [item.id, item]));
        const order = state.imageOrder;
        delete state.imageOrder;
        const ordered = order ? order.map(id => byId.get(id)).filter(Boolean) : locations;
        state.images = ordered.map(item => ({
            ...reference(item.path), source: item.source, sourceLabel: item.label, role: item.role, chatId: item.chat, kind: kindNames[item.kind],
        }));
        loaded.set(state.images, { owner, order, ids: new Map(locations.map(item => [item.path, item.id])) });
        state.queues = queues.all(owner).map(row => {
            const queue = restore(row.value);
            for (const rule of queue.rules) rule.seen = rule.seen.flatMap(([first,length]) =>
                Array.from({length}, (_,i)=>pathFromId(first+i)).filter(Boolean));
            return queue;
        });
        return state;
    }

    function storeLibrary(key,state,queueOnly = false) {
        const owner = profile(key);
        const {images,queues: nextQueues,...metadata} = state;
        let saved;
        transaction(()=>{
            const snapshot = queueOnly && loaded.get(images);
            const ids = snapshot?.owner === owner ? snapshot.ids : new Map();
            if (snapshot?.owner === owner) {
                if (snapshot.order) metadata.imageOrder = snapshot.order;
            } else {
                const previous = new Map(pictures.all(owner).map(row => [row.path, row]));
                const imageOrder = [];
                for (const image of images) {
                    const found = previous.get(image.src);
                    previous.delete(image.src);
                    const id = found?.id ?? intern(pathFind, pathAdd, owner, image.src);
                    imageOrder.push(id);
                    ids.set(image.src, id);
                    const kind = kindNames.indexOf(image.kind);
                    if (found && found.source===image.source && found.label===image.sourceLabel && found.role===image.role &&
                        found.chat===image.chatId && found.kind===kind) continue;
                    addPicture.run(owner, id,
                        ...[image.source, image.sourceLabel, image.role, image.chatId].map(value=>intern(labelFind,labelAdd,owner,value ?? '')),kind);
                }
                for (const {id} of previous.values()) removePicture.run(owner,id);
                if (imageOrder.some((id, i) => i > 0 && imageOrder[i - 1] > id)) metadata.imageOrder = imageOrder;
            }
            saved = { owner, ids, order: metadata.imageOrder };
            const oldQueues = new Map(queues.all(owner).map(row=>[row.slot,Buffer.from(row.value)]));
            for (const [slot,queue] of nextQueues.entries()) {
                const value = persist({...queue,rules:queue.rules.map(rule=>({...rule,seen:compressSeen(owner,rule.seen,ids)}))});
                if (!oldQueues.get(slot)?.equals(value)) putQueue.run(owner,slot,value);
            }
            pruneQueues.run(owner,nextQueues.length);

            saveLibrary.run(owner, persist(metadata));
        });
        loaded.set(images, saved);
    }

    const findFingerprint = statement('SELECT f.stamp, hex(raw.bytes) AS raw, hex(clean.bytes) AS clean, f.invalid FROM fingerprints f LEFT JOIN digests raw ON raw.id=f.raw LEFT JOIN digests clean ON clean.id=f.clean WHERE f.owner=? AND f.path=?');
    const storeFingerprint = statement('INSERT INTO fingerprints VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET stamp=excluded.stamp,raw=excluded.raw,clean=excluded.clean,invalid=excluded.invalid');
    const enumerateFingerprints = statement('SELECT path FROM fingerprints WHERE owner=?');
    const deleteFingerprint = statement('DELETE FROM fingerprints WHERE owner=? AND path=?');
    function fingerprint(key, path) {
        const row = findFingerprint.get(profile(key),path);
        return row && { stamp:row.stamp, values:[row.raw,row.clean].filter(Boolean).map(v=>v.toLowerCase()), invalid:Boolean(row.invalid) };
    }
    function storeFingerprints(key, rows, complete = false) {
        const owner = profile(key);
        transaction(() => {
            if (complete) {
                for (const item of enumerateFingerprints.all(owner)) {
                    if (!rows.has(item.path)) deleteFingerprint.run(owner,item.path);
                }
            }
            for (const [path,row] of rows) {
                const existing = findFingerprint.get(owner,path);
                if (existing?.stamp === row.stamp && Boolean(existing.invalid) === Boolean(row.invalid)) continue;
                const [raw,clean] = row.values.map(hash=>digestId(hash,true));
                storeFingerprint.run(owner,path,row.stamp,raw ?? null,clean ?? null,Number(Boolean(row.invalid)));
            }
        });
    }
    return {
        ledger, readLibrary, storeLibrary, fingerprint, storeFingerprints,
        // Read committed metadata for each deletion wave. Avoid reconstructing
        // all pictures and expanding every rule's seen ranges for this check.
        readDeleteGuard(key) {
            const row = loadLibrary.get(profile(key));
            if (!row) return null;
            const { mode, protected: paths, revision, queueRevision } = restore(row.value);
            return { mode, protected: paths, revision, queueRevision };
        },
        readDelivery(key) {
            const row = loadLibrary.get(profile(key));
            if (!row) return null;
            const { targets, webhooks } = restore(row.value);
            return { targets, webhooks };
        },
        libraryUsers: () => listLibraries.all().map(row=>restore(row.value).user),
        reclaimDigests() {
            db.exec('DELETE FROM digests WHERE id NOT IN (SELECT digest FROM receipts UNION SELECT raw FROM fingerprints WHERE raw IS NOT NULL UNION SELECT clean FROM fingerprints WHERE clean IS NOT NULL);');
            db.exec('PRAGMA incremental_vacuum(64);');
        },
        close: () => db.close(),
    };
}

export function jsonReceipts(legacy, save) {
    return {
        get: id => legacy[id],
        set(id,value) { legacy[id] = value; },
        delete(id) { delete legacy[id]; },
        entries: () => Object.entries(legacy),
        hasPending: thread => Object.entries(legacy).some(([key, value]) => key.startsWith(thread + ':') && value?.pending),
        hasThread: thread => Object.keys(legacy).some(id => id.startsWith(thread + ':')),
        save: () => save(legacy),
    };
}
