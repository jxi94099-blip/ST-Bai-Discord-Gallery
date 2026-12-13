import { watch } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { imagePath, imageReference, isStarMapSource, mergeImages, normalizeImage, normalizedFolder } from './intake.mjs';
import {
    collectTrackedMarks, clearsReceiptAfterDelete, forgetCleanup, markedDispatches, pinMarkedRoutes,
    readyForCleanup, rememberSentForCleanup, roleDistributionTarget,
} from './marked-queues.mjs';

import { applyRouteConsent, boundArchiveThread, changedArchiveRoutes, archiveEligible, archiveView, baselineArchive, bindArchiveMarks, inCurrentArchive, updateArchiveVisibility } from './archive-marks.mjs';

const localOrigin = 'http://gallery.internal';
const idOf = user => createHash('sha256').update(user.directories.root).digest('hex');
const limit = 10;

export function createLibrary({ storageDirectory, active, database, validateFile, readOriginalHash, deliver, failure, onError = () => {} }) {
    const directory = join(storageDirectory, 'library');
    const watches = new Map();
    const timers = new Map();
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

    async function save(state, notify = true) {
        if (database) database.storeLibrary(idOf(state.user), state);
        else await saveLegacy(state);
        if (notify) for (const send of subscribers.get(idOf(state.user)) ?? []) send(state.revision);
    }

    async function saveLegacy(state) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const destination = file(state.user);
        const temp = destination + '.' + randomUUID();
        try {
            await writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            await rename(temp, destination);
        } finally { await rm(temp, { force: true }).catch(() => {}); }
    }

    async function deliverySettings(user) {
        const current = database?.readDelivery(idOf(user));
        if (current) return current;
        const { targets, webhooks } = await load(user);
        return { targets, webhooks };
    }

    function view(state) {
        return { archiveChecks: true, archiveRoutes: true, images: state.images, folders: state.folders.map(({ known, ...folder }) => folder), queues: state.queues, excluded: state.excluded,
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
        const result = [];
        for (const record of records) {
            try { await validateFile(user.directories.userImages, record); result.push(record); }
            catch (error) {
                if (![400, 404, 413, 415].includes(error.status)
                    && !['ENOENT','EACCES','EPERM','ELOOP','ESTALE','ENOTDIR'].includes(error.code)) throw error;
            }
        }
        return result;
    }

    async function add(user, request) {
        if (!Array.isArray(request?.images) || !request.images.length || request.images.length > 100) {
            throw failure(400, '每次请提交 1 至 100 张图片。');
        }
        const candidates = request.images.map(item => normalizeImage(item, localOrigin))
            .filter(item => item && !isStarMapSource(item.source) && ['generated', 'manual'].includes(item.kind));
        const incoming = await verified(user, candidates);
        const state = await load(user);
        const merged = mergeImages(state.images, incoming);
        if (JSON.stringify(state.images) !== JSON.stringify(merged.images)) {
            state.images = merged.images;
            state.revision++;
            await save(state);
            schedule(user);
        }
        return { ...view(state), added: merged.additions, accepted: incoming.length };
    }



    async function removeMissing(user, paths) {
        if (!Array.isArray(paths) || paths.length > 1000) throw failure(400, '请选择要更新索引的图片。');
        const requested = new Set(paths);
        const state = await load(user);
        const missing = new Set();
        for (const image of state.images) {
            if (!requested.has(image.src)) continue;
            try { await resolvePath(user, image); }
            catch (error) { if (error.code === 'ENOENT') missing.add(image.src); }
        }
        if (missing.size) {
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
            || !Array.isArray(request.images) || request.images.length > 5000) {
            throw failure(400, '星航仪画廊数据无效。');
        }
        const records = request.images.map(input => normalizeImage({
            ...input, source: 'starmap', sourceLabel: '星航仪', kind: 'generated', chatId: request.chatId,
        }, localOrigin)).filter(Boolean);
        const state = await load(user);
        const previous = state.images.filter(image => image.source === 'starmap');
        const byPath = new Map(previous.map(image => [image.src, image]));
        const incoming = [];
        for (const record of records) {
            const existing = byPath.get(record.src);
            if (existing?.chatId === record.chatId && existing.role === record.role) incoming.push(existing);
            else incoming.push(...await verified(user, [record]));
        }
        const images = mergeImages(state.images.filter(image => !isStarMapSource(image.source)), incoming).images;
        if (state.archiveChatId !== request.chatId || JSON.stringify(images) !== JSON.stringify(state.images)) {
            state.archiveChatId = request.chatId;
            state.images = images;
            const archive = currentArchive(state);
            // Even unreadable entries are old history on the first view. They
            // may become readable later but are never implicitly new marks.
            let changed = baselineArchive(state.queues, archiveView(request.chatId, records));
            if (updateArchiveVisibility(state.queues, archive)) changed = true;
            if (state.mode !== 'browser') {
                // Capture newly tracked pictures while this is the current
                // gallery, even if the next switch beats the queue timer.
                const excluded = new Set(state.excluded);
                const activeQueues = state.queues.filter(queue => queue.enabled);
                for (const queue of activeQueues) {
                    if (collectTrackedMarks(queue, [...archive.byPath.values()], excluded)) changed = true;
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

    async function folderList(user, folder) {
        const resolved = await resolveFolder(user, folder.folder);
        const entries = await readdir(resolved, { withFileTypes: true });
        return entries.filter(entry => entry.isFile()).flatMap(entry => {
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
            restoreArchiveMarks(state.queues, input.queues, state.mode === 'browser' && mode !== 'browser');
            state.queues = input.queues;
            state.excluded = input.excluded;
            state.protected = input.protected;
            state.queueRevision++;
        }
        if (input.settingsOnly && mode === state.mode && JSON.stringify(input.targets) === JSON.stringify(state.targets)
            && JSON.stringify(input.webhooks) === JSON.stringify(state.webhooks)) return view(state);
        state.mode = mode;
        state.targets = input.targets ?? [];
        state.webhooks = input.webhooks ?? {};
        if (!input.settingsOnly && mode !== 'browser') {
            baselineArchive(state.queues, currentArchive(state));
            // Persist provenance before responding: a chat change can arrive
            // before the first background timer, even for a paused 1–9 queue.
            await stampCurrent(state, state.queues, currentArchive(state), new Set(state.excluded));
        }
        state.status = '';
        state.revision++;
        await save(state);
        schedule(user);
        return view(state);
    }

    async function scan(state) {
        let changed = false;
        let retry = false;
        for (const folder of state.folders) {
            const listed = await folderList(state.user, folder).catch(() => null);
            if (!listed) continue;
            const known = new Set(folder.known);
            const current = new Set(listed.map(image => image.fileName));
            for (const name of known) if (!current.has(name)) { known.delete(name); changed = true; }
            const fresh = listed.filter(image => !known.has(image.fileName));
            const sizes = new Map();
            for (const image of fresh) {
                const file = await resolvePath(state.user, image).then(stat).catch(() => null);
                if (file?.isFile()) sizes.set(image, file);
            }
            if (sizes.size) await new Promise(resolve => setTimeout(resolve, 175));
            const stable = [];
            for (const [image, before] of sizes) {
                const after = await resolvePath(state.user, image).then(stat).catch(() => null);
                if (after?.size === before.size && after.mtimeMs === before.mtimeMs) stable.push(image);
            }
            const valid = await verified(state.user, stable);
            if (fresh.length !== valid.length) retry = true;
            for (const image of valid) known.add(image.fileName);
            if (valid.length) {
                state.images = mergeImages(state.images, valid).images;
                changed = true;
            }
            folder.known = [...known];
        }
        if (changed) { state.revision++; await save(state); }
        return retry;
    }

    async function cleanConfirmed(state, target, queue, context) {
        const exclusions = new Set([...state.excluded, ...state.protected]);
        const cleaned = new Set();
        const archive = currentArchive(state);
        const receipts = [];
        for (const image of readyForCleanup(queue, state.queues, target)) {
            if (exclusions.has(image.src) || !image.confirmedId || !inCurrentArchive(image, archive)) continue;
            const current = await context.receipt(target, image);
            if (current.messageId !== image.confirmedId || current.pending
                || (image.archiveMark && current.rawHash !== image.archiveMark.rawHash)) continue;
            const absolute = await resolvePath(state.user, image);
            await rm(absolute);
            cleaned.add(image.src);
            if (clearsReceiptAfterDelete(queue, image)) receipts.push(...current.ids);
        }
        if (cleaned.size) {
            forgetCleanup(state.queues, cleaned);
            state.images = state.images.filter(image => !cleaned.has(image.src));
            state.revision++;
            state.queueRevision++;
            await save(state);
            if (receipts.length) await context.prune(receipts);
        }
    }

    async function run(state) {
        if (state.mode === 'browser' || !state.queues.some(queue => queue.enabled)) return;
        const processor = await deliver(state);
        if (!processor) return;
        const excluded = new Set(state.excluded);
        const archive = currentArchive(state);
        let changed = false;
        const commit = async () => { state.revision++; state.queueRevision++; await save(state); };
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
        const waiting = [];
        for (const queue of activeQueues) {
            const changed = changedArchiveRoutes(queue, processor.targets).length;
            if (changed) waiting.push(changed + ' 张星绘图的目标帖已变更，请回原存档点「恢复待发队列」确认改投');
        }
        for (const { queue, target, routePaths } of markedDispatches(activeQueues, processor.targets)) {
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
            for (const image of queue.images) {
                if (excluded.has(image.src) || (routePaths && !routePaths.has(image.src))) continue;
                if (!archiveEligible(image, archive, target)) {
                    unavailable++;
                    continue;
                }
                const receipt = await processor.receipt(target, image);
                if (image.archiveMark && image.archiveMark.rawHash !== receipt.rawHash) unavailable++;
                else if (receipt.pending || receipt.blocked) pending++;
                else if (receipt.unreadable) unavailable++;
                else if (receipt.uploaded) completed.add(image.src);
                else candidates.push(image);
            }
            if (completed.size) { queue.images = queue.images.filter(image => !completed.has(image.src)); await commit(); }
            if (candidates.length < limit && candidates.length + pending + unavailable >= limit) {
                const details = [pending && pending + ' 张待核对', unavailable && unavailable + ' 张原图不可用、已变化或需回原存档核对'].filter(Boolean);
                waiting.push(target.label + '可发送 ' + candidates.length + '/' + limit + ' 张（' + details.join('，') + '）');
            }
            if (candidates.length >= limit) {
                const images = candidates.slice(0, limit);
                if (queue.targetId === roleDistributionTarget.id) pinMarkedRoutes(images.map(image => ({ image, target })));
                await commit();
                const results = await processor.send(target, images);
                const finished = new Set();
                for (const [index, result] of results.entries()) {
                    if (!result.status) continue;
                    const image = images[index];
                    finished.add(image.src);
                    if (result.status === 'sent') {
                        rememberSentForCleanup(queue, [{ ...result, image: { ...image, confirmedId: result.link?.split('/').at(-1) } }]);
                    }
                }
                queue.images = queue.images.filter(image => !finished.has(image.src));
                queue.issue = results.find(result => result.error)?.error ?? '';
                if (queue.issue) queue.enabled = false;
                await commit();
                if (queue.enabled && candidates.length > limit) schedule(state.user);
            }
        }
        for (const { target, queue } of markedDispatches(activeQueues, processor.targets)) {
            await cleanConfirmed(state, target, queue, processor);
        }
        const status = waiting.join(' · ');
        if ((state.status ?? '') !== status) {
            state.status = status;
            state.revision++;
            await save(state);
        }
        trackedByAccount.set(key, { queueRevision: state.queueRevision, images: tracked });
    }

    function schedule(user, checkFolders = false, attempt = 0) {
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
                if (requested && await scan(state) && attempt < 2) schedule(user, true, attempt + 1);
                try { await run(state); }
                catch (error) {
                    state.status = error.status ? error.message : '后台任务暂时无法完成。';
                    state.revision++;
                    await save(state);
                    if ([409, 429, 502, 503].includes(error.status) && attempt < 2) schedule(user, false, attempt + 1);
                }
            })();
            running.set(id, job);
            try { await job; } catch { onError(); }
            finally { running.delete(id); active.delete(id); }
        }, attempt ? 1800 * attempt : 550);
        timer.unref?.();
        pending.timer = timer;
        timers.set(id, pending);
    }

    async function bind(state) {
        const id = idOf(state.user);
        for (const watcher of watches.get(id) ?? []) watcher.close();
        const entries = [];
        for (const folder of state.folders) {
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
        for (const { timer } of timers.values()) clearTimeout(timer);
        timers.clear();
        for (const entries of watches.values()) for (const watcher of entries) watcher.close();
        watches.clear();
        await Promise.allSettled(running.values());
    }
    return { add, removeMissing, replaceArchive, setFolder, syncRuntime, load, deliverySettings, view, refresh, subscribe, start, close, schedule };
}
