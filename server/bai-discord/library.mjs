import { watch } from 'node:fs';
import { isBaiFolder, roleName, gallerySource } from './role-routing.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { imagePath, imageReference, isStarMapSource, mergeImages, normalizeImage, normalizedFolder } from './intake.mjs';
import {
    collectTrackedMarks, clearsReceiptAfterDelete, forgetCleanup, markedDispatches, marksFor, pinMarkedRoutes,
    cleanupLookup, rememberSentForCleanup, roleDistributionTarget,
} from './marked-queues.mjs';

import { applyRouteConsent, boundArchiveThread, changedArchiveRoutes, archiveEligible, archiveView, baselineArchive, bindArchiveMarks, inCurrentArchive, updateArchiveVisibility } from './archive-marks.mjs';

const localOrigin = 'http://gallery.internal';
const idOf = user => createHash('sha256').update(user.directories.root).digest('hex');
const limit = 10;

// Bound concurrent disk reads without waiting for the slowest file in each
// group. Stop assigning work on failure and drain all reads before unlocking.
async function waveMap(rows, width, read) {
    const results = new Array(rows.length);
    let cursor = 0, failed = false;
    async function worker() {
        while (!failed && cursor < rows.length) {
            const index = cursor++;
            try { results[index] = await read(rows[index]); }
            catch (error) { failed = true; throw error; }
        }
    }
    const settled = await Promise.allSettled(Array.from({ length: Math.min(width, rows.length) }, worker));
    const failure = settled.find(task => task.status === 'rejected');
    if (failure) throw failure.reason;
    return results;
}

export function createLibrary({ storageDirectory, active, database, persistFingerprints, validateFile, readOriginalHash, deliver, failure, onError = () => {} }) {
    const directory = join(storageDirectory, 'library');
    const watches = new Map();
    const timers = new Map();
    const polling = new Map();
    const staleBindings = new Set();
    // fs.watch may be unavailable on container volumes. Refresh also
    // discovers folders created after the all-roles rule was enabled.
    const heartbeat = setInterval(() => {
        for (const user of polling.values()) schedule(user, true);
    }, 6_000);
    heartbeat.unref?.();
    const subscribers = new Map();
    const running = new Map();
    const trackedByAccount = new Map();
    let closed = false;
    const empty = user => ({
        user: { directories: { root: user.directories.root, userImages: user.directories.userImages },
            profile: { handle: user.profile?.handle } },
        images: [], folders: [], queues: [], excluded: [], protected: [], mode: 'browser',
        targets: [], webhooks: {}, revision: 0, queueRevision: 0,
    });
    const file = user => join(directory, idOf(user) + '.json');

    async function load(user) {
        const key = idOf(user);
        const readDatabase = () => database?.readLibrary(key, path => imageReference(path, localOrigin));
        const current = readDatabase();
        if (current) return current;
        try {
            const previous = JSON.parse(await readFile(file(user), 'utf8'));
            const migrated = readDatabase();
            if (migrated) return migrated;
            database?.storeLibrary(key, previous);
            return previous;
        }
        catch (error) { if (error.code === 'ENOENT') return empty(user); throw error; }
    }

    async function save(state, notify = true, queueOnly = false) {
        if (state.recentlyRemoved?.length && state.images.length) {
            const present = new Set(state.images.map(image => image.src));
            state.recentlyRemoved = state.recentlyRemoved.filter(src => !present.has(src));
        }
        if (database) database.storeLibrary(idOf(state.user), state, queueOnly);
        else await saveLegacy(state);
        if (notify) for (const send of subscribers.get(idOf(state.user)) ?? []) send(state.revision);
    }

    async function saveLegacy(state) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const destination = file(state.user);
        const temp = destination + '.' + randomUUID();
        try {
            await writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            // Windows readers can briefly hold the previous file open. Keep the
            // atomic replace and retry only that operation, never the delivery.
            for (let attempt = 0; ; attempt++) {
                try { await rename(temp, destination); break; }
                catch (error) {
                    if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt >= 4) throw error;
                    await new Promise(resolve => setTimeout(resolve, 15 * 2 ** attempt));
                }
            }
        } finally { await rm(temp, { force: true }).catch(() => {}); }
    }

    async function deleteGuard(user) {
        const current = database?.readDeleteGuard?.(idOf(user));
        if (current) return current;
        const { mode, protected: paths, revision, queueRevision } = await load(user);
        return { mode, protected: paths, revision, queueRevision };
    }

    async function deliverySettings(user) {
        const current = database?.readDelivery(idOf(user));
        if (current) return current;
        const { targets, webhooks } = await load(user);
        return { targets, webhooks };
    }

    function view(state) {
        return { archiveChecks: true, archiveRoutes: true, archiveBaseline: true, images: state.images,
            recentlyRemoved: state.recentlyRemoved ?? [], folders: state.folders.map(({ known, ...folder }) => folder), queues: state.queues, excluded: state.excluded,
            protected: state.protected, mode: state.mode, status: state.status ?? '', revision: state.revision, queueRevision: state.queueRevision };
    }

    const currentArchive = state => archiveView(state.archiveChatId, state.images);
    async function originalHash(user, image) {
        if (readOriginalHash) return readOriginalHash(user, image);
        const { bytes } = await validateFile(user.directories.userImages, image);
        return createHash('sha256').update(bytes).digest('hex');
    }

    // Runtime writes originate from a client. Only the server's previous queue
    // can vouch for a mark once its original chat is no longer visible.
    function restoreArchiveMarks(previous, queues, fromBrowser) {
        const key = (queue, image) => JSON.stringify([queue.targetId, queue.threadId, image.src]);
        const trusted = new Map();
        for (const queue of previous) for (const image of queue.images) {
            if (image?.archiveMark || image?.archiveConstraint || image?.markedRoute) trusted.set(key(queue, image), image);
        }
        for (const queue of queues) for (const image of queue.images) {
            if (!image || typeof image !== 'object') throw failure(400, '待发图片无效。');
            const saved = trusted.get(key(queue, image));
            const constraint = fromBrowser ? image.archiveMark ?? image.archiveConstraint : saved?.archiveConstraint;
            delete image.archiveMark;
            delete image.archiveConstraint;
            delete image.expectedRawHash;
            if (!fromBrowser && saved?.archiveMark) image.archiveMark = saved.archiveMark;
            else if (constraint) {
                // Cross-mode input may restrict what we sign, never authorize it.
                // A mismatched or malformed proof must not become an unbound mark.
                image.archiveConstraint = boundArchiveThread(image, constraint)
                    ? {scope: constraint.scope, rawHash: constraint.rawHash, priorThreads: constraint.priorThreads}
                    : { invalid: true };
            }
            if (!fromBrowser && saved?.markedRoute) image.markedRoute = saved.markedRoute;
        }
    }

    async function resolvePath(user, reference) {
        imagePath(reference.folder, reference.fileName);
        const root = await realpath(user.directories.userImages);
        const segments = reference.folder ? reference.folder.split('/') : [];
        const source = await realpath(join(root, ...segments, reference.fileName));
        if (relative(root, source) !== [...segments, reference.fileName].join(sep)) throw failure(400, '原图超出当前账号的图库。');
        return source;
    }

    async function resolveFolder(user, name) {
        const root = await realpath(user.directories.userImages);
        const parts = name.split('/');
        const resolved = await realpath(join(root, ...parts));
        if (relative(root, resolved) !== parts.join(sep) || !(await lstat(resolved)).isDirectory()) {
            throw failure(400, '监听目录超出当前账号的图库。');
        }
        return resolved;
    }

    async function verified(user, records) {
        const verified = await waveMap(records, 3, async record => {
            try { await validateFile(user.directories.userImages, record); return record; }
            catch (error) {
                if (![400, 404, 413, 415].includes(error.status)
                    && !['ENOENT','EACCES','EPERM','ELOOP','ESTALE','ENOTDIR'].includes(error.code)) throw error;
                return null;
            }
        });
        return verified.filter(Boolean);
    }

    async function add(user, request) {
        if (!Array.isArray(request?.images) || !request.images.length || request.images.length > 100) {
            throw failure(400, '每次请提交 1 至 100 张图片。');
        }
        const candidates = request.images.map(item => normalizeImage(item, localOrigin))
            .filter(item => item && !isStarMapSource(item.source) && ['generated', 'manual'].includes(item.kind));
        const incoming = await verified(user, candidates);
        const retryIndices = [];
        if (incoming.length !== candidates.length && candidates.length === request.images.length) {
            const accepted = new Set(incoming);
            for (const [index, record] of candidates.entries()) {
                if (record.kind === 'generated' && !accepted.has(record)) retryIndices.push(index);
            }
        }
        const state = await load(user);
        const merged = mergeImages(state.images, incoming);
        if (merged.additions || merged.images.length !== state.images.length ||
            merged.images.some((image, index) => image !== state.images[index])) {
            state.images = merged.images;
            state.revision++;
            await save(state);
            schedule(user);
        }
        return { ...view(state), added: merged.additions, accepted: incoming.length, retryIndices };
    }



    async function removeMissing(user, paths) {
        if (!Array.isArray(paths) || paths.length > 1000) throw failure(400, '请选择要更新索引的图片。');
        const requested = new Set(paths);
        const state = await load(user);
        const missing = new Set();
        await waveMap(state.images.filter(image => requested.has(image.src)), 8, async image => {
            try { await resolvePath(user, image); }
            catch (error) { if (error.code === 'ENOENT') missing.add(image.src); }
        });
        if (missing.size) {
            state.recentlyRemoved = [...new Set([...(state.recentlyRemoved ?? []), ...missing])].slice(-512);
            state.images = state.images.filter(image => !missing.has(image.src));
            for (const queue of state.queues) queue.images = queue.images.filter(image => isStarMapSource(image.source) || !missing.has(image.src));
            updateArchiveVisibility(state.queues, currentArchive(state));
            forgetCleanup(state.queues, missing);
            state.revision++;
            state.queueRevision++;
            await save(state);
        }
        return view(state);
    }

    async function replaceArchive(user, request) {
        if (typeof request?.chatId !== 'string' || !request.chatId || request.chatId.length > 512
            || !Array.isArray(request.images) || request.images.length > 5000
            || request.baseline !== undefined && (!Array.isArray(request.baseline) || request.baseline.length > 5000)) {
            throw failure(400, '星航仪画廊数据无效。');
        }
        const normalize = input => normalizeImage({
            ...input, source:'starmap', sourceLabel:'星航仪', kind:'generated', chatId:request.chatId,
        }, localOrigin);
        const records = request.images.map(normalize).filter(Boolean);
        const baseline = request.baseline?.map(normalize) ?? records;
        if (baseline.some(image => !image)) throw failure(400, '星绘初始画廊数据无效。');
        const state = await load(user);
        const previous = new Map(state.images.filter(image => image.source === 'starmap').map(image => [image.src, image]));
        // Keep previously verified references in their original positions.
        // Validate only changed paths; avoid scheduling promises for every
        // cached row and stringifying the entire unrelated Bai inventory.
        const changedRows = [];
        const entries = records.map((record, i) => {
            const existing = previous.get(record.src);
            if (existing?.chatId === record.chatId && existing.role === record.role) return existing;
            changedRows.push(i);
        });
        await waveMap(changedRows, 3, async i => {
            entries[i] = (await verified(user, [records[i]]))[0];
        });
        const images = mergeImages(state.images.filter(image => !isStarMapSource(image.source)), entries.filter(Boolean)).images;
        if (state.archiveChatId !== request.chatId || images.length !== state.images.length ||
            images.some((image, i) => image !== state.images[i])) {
            state.archiveChatId = request.chatId;
            state.images = images;
            const archive = currentArchive(state);
            // Even unreadable entries are old history on the first view. They
            // may become readable later but are never implicitly new marks.
            // First observation is history only: never publish, sign or
            // send those paths unless verified in the current view.
            let changed = baselineArchive(state.queues, archiveView(request.chatId, baseline));
            if (updateArchiveVisibility(state.queues, archive)) changed = true;
            if (state.mode !== 'browser') {
                // Capture newly tracked pictures while this is the current
                // gallery, even if the next switch beats the queue timer.
                const excluded = new Set(state.excluded);
                const activeQueues = state.queues.filter(queue => queue.enabled);
                const visible = [...archive.byPath.values()];
                for (const queue of activeQueues) {
                    if (collectTrackedMarks(queue, visible, excluded)) changed = true;
                }
                if (await stampCurrent(state, activeQueues, archive, excluded)) changed = true;
            }
            if (changed) state.queueRevision++;
            state.revision++;
            await save(state);
            schedule(user);
        }
        return view(state);
    }

    async function folderList(user, { known, ...folder }) {
        const resolved = await resolveFolder(user, folder.folder);
        const entries = await readdir(resolved, { withFileTypes: true });
        return entries.filter(entry => entry.isFile()
            && (folder.source !== 'bai' || gallerySource(folder.folder, entry.name) === 'bai')).flatMap(entry => {
            try {
                return [{ ...folder, fileName: entry.name, src: imagePath(folder.folder, entry.name), kind: 'folder' }];
            } catch { return []; }
        });
    }

    async function setFolder(user, action, input) {
        const folder = normalizedFolder(input);
        if (!folder || !['add', 'remove'].includes(action)) throw failure(400, '请填写有效的目录和来源名称。');
        const state = await load(user);
        if (action === 'add') {
            if (state.folders.some(entry => entry.folder === folder.folder)) throw failure(409, '此目录已在监听。');
            if (state.folders.length >= 40) throw failure(400, '最多监听 40 个明确的成品目录。');
            // The initial listing is a baseline so old files do not enter the new queue.
            const existing = await folderList(user, folder);
            state.folders.push({ ...folder, known: existing.map(item => item.fileName) });
        } else {
            const removed = state.folders.find(entry => entry.folder === folder.folder);
            const rules = baiRules(state, true).filter(rule => !rule.role || rule.role === roleName(folder.folder));
            if (removed && rules.length && /^柏宝绘_[^/]+$/.test(folder.folder) && isBaiFolder(folder.folder)) {
                // A registered alias wins over discovery. Removing it must
                // not reclassify its old files as newly generated Bai output.
                const visible = await folderList(user, { ...folder, source: 'bai' }).catch(error => {
                    if (error.code === 'ENOENT') return [];
                    throw failure(409, '暂时无法核对柏宝绘目录，请恢复访问后再停止监听，避免误标旧图。');
                });
                const indexed = new Set(state.images.map(image => image.src));
                const previous = visible.filter(image => !indexed.has(image.src)).map(image => image.src);
                for (const rule of rules) rule.seen = [...new Set([...rule.seen, ...previous])];
                state.queueRevision++;
            }
            state.folders = state.folders.filter(entry => entry.folder !== folder.folder);
        }
        state.revision++;
        await save(state);
        await bind(state);
        schedule(user, true);
        return view(state);
    }

    async function stampCurrent(state, queues, archive, excluded) {
        let destinations = state.targets;
        if (state.mode === 'managed' && queues.some(queue => queue.targetId === roleDistributionTarget.id
            && queue.images.some(image => image.source === 'starmap' && !image.archiveMark))) {
            destinations = (await deliver(state))?.targets ?? [];
        }
        return bindArchiveMarks(queues, archive, destinations, excluded, image => originalHash(state.user, image));
    }

    async function syncRuntime(user, input) {
        const mode = ['browser', 'vps', 'managed'].includes(input?.mode) ? input.mode : null;
        if (input?.routeConsent !== undefined) {
            // A confirmed route change is NOT a replacement runtime. Re-derive
            // the exact plan from persisted state inside the account write lock.
            const state = await load(user);
            const stale = () => failure(409, '角色、目标帖或待发图片已变化，请刷新后重新确认改投。', 'sync-queue-conflict');
            if (mode !== state.mode || mode !== 'vps' || state.queueRevision !== input.queueRevision) throw stale();
            const processor = await deliver(state);
            if (!processor) throw stale();
            const result = await applyRouteConsent(state.queues, processor.targets, currentArchive(state),
                new Set(state.excluded), input.routeConsent, async (image, target, prior) => {
                    if (target.webhookId === '') return { unreadable: true };
                    const check = await processor.receipt(target, image);
                    if (!check || check.unreadable || check.pending || check.uploaded || check.blocked) return check;
                    for (const threadId of prior) {
                        const old = await processor.receipt({ threadId }, image);
                        if (!old || old.unreadable || old.rawHash !== check.rawHash) return { unreadable: true };
                        if (old.pending || old.uploaded || old.blocked) return { ...check, blocked: true };
                    }
                    return check;
                });
            if (!result) throw stale();
            if (result.moved) {
                state.queueRevision++;
                state.revision++;
                state.status = '';
                await save(state);
                schedule(user);
            }
            return { ...view(state), routeResult: result };
        }
        if (!mode || !Array.isArray(input?.queues) || input.queues.length > 100
            || !Array.isArray(input.excluded) || !Array.isArray(input.protected)) throw failure(400, '后台队列配置无效。');
        const state = await load(user);
        if (input.queueRevision !== state.queueRevision) throw failure(409, '待发队列已更新，请刷新后重试。', 'sync-queue-conflict');
        // Managed and personal receipts are intentionally different ledgers.
        // Never carry pending marks or cleanup into a lane without their history.
        if ((state.mode === 'managed') !== (mode === 'managed')
            && [...state.queues, ...input.queues].some(q => q?.images?.length || q?.cleanup?.length)) {
            throw failure(409, '管理员转发与个人模式的回执独立。请先在原模式核对并处理待发图片和清理任务，未切换发送网络。');
        }
        if (!input.settingsOnly) {
            if (input.queues.some(queue => !queue || typeof queue.targetId !== 'string' || typeof queue.threadId !== 'string' ||
                !Array.isArray(queue.images) || queue.images.length > 2000 || !Array.isArray(queue.rules) || queue.rules.length > 100 ||
                queue.rules.some(rule => !rule || typeof rule.source !== 'string' || !Array.isArray(rule.seen)))) throw failure(400, '后台规则无效。');
            // A new rule is prospective. Include any generated intake that
            // arrived before the save, even if the client had an older view.
            // Never absorb unread deltas into the baseline of an existing rule.
            if (mode !== 'browser') {
                for (const queue of input.queues) {
                    const prior = state.mode === mode && state.queues.find(old =>
                        old.targetId === queue.targetId && old.threadId === queue.threadId);
                    for (const rule of queue.rules) {
                        const previous = prior && prior.rules.find(old => old.source === rule.source && old.role === rule.role);
                        if (!previous) {
                            const indexed = state.images.filter(image => image.kind !== 'manual' && !isStarMapSource(image.source));
                            rule.seen = [...new Set([...rule.seen, ...marksFor(indexed, rule.source, rule.role).map(image => image.src)])];
                        }
                        // Only a previous, server-observed inventory is proof.
                        if (previous?.baiReady) rule.baiReady = true;
                        else delete rule.baiReady;
                    }
                }
            }
            restoreArchiveMarks(state.queues, input.queues, state.mode === 'browser' && mode !== 'browser');
            state.queues = input.queues;
            state.excluded = input.excluded;
            state.protected = input.protected;
            state.queueRevision++;
        }
        if (input.settingsOnly && mode === state.mode && JSON.stringify(input.targets) === JSON.stringify(state.targets)
            && JSON.stringify(input.webhooks) === JSON.stringify(state.webhooks)) return view(state);
        if (state.mode !== mode) {
            // The two delivery backends never inherit one another's delete
            // authority, even if the user switches back to the old backend.
            state.cleanupProofs = [];
            state.pendingPrune = [];
        }
        state.mode = mode;
        state.targets = input.targets ?? [];
        state.webhooks = input.webhooks ?? {};
        if (!input.settingsOnly && mode !== 'browser') {
            baselineArchive(state.queues, currentArchive(state));
            await baiInventory(state, true);
            // Persist provenance before responding: a chat change can arrive
            // before the first background timer, even for a paused 1–9 queue.
            await stampCurrent(state, state.queues, currentArchive(state), new Set(state.excluded));
        }
        state.status = '';
        state.revision++;
        await save(state);
        if (!input.settingsOnly) await bind(state);
        schedule(user, !input.settingsOnly);
        return view(state);
    }

    function baiRules(state, includePaused = false) {
        if (state.mode === 'browser') return [];
        return state.queues.filter(queue => includePaused || queue.enabled)
            .flatMap(queue => queue.rules.filter(rule => rule.source === 'all' || rule.source === 'bai'));
    }

    async function baiFolders(state, rules) {
        if (!rules.length) return [];
        const explicit = new Set(state.folders.map(item => item.folder));
        const folders = await readdir(state.user.directories.userImages, { withFileTypes: true });
        return folders.filter(item => item.isDirectory() && isBaiFolder(item.name)
            && !explicit.has(item.name) && rules.some(rule => !rule.role || rule.role === roleName(item.name)))
            .map(({ name }) => ({ folder: name, source: 'bai', sourceLabel: '柏宝绘', role: roleName(name) }));
    }

    // Bai doesn't always emit saved-image events. Discover only normal role
    // output directories, never arbitrary folders, previews or StarMap files.
    // Prime before activating a new/migrated rule. On an unreadable listing
    // that rule must wait for a complete baseline, not upload a whole folder.
    async function baiInventory(state, primeOnly = false) {
        const rules = baiRules(state, primeOnly);
        const pending = rules.filter(rule => !rule.baiReady);
        if (!rules.length || (primeOnly && !pending.length)) return { batches: [] };
        const folders = await baiFolders(state, rules).catch(() => null);
        if (!folders) return { batches: [], partial: true, unavailable: ['user/images'] };
        const unavailable = [];
        const indexed = new Set(state.images.map(image => image.src));
        const failures = new Set();
        const batches = [];
        const base = new Map(pending.map(rule => [rule, new Set(rule.seen)]));
        const seen = new Map(rules.map(rule => [rule, new Set(rule.seen)]));
        // Bounded directory reads; preserve discovery order and wait for
        // every applicable directory before accepting a new rule baseline.
        const selected = folders.flatMap(folder => {
            const applicable = rules.filter(rule => !rule.role || rule.role === folder.role);
            return primeOnly && !applicable.some(rule => base.has(rule)) ? [] : [{folder, applicable}];
        });
        const listings = await waveMap(selected, 4, ({ folder }) => folderList(state.user, folder).catch(() => null));
        for (const [i, { folder, applicable }] of selected.entries()) {
            const listed = listings[i];
            if (!listed) { unavailable.push(folder.folder); for (const rule of applicable) failures.add(rule); continue; }
            for (const rule of applicable) if (base.has(rule)) {
                for (const image of listed) if (!indexed.has(image.src)) base.get(rule).add(image.src);
            }
            if (!primeOnly) batches.push(listed.filter(image => !indexed.has(image.src)
                && applicable.some(rule => rule.baiReady && !seen.get(rule).has(image.src))));
        }
        let primed = false;
        for (const [rule, paths] of base) {
            if (failures.has(rule)) continue;
            rule.seen = [...paths];
            rule.baiReady = true;
            primed = true;
        }
        return { batches, primed, partial: failures.size > 0, unavailable };
    }

    async function scan(state) {
        const { batches, primed, partial, unavailable = [] } = await baiInventory(state);
        let changed = Boolean(primed);
        if (primed) state.queueRevision++;
        let retry = false;
        let incomplete = Boolean(partial);
        for (const folder of state.folders) {
            const listed = await folderList(state.user, folder).catch(() => null);
            if (!listed) { unavailable.push(folder.folder); incomplete = true; continue; }
            const known = new Set(folder.known);
            const current = new Set(listed.map(image => image.fileName));
            for (const name of known) if (!current.has(name)) { known.delete(name); changed = true; }
            const fresh = listed.filter(image => !known.has(image.fileName));
            batches.push(fresh);
            folder.known = [...known];
        }
        const explicit = new Map(state.folders.map(folder => [folder.folder, folder]));
        // One stabilization delay per scan rather than one per role.
        const fresh = batches.flat();
        if (fresh.length) {
            const fingerprint = image => resolvePath(state.user, image).then(file =>
                stat(file, { bigint: true })).catch(() => null);
            const before = await waveMap(fresh, 8, fingerprint);
            if (before.some(file => file?.isFile())) await new Promise(resolve => setTimeout(resolve, 175));
            const after = await waveMap(fresh, 8, fingerprint);
            const stable = fresh.filter((_, i) => before[i]?.isFile() && after[i]?.isFile()
                && ['dev','ino','size','mtimeNs','ctimeNs'].every(field => before[i][field] === after[i][field]));
            const valid = await verified(state.user, stable);
            if (fresh.length !== valid.length) retry = true;
            for (const image of valid) explicit.get(image.folder)?.known.push(image.fileName);
            if (valid.length) {
                state.images = mergeImages(state.images, valid).images;
                changed = true;
            }
        }
        if (JSON.stringify(state.unavailable ?? []) !== JSON.stringify(unavailable)) { state.unavailable = unavailable; changed = true; }
        if (Boolean(state.scanIncomplete) !== incomplete) { state.scanIncomplete = incomplete; changed = true; }
        if (changed) { state.revision++; await save(state); }
        return retry;
    }


    // Only a matched send observed here can authorize a new deletion. A
    // restored queue or an older client may contain cleanup records as well,
    // but cannot supply the private, server-side list of committed proofs.
    const signature = (state, queue, target, image) => createHash('sha256')
        .update(JSON.stringify([idOf(state.user), state.mode, queue.targetId, queue.threadId,
            target.id, target.threadId, image.src, image.folder, image.fileName, image.confirmedId,
            image.confirmedHash, image.trackedBy, image.archiveMark?.scope, image.archiveMark?.rawHash]))
        .digest('hex');

    async function cleanConfirmed(state, context, waiting) {
        const owner = idOf(state.user);
        const exclusions = new Set([...state.excluded, ...state.protected]);
        const archive = currentArchive(state);
        const authorized = new Set(state.cleanupProofs ?? []);
        const eligibleCleanup = cleanupLookup(state.queues);
        const references = new Map();
        const work = new Map();
        const notice = new Set();
        let changed = false;
        for (const queue of state.queues) for (const image of queue.cleanup ?? []) {
            references.set(image.src, (references.get(image.src) ?? 0) + 1);
        }
        for (const { target, queue } of markedDispatches(state.queues, context.targets)) {
            if (target.webhookId === '') continue;
            for (const image of eligibleCleanup(queue, target)) {
                if (exclusions.has(image.src) || !image.confirmedId || !image.confirmedHash
                    || !inCurrentArchive(image, archive)) continue;
                const proof = signature(state, queue, target, image);
                if (!authorized.has(proof)) {
                    notice.add('旧版或变更过的清理项缺少本次发送凭证，已保留原图');
                    continue;
                }
                if (!work.has(image.src)) work.set(image.src, []);
                work.get(image.src).push({ target, queue, image, proof });
            }
        }
        const cleaned = new Set();
        const tickets = [...(state.pendingPrune ?? [])];
        const removeOne = async ([src, plans]) => {
            // A disabled, missing or held target must not lose its evidence
            // when another target finishes first.
            if (plans.length !== references.get(src)) return;
            const original = plans[0].image;
            const matches = [];
            for (const { image, target, queue } of plans) {
                const current = await context.receipt(target, image);
                if (image.confirmedHash !== original.confirmedHash || image.folder !== original.folder
                    || image.fileName !== original.fileName || current.messageId !== image.confirmedId
                    || !current.uploaded || current.pending || current.blocked || current.unreadable
                    || current.rawHash !== image.confirmedHash
                    || (image.archiveMark && current.rawHash !== image.archiveMark.rawHash)) {
                    notice.add('已发送，部分回执或原图已变化，保留原图和记录');
                    return;
                }
                if (clearsReceiptAfterDelete(queue, image)) {
                    matches.push({ owner, mode: state.mode, targetId: target.id, threadId: target.threadId,
                        queueId: queue.targetId, queueThread: queue.threadId, src, trackedBy: image.trackedBy,
                        id: image.confirmedId, ids: current.confirmedKeys ?? current.ids });
                }
            }
            const absolute = await resolvePath(state.user, original);
            const stamp = await lstat(absolute, { bigint: true });
            const { bytes } = await validateFile(state.user.directories.userImages, original);
            const hash = createHash('sha256').update(bytes).digest('hex');
            const after = await lstat(absolute, { bigint: true });
            if (!stamp.isFile() || !after.isFile() || hash !== original.confirmedHash ||
                !['dev','ino','size','mtimeNs','ctimeNs'].every(key => stamp[key] === after[key])) {
                notice.add('原图在删除前变更，保留原图和记录');
                return;
            }
            await rm(absolute);
            const absent = await lstat(absolute).then(() => false, e => e.code === 'ENOENT');
            if (!absent) {
                notice.add('原路径出现了新的图片或无法确认删除，保留记录');
                return;
            }
            cleaned.add(src);
            for (const { proof } of plans) authorized.delete(proof);
            tickets.push(...matches);
        };
        await waveMap([...work], 2, async row => {
            try { await removeOne(row); }
            catch { notice.add('未能核实或删除部分原图，已保留对应记录'); }
        });
        if (cleaned.size) {
            forgetCleanup(state.queues, cleaned);
            state.images = state.images.filter(image => !cleaned.has(image.src));
            state.recentlyRemoved = [...new Set([...(state.recentlyRemoved ?? []), ...cleaned])].slice(-512);
            state.pendingPrune = tickets;
            state.cleanupProofs = [...authorized];
            state.revision++;
            state.queueRevision++;
            // Publish the authoritative file removal now, not when a possibly
            // slow library-wide duplicate check finally finishes.
            await save(state);
        }
        if (tickets.length) {
            const allowed = [];
            const deferred = [];
            for (const ticket of tickets) {
                const queue = state.queues.find(q => q.targetId === ticket.queueId && q.threadId === ticket.queueThread);
                if (ticket.owner !== owner || ticket.mode !== state.mode || !queue
                    || !clearsReceiptAfterDelete(queue, ticket)
                    || !context.targets.some(t => t.id === ticket.targetId && t.threadId === ticket.threadId)) continue;
                if (!queue.enabled || exclusions.has(ticket.src)) deferred.push(ticket);
                else allowed.push(ticket);
            }
            if (allowed.length) {
                try {
                    await context.prune(allowed);
                    state.pruneAttempts = 0;
                } catch {
                    deferred.push(...allowed);
                    notice.add('已删除原图，图库核对尚未完成，上传记录待重试；不会重新发送');
                    state.pruneAttempts = Math.min(3, (state.pruneAttempts ?? 0) + 1);
                    if (state.pruneAttempts <= 2) schedule(state.user, false, state.pruneAttempts);
                }
                changed = true;
            }
            if (tickets.length !== deferred.length) changed = true;
            state.pendingPrune = deferred;
        }
        if (changed) {
            state.revision++;
            state.queueRevision++;
            await save(state);
        }
        waiting.push(...notice);
    }

    async function run(state, pendingJob) {
        if (state.mode === 'browser' || !state.queues.some(queue => queue.enabled)) return;
        const processor = await deliver(state);
        if (!processor) return;
        const excluded = new Set(state.excluded);
        const archive = currentArchive(state);
        let changed = false;
        const commit = async () => { state.revision++; state.queueRevision++; await save(state, true, true); };
        const key = idOf(state.user);
        const previous = trackedByAccount.get(key);
        const tracked = new Map();
        const generated = state.images.filter(image => {
            if (image.kind === 'manual' || image.source === 'starmap-illust'
                || (image.source === 'starmap' && !inCurrentArchive(image, archive))) return false;
            const signature = JSON.stringify([image.source, image.role]);
            tracked.set(image.src, signature);
            return previous?.queueRevision !== state.queueRevision || previous.images.get(image.src) !== signature;
        });
        if (generated.length) {
            for (const queue of state.queues) if (queue.enabled && collectTrackedMarks(queue, generated, excluded)) changed = true;
        }
        const activeQueues = state.queues.filter(queue => queue.enabled);
        if (await bindArchiveMarks(activeQueues, archive, processor.targets, excluded, image => originalHash(state.user, image))) changed = true;
        if (changed) await commit();
        const directories = (state.unavailable ?? []).slice(0, 3).join('、');
        const waiting = state.scanIncomplete
            ? ['部分目录暂时不可读，已暂停自动清理原图：' + (directories || 'user/images') + '。恢复读取或移除失效的监听目录后刷新，无需重发。'] : [];
        for (const queue of activeQueues) {
            const changed = changedArchiveRoutes(queue, processor.targets).length;
            if (changed) waiting.push(changed + ' 张星绘图的目标帖已变更，请回原存档点「恢复待发队列」确认改投');
        }
        for (const { queue, target, routeImages } of markedDispatches(activeQueues, processor.targets)) {
            // A prior destination in this same role queue may just have paused it.
            if (!queue.enabled) continue;
            if (target.webhookId === '') {
                waiting.push(target.label + '：待绑定 Webhook');
                continue;
            }
            const completed = new Set();
            const candidates = [];
            let pending = 0;
            let unavailable = 0;
            const originals = new Map();
            // Keep receipt checks in queue order and bound in-flight original reads.
            const rows = routeImages ?? queue.images;
            let cursor = 0;
            while (cursor < rows.length && candidates.length < limit) {
                const page = [];
                const capacity = limit - candidates.length;
                while (cursor < rows.length && page.length < capacity) {
                    const image = rows[cursor++];
                    if (excluded.has(image.src)) continue;
                    if (!archiveEligible(image, archive, target)) {
                        unavailable++;
                        continue;
                    }
                    page.push(image);
                }
                const fingerprints = new Map();
                const checks = await waveMap(page, 2, image => processor.receipt(target, image, fingerprints));
                if (fingerprints.size) {
                    if (persistFingerprints) persistFingerprints(state.user, fingerprints);
                    else database.storeFingerprints(key, fingerprints);
                }
                for (const [i, receipt] of checks.entries()) {
                    const image = page[i];
                    if (image.archiveMark && image.archiveMark.rawHash !== receipt.rawHash) unavailable++;
                    else if (receipt.pending || receipt.blocked) pending++;
                    else if (receipt.unreadable) unavailable++;
                    else if (receipt.uploaded) completed.add(image.src);
                    else {
                        originals.set(image.src, receipt.rawHash);
                        candidates.push(image);
                    }
                }
            }
            const uninspected = cursor < rows.length;
            if (completed.size) { queue.images = queue.images.filter(image => !completed.has(image.src)); await commit(); }
            if (candidates.length < limit && candidates.length + pending + unavailable >= limit) {
                const details = [pending && pending + ' 张待核对', unavailable && unavailable + ' 张原图不可用、已变化或需回原存档核对'].filter(Boolean);
                waiting.push(target.label + '可发送 ' + candidates.length + '/' + limit + ' 张（' + details.join('，') + '）');
            }
            if (candidates.length >= limit) {
                const images = candidates.slice(0, limit);
                if (queue.targetId === roleDistributionTarget.id && images.some(image => !image.markedRoute)) {
                    pinMarkedRoutes(images.map(image => ({ image, target })));
                    await commit();
                }
                const verified = images.map(image => ({ ...image, expectedRawHash: originals.get(image.src) }));
                let results;
                try {
                    results = await processor.send(target, verified);
                } catch (error) {
                    if (error.code !== 'archive-changed') throw error;
                    queue.enabled = false;
                    queue.issue = error.message;
                    await commit();
                    continue;
                }
                const finished = new Set();
                for (const [index, result] of results.entries()) {
                    if (!result.status) continue;
                    const image = images[index];
                    finished.add(image.src);
                    if (result.status === 'sent') {
                        const confirmed = { ...image, confirmedId: result.link?.split('/').at(-1), confirmedHash: originals.get(image.src) };
                        rememberSentForCleanup(queue, [{ ...result, image: confirmed }]);
                        if (queue.cleanup?.includes(confirmed) && confirmed.confirmedId && confirmed.confirmedHash) {
                            (state.cleanupProofs ??= []).push(signature(state, queue, target, confirmed));
                        }
                    }
                }
                queue.images = queue.images.filter(image => !finished.has(image.src));
                queue.issue = results.find(result => result.error)?.error ?? '';
                if (queue.issue) queue.enabled = false;
                await commit();
                if (queue.enabled && finished.size && uninspected) pendingJob.continueQueue = true;
            }
        }
        if (!state.scanIncomplete && (state.pendingPrune?.length || state.queues.some(q => q.cleanup?.length))) {
            await cleanConfirmed(state, processor, waiting);
        }
        const status = waiting.join(' · ');
        if ((state.status ?? '') !== status) {
            state.status = status;
            state.revision++;
            await save(state);
        }
        trackedByAccount.set(key, { queueRevision: state.queueRevision, images: tracked });
    }

    function schedule(user, checkFolders = false, attempt = 0, continuation = false) {
        if (closed) return;
        const id = idOf(user);
        const current = timers.get(id);
        // A normal wake joins the first deadline instead of sliding it. Only
        // an actual retry can increase the backoff; it never loses a dirty scan.
        if (current && current.attempt >= attempt) {
            current.checkFolders ||= checkFolders;
            return;
        }
        if (current) clearTimeout(current.timer);
        const pending = { checkFolders: checkFolders || Boolean(current?.checkFolders), attempt };
        const timer = setTimeout(async () => {
            if (closed || timers.get(id) !== pending) return;
            timers.delete(id);
            const requested = pending.checkFolders;
            if (active.has(id) || running.has(id)) return schedule(user, requested, attempt);
            active.add(id);
            const job = (async () => {
                const state = await load(user);
                if (staleBindings.delete(id)) await bind(state);
                if (requested && await scan(state) && attempt < 2) schedule(user, true, attempt + 1);
                try { await run(state, pending); }
                catch (error) {
                    state.status = error.status ? error.message : '后台任务暂时无法完成。';
                    state.revision++;
                    await save(state);
                    if ([409, 429, 502, 503].includes(error.status) && attempt < 2) schedule(user, false, attempt + 1);
                }
            })();
            running.set(id, job);
            try { await job; } catch { onError(); }
            finally {
                running.delete(id);
                active.delete(id);
                if (pending.continueQueue) schedule(user, false, 0, true);
            }
        }, attempt ? (checkFolders ? 650 : 1800) * attempt : continuation ? 1 : checkFolders ? 32 : 8);
        timer.unref?.();
        pending.timer = timer;
        timers.set(id, pending);
    }

    async function bind(state) {
        const id = idOf(state.user);
        for (const watcher of watches.get(id) ?? []) watcher.close();
        const entries = [];
        const rules = baiRules(state);
        if (rules.length || state.folders.length) polling.set(id, state.user);
        else polling.delete(id);
        const folders = await baiFolders(state, rules).catch(() => []);
        if (rules.length) {
            try {
                const rootWatch = watch(state.user.directories.userImages, { persistent: false }, (_, name) => {
                    if (!name || isBaiFolder(name)) {
                        staleBindings.add(id);
                        schedule(state.user, true);
                    }
                });
                rootWatch.on('error', () => rootWatch.close());
                entries.push(rootWatch);
            } catch { /* Periodic fallback handles missed notifications. */ }
        }
        for (const folder of [...state.folders, ...folders]) {
            const resolved = await resolveFolder(state.user, folder.folder).catch(() => null);
            if (!resolved) continue;
            try {
                const watcher = watch(resolved, { persistent: false }, () => schedule(state.user, true));
                watcher.on('error', () => { watcher.close(); });
                entries.push(watcher);
            } catch { /* The next authenticated refresh rebinds a replaced directory. */ }
        }
        watches.set(id, entries);
    }

    async function start() {
        const names = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        const restored = new Set();
        for (const user of database?.libraryUsers() ?? []) {
            try {
                const state = await load(user);
                await bind(state);
                schedule(user, true);
                restored.add(idOf(user));
            } catch { onError(); }
        }
        for (const name of names) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
            try {
                const state = JSON.parse(await readFile(join(directory, name), 'utf8'));
                if (!state.user?.directories || file(state.user) !== join(directory, name)) continue;
                if (restored.has(idOf(state.user))) continue;
                await bind(await load(state.user));
                schedule(state.user, true);
            } catch { onError(); }
        }
    }

    async function refresh(user) {
        const state = await load(user);
        await bind(state);
        schedule(user, true);
        return view(state);
    }

    function subscribe(user, send) {
        const id = idOf(user);
        const listeners = subscribers.get(id) ?? new Set();
        listeners.add(send);
        subscribers.set(id, listeners);
        return () => { listeners.delete(send); if (!listeners.size) subscribers.delete(id); };
    }

    async function close() {
        closed = true;
        clearInterval(heartbeat);
        polling.clear();
        staleBindings.clear();
        for (const { timer } of timers.values()) clearTimeout(timer);
        timers.clear();
        for (const entries of watches.values()) for (const watcher of entries) watcher.close();
        watches.clear();
        await Promise.allSettled(running.values());
    }
    return { add, removeMissing, replaceArchive, setFolder, syncRuntime, load, deleteGuard, deliverySettings, view, refresh, subscribe, start, close, schedule };
}
