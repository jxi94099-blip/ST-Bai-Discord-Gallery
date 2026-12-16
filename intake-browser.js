import { generatedEvent, imageReference, isStarMapSource, mergeImages, normalizeGenerated, normalizeImage, normalizedFolder } from './intake.js';
import { imageSourceLabel } from './image-sources.js';
import { imageHash, maxImageBytes, signatureMatches } from './browser-delivery.js';

const api = '/api/plugins/bai-discord/library';
const extensions = [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif']];

export function createIntake({ request, account, onChange, onError, authorizeRetry, origin = location.origin }) {
    const key = 'bai-discord/intake/' + account;
    const local = () => {
        try { const value = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(value) ? value : []; }
        catch { return []; }
    };
    const keep = images => localStorage.setItem(key, JSON.stringify(images));
    const call = (suffix, data) => request(api + suffix, {
        method: data === undefined ? 'GET' : 'POST', data, redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
    // The worker can briefly own the profile while a user edits a folder.
    // This helper is ONLY for inventory metadata: retry an explicit rejection
    // before execution, never ambiguous failures or delivery requests.
    async function editInventory(path, data) {
        const waits = path === '/intake' ? [35, 80, 180, 400, 800, 1600, 3200] : [70, 170, 390, 800];
        for (let i = 0; ; i++) {
            try { return await call(path, data); }
            catch (error) {
                if (error.status !== 409 || error.code !== 'relay-not-sent' || i === waits.length) throw error;
                await new Promise(resolve => setTimeout(resolve, waits[i]));
                if (closed) throw error;
                await authorizeRetry?.();
            }
        }
    }
    let closed = false;
    let server = null;
    let events;
    let lastRevision;
    let reading;
    let changedWhileReading = false;
    let serial = Promise.resolve();
    let reportedArchive;
    let requestedArchive;
    let interruptRetry;
    const locked = action => {
        const next = serial.then(action);
        serial = next.catch(() => {});
        return next;
    };
    const images = () => mergeImages(server?.images ?? [], local()).images.filter(image => !isStarMapSource(image.source));
    const state = () => ({ available: Boolean(server), images: images(), folders: server?.folders ?? [], status: server?.status ?? '' });
    const publish = () => onChange?.({ ...state(), queueRevision: server?.queueRevision ?? server?.revision }, server);

    async function read({ reconnect = false } = {}) {
        if (reading) return reading;
        reading = (async () => {
            try {
                const next = await call(reconnect ? '/refresh' : '', reconnect ? {} : undefined);
                if (!server || next.revision >= server.revision) server = next;
                if (!events && typeof EventSource === 'function') {
                    events = new EventSource(api + '/events');
                    events.addEventListener('library', event => {
                        if (event.data !== 'ready' && event.data === lastRevision) return;
                        lastRevision = event.data;
                        if (reading) changedWhileReading = true;
                        else void read().catch(onError);
                    });
                }
            } catch (error) {
                if (![404, 405].includes(error.status)) throw error;
                if ([404, 405].includes(error.status)) {
                    // A restored or replaced relay may not know the last acknowledged gallery.
                    reportedArchive = undefined;
                    lastRevision = undefined;
                    server = null;
                    events?.close();
                    events = undefined;
                }
            }
            publish();
            return state();
        })().finally(() => {
            reading = undefined;
            // A newer SSE revision arriving during this GET must not be lost.
            if (changedWhileReading) {
                changedWhileReading = false;
                if (server && Number(lastRevision) !== server.revision) void read().catch(onError);
            }
        });
        return reading;
    }

    async function localExists(image) {
        const response = await fetch(image.src, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin',
            redirect: 'error', signal: AbortSignal.timeout(8_000) });
        return response.ok && /^image\//i.test(response.headers.get('content-type') ?? '');
    }

    function add(records, batch) {
        return locked(async () => {
            if (batch && pendingEvents === batch) pendingEvents = undefined;
            if (closed) return 0;
            if (!records.length) return 0;
            if (!server) await read();
            if (server) {
                let remaining = records;
                let added = 0;
                for (const delay of [0, 120, 350, 900]) {
                    if (delay) {
                        await new Promise(resolve => setTimeout(resolve, delay));
                        if (closed) return added;
                        await authorizeRetry?.();
                    }
                    const result = await editInventory('/intake', { images: remaining });
                    if (!server || result.revision >= server.revision) server = result;
                    added += result.added;
                    publish();
                    if (result.accepted === remaining.length) return added;
                    // Retry only explicitly unaccepted generated files. Never replay accepted
                    // paths, including ones which may already have been cleaned up.
                    const retry = result.retryIndices;
                    if (!batch || !Array.isArray(retry) || !retry.length ||
                        new Set(retry).size !== retry.length || retry.length + result.accepted !== remaining.length ||
                        !retry.every(i => Number.isInteger(i) && remaining[i]?.kind === 'generated')) break;
                    remaining = retry.map(i => remaining[i]);
                }
                throw new Error('部分图片的酒馆原图尚不可读。');
            }
            let remaining = records;
            let added = 0;
            for (const delay of [0, 120, 350, 900]) {
                if (delay) {
                    await new Promise(resolve => setTimeout(resolve, delay));
                    if (closed) return added;
                    await authorizeRetry?.();
                }
                const verified = [];
                for (let offset = 0; offset < remaining.length; offset += 6) {
                    const page = remaining.slice(offset, offset + 6);
                    verified.push(...await Promise.all(page.map(record => localExists(record).catch(() => false))));
                }
                const valid = remaining.filter((_, index) => verified[index]);
                if (valid.length) {
                    const merged = mergeImages(local(), valid);
                    keep(merged.images);
                    added += merged.additions;
                    publish();
                }
                remaining = remaining.filter((_, index) => !verified[index]);
                if (!remaining.length) return added;
                if (!batch) break;
            }
            throw new Error('部分图片的酒馆原图尚不可读。');
        });
    }


    function removeMissing(paths) {
        return locked(async () => {
            const selected = new Set(paths);
            keep(local().filter(image => !selected.has(image.src)));
            if (server) {
                for (let offset = 0; offset < paths.length; offset += 1000) {
                    const result = await editInventory('/remove-missing', { paths: paths.slice(offset, offset + 1000) });
                    if (result.revision >= server.revision) server = result;
                }
            }
            publish();
        });
    }

    // Reserve the serial slot on the first event. Later events can join it only
    // until the read starts, never across an explicit inventory operation.
    let pendingEvents;
    function generated(detail) {
        const records = normalizeGenerated(detail, origin);
        if (!records.length) return;
        if (pendingEvents && pendingEvents.tail === serial && pendingEvents.rows.length + records.length <= 100) {
            pendingEvents.rows.push(...records);
            return;
        }
        const batch = { rows: records };
        const done = add(records, batch);
        batch.tail = serial;
        pendingEvents = batch;
        void done.catch(onError);
    }

    // One unacknowledged first observation per save. Keep it on a failed
    // POST so a later retry cannot swallow additions as historical files.
    const firstViews = new Map();
    const sameRows = (a, b) => a.length === b.length && a.every((row, i) =>
        row.src === b[i].src && row.role === b[i].role);
    const sameReport = (report, chatId, rows) =>
        report?.chatId === chatId && sameRows(rows, report.rows);
    function archive(references, chatId, first, requireServer = false) {
        if (closed || !server && !requireServer) return Promise.resolve();
        if (references.length > 5000 || first?.length > 5000) {
            return Promise.reject(new Error('星绘存档超过后台单次 5000 张限制，未上报，请先核对存档。'));
        }
        // Compare against copied rows, not a mutable array reference. During
        // a missing-file backoff identical polls must not cut the delay short.
        if (sameReport(requestedArchive, chatId, references)) return requestedArchive.done;
        if (!requestedArchive && sameReport(reportedArchive, chatId, references)) return Promise.resolve();
        const mapRows = rows => rows.map(({ src, role }) => ({ src, role }));
        if (first && !firstViews.has(chatId)) {
            if (firstViews.size >= 32) firstViews.delete(firstViews.keys().next().value);
            firstViews.set(chatId, mapRows(first));
        }
        if (!server) return Promise.resolve();
        const report = { chatId, rows:mapRows(references) };
        const records = references.map(image => ({ ...image, chatId, source:'starmap', sourceLabel:imageSourceLabel('starmap'), kind:'generated' }));
        requestedArchive = report;
        interruptRetry?.();
        report.done = locked(async () => {
            // A → B → A can be queued while the server still shows A.
            if (closed || sameReport(reportedArchive, chatId, records)) return;
            reportedArchive = undefined;
            const delays = [120, 350, 900, 1800];
            const busyWaits = [35, 80, 180, 400, 800, 1600, 3200, 4600];
            const initial = firstViews.get(chatId);
            const diff = initial && !sameRows(initial, records);
            async function post(images, baseline) {
                let result;
                for (let attempt = 0; ; attempt++) {
                    if (closed) return;
                    try { result = await call('/archive', { chatId, images, ...(baseline && { baseline }) }); break; }
                    catch (error) {
                        if (error.status !== 409 || error.code !== 'relay-not-sent' || attempt === busyWaits.length) throw error;
                        await new Promise(resolve => setTimeout(resolve, busyWaits[attempt]));
                        if (closed) return;
                        await authorizeRetry?.();
                    }
                }
                if (!Array.isArray(result?.images) || !Number.isFinite(result.revision)) {
                    throw new Error('未能确认星绘画廊已上报，将在下次读取时重试。');
                }
                if (firstViews.get(chatId) === initial) firstViews.delete(chatId);
                if (!server || result.revision >= server.revision) {
                    const changed = server?.queueRevision !== result.queueRevision;
                    server = result;
                    if (changed && server.mode !== 'browser') publish();
                }
                return result;
            }
            const atomic = server?.archiveBaseline === true;
            if (diff && !atomic) {
                // Old relays: replay only an actual subset of this same
                // gallery, never an obsolete/swiped-out picture as visible.
                const current = new Map(records.map(row => [row.src, row.role]));
                if (initial.every(row => current.has(row.src) && current.get(row.src) === row.role)) {
                    if (!await post(initial)) return;
                }
            }
            for (let attempt = 0; ; attempt++) {
                const result = await post(records, !attempt && diff && atomic ? initial : null);
                if (!result) return;
                // StarMap can signal completion just before the file is readable.
                const paths = new Set(result.images.filter(image => image.source === 'starmap' && image.chatId === chatId)
                    .map(image => image.src));
                let missing = 0;
                for (const image of records) if (!paths.has(image.src)) missing++;
                if (!missing) { reportedArchive = { chatId, rows:report.rows }; return; }
                if (requestedArchive !== report || result.mode === 'browser') return;
                if (attempt >= delays.length) {
                    onError?.(new Error('有 ' + missing + ' 张星绘原图暂未被服务器收录，请确认文件可读后刷新画廊。'));
                    return;
                }
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, busyWaits[attempt]);
                    interruptRetry = () => { clearTimeout(timer); resolve(); };
                });
                interruptRetry = undefined;
                if (requestedArchive !== report || closed) return;
                await authorizeRetry?.();
            }
        }).finally(() => {
            if (requestedArchive === report) requestedArchive = undefined;
        });
        return report.done;
    }

    async function manual(src, label, role) {
        const item = normalizeImage({ src, source: 'manual', sourceLabel: label || '手动收录', kind: 'manual', role }, origin);
        if (!item) throw new Error('请填写酒馆里可读取的原图地址。');
        return add([item]);
    }

    async function upload(file, role) {
        if (file.size > maxImageBytes) throw new Error('单张图片最多 20 MiB。');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const format = extensions.find(([, mime]) => signatureMatches(bytes, mime))?.[0];
        if (!format) throw new Error('请选择 PNG、JPEG、WebP 或 GIF。');
        let base64 = '';
        for (let offset = 0; offset < bytes.length; offset += 24 * 1024) {
            base64 += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24 * 1024)));
        }
        const filename = 'manual-' + await imageHash(bytes);
        const response = await request('/api/images/upload', {
            method: 'POST', data: { image: base64, format, ch_name: '图库投递_手动收录', filename },
        });
        if (!imageReference(response?.path, origin)) throw new Error('酒馆没有返回可用的原图地址。');
        return manual(response.path, '手动收录', role);
    }

    function folder(action, input) {
        return locked(async () => {
            const entry = normalizedFolder(input);
            if (!entry) throw new Error('请填写有效的原图目录和插件来源名。');
            const result = await editInventory('/folder', { action, folder: entry });
            if (!server || result.revision >= server.revision) server = result;
            publish();
            return state();
        });
    }

    const listen = event => generated(event.detail);
    window.addEventListener(generatedEvent, listen);
    return { read, state, available: () => Boolean(server), add, removeMissing, folder, manual, upload, archive, forgetLocal() { localStorage.removeItem(key); },
        close() { closed = true; firstViews.clear(); requestedArchive = undefined; interruptRetry?.(); events?.close(); window.removeEventListener(generatedEvent, listen); } };
}
