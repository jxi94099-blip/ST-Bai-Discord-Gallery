import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const maxBytes = 8 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');
const profileOf = request => digest(request.user.directories.root);
const queues = new Map();
async function serialize(file, action) {
    const next = (queues.get(file) ?? Promise.resolve()).then(action);
    const done = next.catch(() => {});
    queues.set(file, done);
    try { return await next; }
    finally { if (queues.get(file) === done) queues.delete(file); }
}
function isBase64(text, length) {
    if (typeof text !== 'string' || !text.length || text.length > maxBytes || text.length % 4 !== 0) return false;
    const bytes = Buffer.from(text, 'base64');
    return (length ? bytes.length === length : bytes.length >= 16) && bytes.toString('base64') === text;
}
function valid(record) {
    return record?.v === 1 && Object.keys(record).length === 5
        && isBase64(record.salt, 16) && isBase64(record.revision, 16) && isBase64(record.iv, 12)
        && isBase64(record.data) && JSON.stringify(record).length <= maxBytes;
}
async function read(file) {
    try {
        const value = JSON.parse(await readFile(file, 'utf8'));
        // Older previews wrapped the same ciphertext in extra metadata.
        // Read without rewriting; only a successful ordinary save replaces it.
        if (value?.v !== 1 || !valid(value.record)) throw new Error('Invalid sync vault');
        return value.record;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}
async function save(file, doc) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temp, JSON.stringify(doc), { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
    } finally { await rm(temp, { force: true }).catch(() => {}); }
}
export function registerSyncVault({ route, storageDirectory, failure }) {
    const dir = join(storageDirectory, 'sync-vault');
    const fileFor = id => join(dir, id + '.json');
    const conflict = () => failure(409, '另一台设备已更新了同步配置，请刷新后重试。', 'sync-conflict');
    function endpoint(method, path, handler) {
        route(method, '/sync/' + path, ({ request }) => {
            // A second tab can change the session cookie of an already open gallery.
            // Never use this client hint for identity or filesystem paths.
            const expected = request.headers?.['x-bai-sync-account'];
            if (expected !== undefined && expected !== encodeURIComponent(request.user.profile?.handle ?? '')) {
                throw failure(403, '酒馆账号已切换，请刷新页面。', 'sync-forbidden');
            }
            return handler(request);
        }, true, false);
    }
    endpoint('get', 'status', async request => ({
        version: 1, exists: !!(await read(fileFor(profileOf(request)))),
    }));
    endpoint('get', 'vault', request => {
        const file = fileFor(profileOf(request));
        return serialize(file, async () => ({ version: 1, record: await read(file) }));
    });
    endpoint('post', 'vault', request => {
        const file = fileFor(profileOf(request));
        return serialize(file, async () => {
            const prior = await read(file);
            const { expected, record } = request.body ?? {};
            if (!valid(record) || (expected !== null && !isBase64(expected, 16))) {
                throw failure(400, '同步密文或版本无效。', 'sync-invalid');
            }
            if ((prior?.revision ?? null) !== expected || (prior && (prior.salt !== record.salt
                || prior.iv === record.iv || prior.revision === record.revision))) throw conflict();
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await save(file, { v: 1, record });
            return { version: 1, revision: record.revision };
        });
    });
}
