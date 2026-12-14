// Read-only directory transport. Both the queue's authoritative scan and the
// gallery's display cache use the same validation, but not the same evidence.
import { imagePath, imageReference, safePart } from './intake.js';
import { gallerySource, isBaiFolder, roleName } from './role-routing.js';

const validFolder = folder => safePart(folder) && isBaiFolder(folder);

async function bounded(request, route, data, signal, timeoutMs) {
    signal?.throwIfAborted?.();
    // Avoid relying on AbortSignal.any (absent in some mobile WebViews).
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener('abort', cancel, { once:true });
    const timer = setTimeout(() => controller.abort(new DOMException('目录读取超时', 'TimeoutError')), timeoutMs);
    try {
        // The host may wrap fetch. Don't let a wrapper ignoring abort block a worker.
        const timeout = new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once:true });
        });
        return await Promise.race([timeout, request('/api/images/' + route, { method:'POST', data, signal:controller.signal })]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

export async function listBaiFolders(request, signal) {
    const folders = await bounded(request, 'folders', {}, signal, 8_000);
    if (!Array.isArray(folders)) throw new Error('酒馆返回了无法读取的图库目录。');
    return [...new Set(folders.filter(validFolder))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

async function readFolder(request, folder, signal, previous, timeoutMs) {
    const names = await bounded(request, 'list', { folder, sortField:'date', sortOrder:'desc' }, signal, timeoutMs);
    if (!Array.isArray(names)) throw new Error('酒馆没有返回图片列表。');
    // Don't allocate thousands of new image objects on every unchanged poll.
    if (previous && previous.names.length === names.length && names.every((name, i) => previous.names[i] === name)) return previous;
    const images = [];
    for (const fileName of new Set(names)) {
        if (!safePart(fileName) || !/\.(png|jpe?g|webp|gif)$/i.test(fileName) || gallerySource(folder, fileName) !== 'bai') continue;
        let src;
        try { src = imagePath(folder, fileName); } catch { continue; }
        images.push({ folder, fileName, src, source:'bai', role:roleName(folder, 'bai') });
    }
    return { names, images };
}

export async function scanBai(request, { onlyRoles, signal, preferred, onFirst, previous, subset, timeoutMs = 5_000 } = {}) {
    const folders = subset ? [...new Set(subset.filter(validFolder))] : (await listBaiFolders(request, signal))
        .filter(folder => !onlyRoles || onlyRoles.has(folder) || onlyRoles.has(roleName(folder)));
    const pending = [...folders];
    const priority = pending.findIndex(folder => roleName(folder) === preferred);
    if (priority > 0) pending.unshift(...pending.splice(priority, 1));
    const completed = new Map();
    let next = 0;
    let painted = false;
    let paintedPreferred = false;
    async function worker() {
        while (next < pending.length && !signal?.aborted) {
            const folder = pending[next++];
            let result;
            try { result = await readFolder(request, folder, signal, previous?.get(folder), timeoutMs); }
            catch { continue; }
            completed.set(folder, result);
            const current = roleName(folder) === preferred;
            if ((!painted || (current && !paintedPreferred)) && result.images.length && onFirst) {
                painted = true;
                if (current) paintedPreferred = true;
                onFirst(result.images, current);
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(pending.length, 5) }, worker));
    // A cancelled send is different from reaching a scan deadline. On deadline
    // *every* not-yet-complete folder is unavailable, never an empty folder.
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
    const unavailable = new Set(folders.filter(folder => !completed.has(folder)));
    const images = folders.flatMap(folder => completed.get(folder)?.images ?? []);
    return { folders, completed, images, failed:unavailable.size, unavailable };
}

// An R3 card is only a hint to re-read a folder approved by the Tavern API.
// Never publish payloads, send a URL or infer a "generated" mark from the DOM.
export function baiHint(path, origin) {
    const ref = imageReference(path, origin);
    if (!ref || !validFolder(ref.folder) || !/^bbi_/i.test(ref.fileName)
        || gallerySource(ref.folder, ref.fileName) !== 'bai') return null;
    return ref;
}

// Only directory metadata is read by this scheduler; it has no write port.
// At most 4 concurrent folder reads and one discovery, always reserving a
// folder slot for fresh evidence. Never wait for the slowest sibling to paint.
export function galleryWatcher({ request, canRead, activeRole, knownImage, onRows, onIssue, checkArchive }) {
    let folders = [];
    let cache = new Map();
    const dirty = new Set();
    const readers = new Map();
    let turn = 0;
    let discovering;
    let wake;
    let lastRead = 0;
    let lastDiscovery = 0;
    let nextDiscovery = 0;
    let nextSweep = 0;
    let nextArchive = 0;

    function stop() {
        clearTimeout(wake);
        wake = undefined;
        discovering?.abort();
        discovering = undefined;
        for (const [folder, job] of readers) {
            if (job.urgent && dirty.size < 16) dirty.add(folder);
            job.controller.abort();
        }
        readers.clear();
    }
    function reset(scan) {
        stop();
        folders = scan.folders;
        cache = scan.completed;
        nextDiscovery = Date.now() + 20_000;
        nextSweep = Date.now() + 5_800;
    }
    function soon() {
        if (wake !== undefined || !canRead()) return;
        wake = setTimeout(() => { wake = undefined; tick(); }, Math.max(12, 250 - (Date.now() - lastRead)));
    }
    function enqueue(folder) {
        if (dirty.size < 16) dirty.add(folder);
    }
    function hint(path) {
        const image = baiHint(path, location.origin);
        if (!image || knownImage(image.src)) return;
        enqueue(image.folder);
        soon();
    }
    function discover(now) {
        if (discovering) return;
        lastDiscovery = now;
        nextDiscovery = now + 20_000;
        const task = discovering = new AbortController();
        const unknown = [...dirty].filter(name => !folders.includes(name));
        void listBaiFolders(request, task.signal).then(list => {
            if (task !== discovering || !canRead()) return;
            const previous = new Set(folders);
            const current = new Set(list);
            for (const name of unknown) if (!current.has(name)) dirty.delete(name);
            for (const name of list) if (!previous.has(name)) enqueue(name);
            const removed = new Map();
            for (const name of previous) if (!current.has(name)) {
                readers.get(name)?.controller.abort();
                readers.delete(name);
                dirty.delete(name);
                cache.delete(name);
                removed.set(name, []);
            }
            folders = list;
            // Retire display-only rows only after successful discovery.
            // Never use this observation to mutate a queue or delete a file.
            if (removed.size) onRows(removed, { completed:new Map(), unavailable:[], removed:removed.keys() });
        }).catch(error => {
            if (task !== discovering || !canRead()) return;
            for (const name of unknown) dirty.delete(name);
            onIssue(error);
        }).finally(() => {
            if (task !== discovering) return;
            discovering = undefined;
            if (dirty.size) soon();
        });
    }
    function start(name, urgent) {
        if (!name || readers.has(name) || readers.size >= (urgent ? 4 : 3)) return;
        const controller = new AbortController();
        readers.set(name, { urgent, controller });
        dirty.delete(name);
        const valid = () => !controller.signal.aborted && canRead() && folders.includes(name);
        void readFolder(request, name, controller.signal, cache.get(name), 3_500).then(entry => {
            if (!valid()) {
                if (urgent && !controller.signal.aborted) enqueue(name);
                return;
            }
            const changed = new Map();
            if (cache.get(name) !== entry) {
                cache.set(name, entry);
                changed.set(name, entry.images);
            }
            onRows(changed, { completed:new Map([[name, entry]]), unavailable:[] });
        }).catch(error => {
            if (valid()) onRows(new Map(), { completed:new Map(), unavailable:[name] });
        }).finally(() => {
            if (controller.signal.aborted) return;
            readers.delete(name);
            if (dirty.size) soon();
        });
    }
    function tick() {
        if (!canRead()) return;
        const now = Date.now();
        if (now >= nextArchive) {
            nextArchive = now + 3_800;
            checkArchive();
        }
        if (dirty.size && now - lastRead < 250) { soon(); return; }
        if (now >= nextDiscovery || (now - lastDiscovery >= 2_000 && [...dirty].some(name => !folders.includes(name)))) discover(now);
        if (dirty.size) {
            lastRead = now;
            for (const name of dirty) if (folders.includes(name)) start(name, true);
        }
        if (now < nextSweep) return;
        nextSweep = now + 5_800;
        const role = activeRole();
        start(folders.find(name => roleName(name) === role), false);
        if (folders.length) {
            for (let i = 0; i < 2; i++) start(folders[turn++ % folders.length], false);
        }
    }
    return {
        stop, reset, hint, tick,
        // A queue check has independently read authoritative file names.
        // Forward new additions to the view only (never in reverse).
        offer(scan) {
            if (!canRead()) return;
            const changes = new Map();
            for (const [name, entry] of scan.completed) {
                if (!folders.includes(name) || !entry.images.some(image => !knownImage(image.src))) continue;
                const previous = cache.get(name);
                const paths = new Set(entry.images.map(image => image.src));
                if (previous && previous.images.some(image => !paths.has(image.src))) {
                    // A possibly newer watcher observation exists. A targeted
                    // read is safer than replacing it with this older sample.
                    enqueue(name);
                    soon();
                    continue;
                }
                readers.get(name)?.controller.abort();
                readers.delete(name);
                dirty.delete(name);
                cache.set(name, entry);
                changes.set(name, entry.images);
            }
            if (changes.size) onRows(changes, {completed:changes, unavailable:[]});
        },
        resume() { nextSweep = nextArchive = nextDiscovery = 0; soon(); },
        recover() { if (dirty.size) soon(); },
    };
}
