import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { imagePath } from './intake.mjs';
import { setImmediate } from 'node:timers/promises';

const cacheAccounts = 8;
const cacheFiles = 25_000;
const resultLifetime = 45_000;
const jobLifetime = 10 * 60_000;
const invalidImage = new Set([413, 415]);

export function createReceiptInventory({ isDirectoryName, isImageName, imageHashes, failure, database }) {
    const caches = new Map();
    const jobs = new Map();

    function remember(root, snapshot) {
        if (snapshot.size > cacheFiles) return;
        caches.delete(root);
        caches.set(root, snapshot);
        if (caches.size > cacheAccounts) caches.delete(caches.keys().next().value);
    }

    async function* images(root, signal, folders = []) {
        signal.throwIfAborted();
        const directory = join(root, ...folders);
        if (await realpath(directory) !== directory) throw failure(409, '图库目录在核对期间发生变化。', 'inventory-changed');
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            signal.throwIfAborted();
            if (!isDirectoryName(entry.name)) continue;
            if (entry.isDirectory()) {
                if (folders.length < 8) yield* images(root, signal, [...folders, entry.name]);
                continue;
            }
            if (!isImageName(entry.name) || entry.isSymbolicLink()) continue;
            if (entry.isFile()) yield { folder: folders.join('/'), fileName: entry.name, path: join(directory, entry.name) };
        }
    }

    async function* imageGroups(root, signal, width) {
        let batch = [];
        for await (const file of images(root, signal)) {
            batch.push(file);
            if (batch.length === width) { yield batch; batch = []; }
        }
        if (batch.length) yield batch;
    }

    async function fingerprint(file) {
        const info = await lstat(file.path, { bigint: true });
        if (!info.isFile()) throw failure(409, '扫描期间有图片路径发生变化，上传记录已保留。', 'inventory-changed');
        return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    }

    function scanError(error, current, signal) {
        if (signal.aborted) return failure(408, '核对图库超时，能确认的图片指纹已缓存，请重新清理。', 'inventory-timeout');
        if (error.status === 404 || ['ENOENT', 'ENOTDIR', 'ESTALE'].includes(error.code)) {
            return failure(409, '扫描期间图库发生了变化，上传记录已保留。', 'inventory-changed');
        }
        if (error.status && error.code?.startsWith('inventory-')) return error;
        return failure(409, (current ? 'VPS 无法读取图片「' + [current.folder, current.fileName].filter(Boolean).join('/') + '」。'
            : 'VPS 无法读取图库目录。') + ' 上传记录已保留。', 'inventory-unreadable');
    }

    async function scan(user, { signal = AbortSignal.timeout(40_000), allowInvalid = false, includeRaw = false, onProgress = () => {} } = {}) {
        const root = await realpath(user.directories.userImages).catch(error => { throw scanError(error, null, signal); });
        const key = owner(user);
        const previous = caches.get(key) ?? new Map();
        const snapshot = new Map();
        const hashes = new Set();
        let skipped = 0;
        let count = 0;
        let current;
        try {
            // Limit transient image memory to two originals per scan.
            // The verification pass does stat only and can run wider.
            for await (const batch of imageGroups(root, signal, 2)) {
                const group = await Promise.allSettled(batch.map(async file => {
                    const stamp = await fingerprint(file);
                    let row = previous.get(file.path);
                    if (row?.stamp !== stamp) row = database?.fingerprint(key, file.path);
                    if (row?.stamp !== stamp || (includeRaw && row.invalid && !row.values.length)) {
                        try {
                            row = { stamp, ...await imageHashes(root, file, allowInvalid || includeRaw) };
                        } catch (error) {
                            if (!allowInvalid || !invalidImage.has(error.status)) throw error;
                            row = { stamp, values: [], invalid: true };
                        }
                    }
                    return row;
                }));
                for (const [i, result] of group.entries()) {
                    current = batch[i];
                    if (result.status === 'rejected') throw result.reason;
                    const row = result.value;
                    if (row.invalid) {
                        // Auto cleanup can count the actual bytes of a malformed
                        // but readable file. Never silently omit a file whose
                        // raw hash could not be obtained (permissions/size).
                        if (!allowInvalid && !(includeRaw && row.values?.length
                            && row.values.every(hash => /^[a-f0-9]{64}$/.test(hash)))) {
                            throw failure(409, '图库尚未完整核对，上传记录已保留。', 'inventory-unreadable');
                        }
                        skipped++;
                    }
                    for (const hash of row.values) hashes.add(hash);
                    snapshot.set(current.path, row);
                    count++;
                    if (count % 12 === 0) {
                        onProgress({ checked: count, skipped, phase: 'reading' });
                        await setImmediate(undefined, { signal });
                    }
                }
            }
            remember(key, snapshot);
            current = null;
            onProgress({ checked: count, skipped, phase: 'verifying' });
            let verified = 0;
            for await (const batch of imageGroups(root, signal, 8)) {
                const stamps = await Promise.allSettled(batch.map(fingerprint));
                for (const [i, result] of stamps.entries()) {
                    if (result.status === 'rejected') throw result.reason;
                    if (snapshot.get(batch[i].path)?.stamp !== result.value) {
                        throw failure(409, '扫描期间图库发生了变化，上传记录已保留。', 'inventory-changed');
                    }
                    verified++;
                }
            }
            if (verified !== count) throw failure(409, '扫描期间图库发生了变化，上传记录已保留。', 'inventory-changed');
            database?.storeFingerprints(key, snapshot, true);
            return { hashes: [...hashes], checked: count, skipped };
        } catch (error) {
            if (snapshot.size) remember(key, new Map([...previous, ...snapshot]));
            if (!allowInvalid) throw failure(409, '图库尚未完整核对，上传记录已保留。');
            throw scanError(error, current, signal);
        }
    }

    const owner = user => createHash('sha256').update(user.directories.root).digest('hex');
    async function inspect(user, reference, fingerprints) {
        const { folder, fileName } = reference ?? {};
        try { imagePath(folder, fileName); }
        catch { throw failure(400, '图库图片路径无效。'); }
        const root = await realpath(user.directories.userImages);
        const path = join(root, ...(folder ? folder.split('/') : []), fileName);
        const file = { folder, fileName, path };
        if (await realpath(path) !== path) throw failure(400, '图库图片路径无效。');
        const key = owner(user);
        const stamp = await fingerprint(file);
        const cache = caches.get(key) ?? new Map();
        let row = cache.get(path);
        if (row?.stamp !== stamp) row = database?.fingerprint(key, path);
        if (row?.stamp !== stamp || row.invalid) {
            row = { stamp, ...await imageHashes(root, file, false) };
            if (await fingerprint(file) !== stamp) throw failure(409, '原图已变更，请重新核对。');
            if (database && fingerprints) fingerprints.set(path, row);
            else if (database) database.storeFingerprints(key, new Map([[path, row]]));
        }
        // Concurrent checks for one user can complete in either order.
        // Merge into the latest bounded cache, never lose a sibling's result.
        const latest = caches.get(key) ?? cache;
        if (latest.size < cacheFiles || latest.has(path)) {
            latest.set(path, row);
            remember(key, latest);
        }
        return { ...row, size: Number(stamp.split(':')[2]) };
    }

    function persist(user, fingerprints) {
        if (!database || !fingerprints.size) return;
        const key = owner(user);
        try { database.storeFingerprints(key, fingerprints); }
        catch (error) {
            // A failed transaction is not evidence; keep the error visible
            // and do not serve newly cached failed rows on the next request.
            const cache = caches.get(key);
            if (cache) for (const [path,row] of fingerprints) {
                if (cache.get(path)?.stamp === row.stamp) cache.delete(path);
            }
            throw error;
        }
    }

    const status = (user, withHashes = false) => {
        const job = jobs.get(owner(user));
        if (!job || (job.finished && Date.now() - job.finished > resultLifetime)) return { phase: 'idle' };
        const { id, lane, phase, checked, skipped, error } = job;
        const publicResult = { id, lane, phase, checked, skipped, error };
        if (phase === 'complete' && withHashes) publicResult.hashes = job.hashes;
        return publicResult;
    };

    function start(user, { lane, receipts }) {
        const key = owner(user);
        const now = Date.now();
        for (const [key, job] of jobs) {
            if (job.finished && now - job.finished > resultLifetime) jobs.delete(key);
        }
        const active = jobs.get(key);
        if (active && !active.finished) {
            if (active.lane !== lane) throw failure(409, '另一种发送方式正在核对图库，请稍后再试。', 'inventory-busy');
            return status(user);
        }
        if (jobs.size >= cacheAccounts && !active) throw failure(503, '服务器正在核对其他图库，请稍后再试。', 'inventory-busy');
        const job = { id: randomUUID(), lane, receipts, checked: 0, skipped: 0, phase: 'reading' };
        jobs.set(key, job);
        if (receipts && !receipts.size) {
            Object.assign(job, { phase: 'complete', finished: now, hashes: [] });
            return status(user);
        }
        const signal = AbortSignal.timeout(jobLifetime);
        void (async () => {
            await setImmediate();
            try {
                const options = { signal, allowInvalid: true, onProgress: progress => Object.assign(job, progress) };
                let result;
                try { result = await scan(user, options); }
                catch (error) {
                    if (error.code !== 'inventory-changed') throw error;
                    job.phase = 'reading';
                    result = await scan(user, options);
                }
                Object.assign(job, result, { phase: 'complete' });
            } catch (error) {
                job.error = error.status ? error.message : 'VPS 无法核对图库，上传记录已保留。';
                job.phase = 'failed';
            } finally {
                job.finished = Date.now();
            }
        })();
        return status(user);
    }

    function completed(user, id, lane) {
        const job = jobs.get(owner(user));
        if (!job || job.id !== id || job.lane !== lane || job.phase !== 'complete' || Date.now() - job.finished > resultLifetime) {
            throw failure(409, '这次核对结果已过期，请重新清理。', 'inventory-expired');
        }
        return job;
    }

    return { start, status, scan, inspect, persist, completed };
}
