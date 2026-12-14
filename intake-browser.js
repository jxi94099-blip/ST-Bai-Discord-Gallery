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
        const waits = [70, 170, 390, 800];
        for (let i = 0; ; i++) {
            try { return await call(path, data); }
            catch (error) {
                if (error.status !== 409 || error.code !== 'relay-not-sent' || i === waits.length) throw error;
                await new Promise(resolve => setTimeout(resolve, waits[i]));
                await authorizeRetry?.();
            }
        }
    }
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

    function add(records) {
        return locked(async () => {
            if (!records.length) return 0;
            if (!server) await read();
            if (server) {
                const result = await call('/intake', { images: records }).catch(async error => {
                    if (error.status !== 409) throw error;
                    await new Promise(resolve => setTimeout(resolve, 1200));
                    return call('/intake', { images: records });
                });
                if (!server || result.revision >= server.revision) server = result;
                publish();
                if (result.accepted < records.length) throw new Error('部分图片的酒馆原图尚不可读。');
                return result.added;
            }
            const verified = await Promise.all(records.map(record => localExists(record).catch(() => false)));
            const merged = mergeImages(local(), records.filter((record, index) => verified[index]));
            keep(merged.images);
            publish();
            if (verified.includes(false)) throw new Error('部分图片的酒馆原图尚不可读。');
            return merged.additions;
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

    function generated(detail) { return add(normalizeGenerated(detail, origin)); }

    function archive(references, chatId) {
        const records = references.map(image => ({ ...image, chatId, source: 'starmap', sourceLabel: imageSourceLabel('starmap'), kind: 'generated' }));
        const signature = JSON.stringify([chatId, records.map(image => [image.src, image.role])]);
        if (!server || records.length > 5000) return Promise.resolve();
        requestedArchive = signature;
        interruptRetry?.();
        return locked(async () => {
            // Compare only after older reports complete: A → B → A can be
            // queued while the server is still showing A.
            if (signature === reportedArchive) return;
            reportedArchive = undefined;
            const delays = [300, 800, 1600, 3200, 5000];
            for (let attempt = 0; ; attempt++) {
                let result;
                try { result = await call('/archive', { chatId, images: records }); }
                catch (error) {
                    if (error.status !== 409 || error.code !== 'relay-not-sent' || attempt === delays.length) throw error;
                    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
                    continue;
                }
                if (!server || result.revision >= server.revision) {
                    const changed = server?.queueRevision !== result.queueRevision;
                    server = result;
                    if (changed && server.mode !== 'browser') publish();
                }
                // StarMap can signal completion just before the file is readable.
                // A successful request does not mean all paths were accepted.
                const paths = new Set(result.images.filter(image => image.source === 'starmap' && image.chatId === chatId)
                    .map(image => image.src));
                const missing = records.filter(image => !paths.has(image.src)).length;
                if (!missing) { reportedArchive = signature; return; }
                if (requestedArchive !== signature || result.mode === 'browser') return;
                if (attempt >= 3) {
                    onError?.(new Error('有 ' + missing + ' 张星绘原图暂未被服务器收录，请确认文件可读后刷新画廊。'));
                    return;
                }
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, delays[attempt]);
                    interruptRetry = () => { clearTimeout(timer); resolve(); };
                });
                interruptRetry = undefined;
                if (requestedArchive !== signature) return;
            }
        });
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

    const listen = event => void generated(event.detail).catch(onError);
    window.addEventListener(generatedEvent, listen);
    return { read, state, add, removeMissing, folder, manual, upload, archive, forgetLocal() { localStorage.removeItem(key); },
        close() { requestedArchive = undefined; interruptRetry?.(); events?.close(); window.removeEventListener(generatedEvent, listen); } };
}
