import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripGenerationMetadata } from './image-metadata.mjs';
import { stripStealthPng } from './stealth-png.mjs';
import nacl from './tweetnacl.cjs';
import { registerSyncVault } from './sync-vault.mjs';
import { createLibrary } from './library.mjs';
import { priorReceiptBlocked } from './archive-marks.mjs';
import { openGalleryDatabase, jsonReceipts } from './gallery-database.mjs';
import { imagePath } from './intake.mjs';
import { createReceiptInventory } from './receipt-inventory.mjs';

export const info = {
    id: 'bai-discord',
    version: '2.12.11',
    name: '图库投递',
    description: '将图库中选中的图片发到指定的 Discord 帖子。',
};

const idPattern = /^\d{17,20}$/;
const receiptIdPattern = /^\d{17,20}:[a-f0-9]{64}$/;
const receiptId = (threadId, bytes) => `${threadId}:${createHash('sha256').update(bytes).digest('hex')}`;
const isRecordedUpload = receipt => Boolean(receipt && !receipt.pending && (receipt.messageId || receipt.reviewed === 'uploaded'));
const imageReceiptIds = (threadId, { rawBytes, cleanBytes }) => [...new Set(
    rawBytes === cleanBytes ? [receiptId(threadId, rawBytes)] : [receiptId(threadId, cleanBytes), receiptId(threadId, rawBytes)],
)];
const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const maxImageBytes = 20 * 1024 * 1024;
const maxAttachments = 10;
// Leave room for multipart headers below Discord's 25 MiB request limit.
const maxBatchBytes = 25 * 1024 * 1024 - 32 * 1024;
const discordHosts = new Set(['discord.com', 'www.discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);
const apiBase = 'https://discord.com/api/v10/webhooks';
const folderPrefix = '柏宝绘_';
const previewFolder = '柏宝绘_画师串';

class RequestError extends Error {
    constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function parseDiscordUrl(input) {
    if (typeof input !== 'string' || input.length > 500) return null;
    try {
        const url = new URL(input.trim());
        if (url.protocol === 'https:' && discordHosts.has(url.hostname) && !url.port && !url.username && !url.password) return url;
    } catch {
        // Invalid inputs are handled by the route validators.
    }
    return null;
}

function parseThread(input) {
    const parts = parseDiscordUrl(input)?.pathname.match(/^\/channels\/(\d{17,20})\/(\d{17,20})(?:\/\d{17,20})?\/?$/);
    if (!parts) throw new RequestError(400, '请在 Discord 对帖子点「复制链接」，再粘贴完整链接。');
    return { guildId: parts[1], threadId: parts[2] };
}

function parseWebhook(input) {
    const parts = parseDiscordUrl(input)?.pathname.match(/^\/api(?:\/v\d+)?\/webhooks\/(\d{17,20})\/([\w-]{30,150})\/?$/);
    if (!parts) throw new RequestError(400, '请粘贴 Discord「复制 Webhook URL」得到的完整地址。');
    return { id: parts[1], token: parts[2] };
}

export function parseManagedTarget(entry) {
    const { account, label, link, webhookUrl } = entry ?? {};
    if (typeof account !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(account)) throw new RequestError(400, '请填写有效的酒馆账号 ID。');
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 100) throw new RequestError(400, '请填写 1–100 字的帖子备注。');
    return { account, target: { label: label.trim(), folder: '', ...parseThread(link) }, webhook: parseWebhook(webhookUrl) };
}

function publicSettings({ targets, webhooks }) {
    return {
        targets,
        webhooks: Object.values(webhooks).map(({ id, name, channelId, guildId }) => ({ id, name, channelId, guildId })),
    };
}

async function loadState(file) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { targets: [], webhooks: {}, receipts: {} };
    }
}

async function saveState(file, state) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
    } finally {
        await rm(temporary, { force: true }).catch(() => {});
    }
}

function safeName(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 255
        && !/[\\/:\x00-\x1f]/.test(value) && value !== '.' && value !== '..' && !/[. ]$/.test(value);
}

function isImage(bytes, mime) {
    if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (mime === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    if (mime === 'image/gif') return /^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6));
    return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

async function readGalleryImage(userImages, folder, fileName, { inventory = false } = {}) {
    const folders = typeof folder === 'string' && folder ? folder.split('/') : [];
    try { imagePath(folder, fileName); }
    catch { throw new RequestError(400, '只能使用当前账号图库内的原图。'); }
    const mime = imageTypes[extname(fileName).toLowerCase()];
    if (!mime) throw new RequestError(415, '仅支持 PNG、JPEG、WebP 和 GIF。');
    try {
        const root = await realpath(userImages);
        const source = await realpath(join(root, ...folders, fileName));
        const relativePath = relative(root, source);
        if (isAbsolute(relativePath) || relativePath !== [...folders, fileName].join(sep)) {
            throw new RequestError(400, '图片路径超出当前酒馆账号的图库。');
        }
        const file = await open(source, 'r');
        try {
            const stat = await file.stat();
            if (!stat.isFile()) throw new RequestError(400, '该路径不是图片文件。');
            if (stat.size > maxImageBytes) throw new RequestError(413, '单张图片超过 20 MiB，请缩小后再上传。');
            const bytes = await file.readFile();
            if (bytes.length > maxImageBytes) throw new RequestError(413, '单张图片超过 20 MiB，请缩小后再上传。');
            if (!isImage(bytes, mime)) {
                if (!inventory) throw new RequestError(415, '文件内容与图片格式不符。');
                const detected = Object.values(imageTypes).find(type => isImage(bytes, type));
                return { bytes, mime: detected, invalid: true };
            }
            return { bytes, mime };
        } finally {
            await file.close();
        }
    } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new RequestError(404, '图片已移动或删除，请刷新图库。');
        throw error;
    }
}

function webhookEndpoint({ id, token }) {
    return `${apiBase}/${id}/${token}`;
}

async function verifyWebhook(input, fetchDiscord) {
    const webhook = parseWebhook(input);
    let response;
    try {
        response = await fetchDiscord(webhookEndpoint(webhook), { redirect: 'error', signal: AbortSignal.timeout(12_000) });
    } catch {
        throw new RequestError(502, '酒馆服务器连不上 Discord，请检查服务器网络。');
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([401, 403, 404].includes(response.status)) throw new RequestError(400, 'Discord 无法识别这个 Webhook，请检查是否已删除或重新生成。');
        throw new RequestError(502, `Discord 暂时无法验证 Webhook（HTTP ${response.status}）。`);
    }
    const result = await response.json().catch(() => null);
    if (result?.id !== webhook.id || result.type !== 1 || !idPattern.test(result.channel_id) || !idPattern.test(result.guild_id)) {
        throw new RequestError(400, '请使用帖子所在频道创建的传入 Webhook。');
    }
    return { ...webhook, name: result.name || 'Discord Webhook', channelId: result.channel_id, guildId: result.guild_id };
}

function sendError(status, discordCode) {
    if (status === 429) return 'Discord 限流，请稍后再试。';
    if (status === 413 || [40005, 50045].includes(discordCode)) return '图片超过目标 Discord 频道允许的附件大小。';
    if ([401, 404].includes(status) && discordCode === 10015) return 'Webhook 已失效，请编辑帖子并更换 Webhook。';
    if ([400, 403, 404].includes(status)) return 'Discord 拒绝发帖，请检查帖子是否存在、是否锁定，以及 Webhook 是否属于该帖子所在的频道。';
    return `Discord 拒绝了这次上传（HTTP ${status}）。`;
}

async function postImages(target, webhook, images, fetchDiscord) {
    const endpoint = `${webhookEndpoint(webhook)}?wait=true&thread_id=${target.threadId}`;
    for (let attempt = 0; attempt < 2; attempt++) {
        const form = new FormData();
        form.set('payload_json', JSON.stringify({ allowed_mentions: { parse: [] } }));
        images.forEach(({ bytes, mime, fileName }, index) => {
            form.set(`files[${index}]`, new Blob([bytes], { type: mime }), fileName);
        });
        const response = await fetchDiscord(endpoint, { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(45_000) });
        const result = await response.json().catch(() => null);
        if (response.ok && idPattern.test(result?.id) && result.channel_id === target.threadId) return result.id;
        if (response.ok || response.status >= 500 || response.status === 408) throw pendingError();
        const wait = Number(result?.retry_after ?? response.headers.get('retry-after'));
        if (response.status === 429 && attempt === 0 && wait > 0 && wait <= 5) {
            await delay(Math.ceil(wait * 1000));
            continue;
        }
        if (images.length > 1 && (response.status === 413 || [30015, 40005, 50045].includes(result?.code))) {
            throw splitBatchError();
        }
        throw new RequestError(response.status === 429 ? 429 : 422, sendError(response.status, result?.code), 'rejected');
    }
}

function pendingError() {
    return new RequestError(409, 'Discord 的发送结果未确认。请先打开帖子查看，再决定是否重试。', 'pending');
}

function splitBatchError() {
    return new RequestError(413, '这条评论的附件超过 Discord 限制，需要拆成多条发送。', 'split-batch');
}

async function prepareImage(userImages, reference, stripMetadata, options) {
    const { folder, fileName } = reference ?? {};
    const image = await readGalleryImage(userImages, folder, fileName, options);
    let cleanBytes = image.bytes;
    let attachment = image.bytes;
    try {
        if (image.mime) cleanBytes = stripGenerationMetadata(image.bytes, image.mime);
        if (stripMetadata) attachment = await stripStealthPng(cleanBytes, image.mime);
    } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
        if (stripMetadata) {
            throw new RequestError(415, '这张图的文件结构无法无损清理参数，附件未发送。若确定可以发送原文件，请取消勾选后重试。');
        }
    }
    if (attachment.length > maxImageBytes) throw new RequestError(413, '清理参数后，单张图片仍超过 20 MiB。');
    return { ...image, bytes: attachment, rawBytes: image.bytes, cleanBytes, fileName };
}

async function inspectRelayImages({ request }, receiptInventory) {
    const { images, stripMetadata, proofAccount } = request.body ?? {};
    if (proofAccount !== undefined && (typeof proofAccount !== 'string' || !proofAccount
        || proofAccount !== request.user?.profile?.handle || stripMetadata !== false)) {
        throw new RequestError(403, '酒馆账号或原图核验请求已变化。', 'sync-forbidden');
    }
    const limit = stripMetadata === false ? 30 : maxAttachments;
    if (!Array.isArray(images) || !images.length || images.length > limit) {
        throw new RequestError(400, `请选择 1–${limit} 张待检查的图库图片。`, 'relay-not-sent');
    }
    const fingerprints = new Map();
    async function inspect(reference) {
        try {
            if (stripMetadata === false) {
                const { values: [rawHash, hash = rawHash], size } = await receiptInventory.inspect(request.user, reference, fingerprints);
                return { hash, rawHash, size };
            }
            const { bytes, rawBytes, cleanBytes } = await prepareImage(request.user.directories.userImages, reference, stripMetadata !== false);
            const hash = createHash('sha256').update(cleanBytes).digest('hex');
            const rawHash = cleanBytes === rawBytes ? hash : createHash('sha256').update(rawBytes).digest('hex');
            return { hash, rawHash, size: bytes.length };
        } catch (error) {
            return failedImage(error instanceof RequestError ? error : new RequestError(500, 'VPS 无法读取选中的图库文件。'));
        }
    }
    const results = [];
    for (let offset = 0; offset < images.length; offset += 3) {
        results.push(...await Promise.all(images.slice(offset, offset + 3).map(inspect)));
    }
    try { receiptInventory.persist(request.user, fingerprints); }
    catch {
        // As with a failed individual fingerprint write, report no evidence.
        return {results:images.map(()=>failedImage(new RequestError(500,'VPS 无法核对图库文件。'))), ...(proofAccount !== undefined && {proofAccount})};
    }
    return { results, ...(proofAccount !== undefined && {proofAccount}) };
}

async function relayWebhook({ request }, fetchDiscord) {
    const { operation, webhook, threadId, messageId, payload, images } = request.body ?? {};
    const reject = (message, status = 400) => new RequestError(status, message, 'relay-not-sent');
    if (typeof webhook?.id !== 'string' || !idPattern.test(webhook.id)
        || typeof webhook.token !== 'string' || !/^[\w-]{30,150}$/.test(webhook.token)) throw reject('Webhook 配置无效，请重新保存。');
    let endpoint = webhookEndpoint(webhook);
    let body;
    let timeout = 12_000;
    if (operation === 'receipt') {
        if (typeof threadId !== 'string' || !idPattern.test(threadId) || typeof messageId !== 'string' || !idPattern.test(messageId)) {
            throw reject('Discord 回复编号无效。');
        }
        endpoint += `/messages/${messageId}?thread_id=${threadId}`;
    } else if (operation === 'execute') {
        if (!Array.isArray(images) || images.length > maxAttachments) throw reject('每条评论最多可附 10 张图片。');
        endpoint += '?wait=true';
        const firstPost = !threadId;
        const parameters = { allowed_mentions: { parse: [] } };
        if (firstPost) {
            if (typeof payload?.thread_name !== 'string' || !payload.thread_name.trim() || payload.thread_name.length > 100) throw reject('请输入有效的帖子标题。');
            parameters.thread_name = payload.thread_name;
            if (payload.content !== undefined) {
                if (typeof payload.content !== 'string' || payload.content.length > 2000) throw reject('首楼正文最多 2000 字。');
                parameters.content = payload.content;
            }
            if (payload.applied_tags !== undefined) {
                if (!Array.isArray(payload.applied_tags) || payload.applied_tags.length > 5
                    || payload.applied_tags.some(tag => typeof tag !== 'string' || !idPattern.test(tag))) throw reject('论坛标签 ID 无效。');
                parameters.applied_tags = payload.applied_tags;
            }
        } else {
            if (typeof threadId !== 'string' || !idPattern.test(threadId)) throw reject('Discord 帖子编号无效。');
            endpoint += `&thread_id=${threadId}`;
        }
        if (!images.length && !parameters.content?.trim()) throw reject('请填写首楼正文或选择图片。');
        body = new FormData();
        body.set('payload_json', JSON.stringify(parameters));
        let bytes = 0;
        for (const [index, reference] of images.entries()) {
            if (typeof reference?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reference.sha256)) throw reject('图片校验信息无效。');
            let image;
            try {
                image = await prepareImage(request.user.directories.userImages, reference, reference.stripMetadata !== false);
            } catch (error) {
                if (error instanceof RequestError) throw reject(error.message, error.status);
                throw reject('VPS 无法读取选中的图库文件。', 500);
            }
            const checkedBytes = reference.stripMetadata === false ? image.rawBytes : image.cleanBytes;
            if (createHash('sha256').update(checkedBytes).digest('hex') !== reference.sha256) {
                throw reject('图库图片已更改，请刷新图库再上传。', 409);
            }
            bytes += image.bytes.length;
            if (bytes > maxBatchBytes) {
                if (!firstPost && images.length > 1) throw new RequestError(413, '附件太大，需要拆分发送。', 'relay-split');
                throw reject('附件总大小超过 Discord 限制。', 413);
            }
            body.set(`files[${index}]`, new Blob([image.bytes], { type: image.mime }), image.fileName);
        }
        timeout = 150_000;
    } else if (operation !== 'verify') {
        throw reject('VPS 转发操作无效。');
    }
    let response;
    const signal = AbortSignal.timeout(timeout);
    try {
        response = await fetchDiscord(endpoint, { method: body ? 'POST' : 'GET', body, redirect: 'error', signal });
    } catch (error) {
        const timedOut = signal.aborted || error?.name === 'TimeoutError';
        throw new RequestError(502, timedOut ? 'VPS 等待 Discord 响应超时。' : 'VPS 连不上 Discord，或上传连接中断。', 'relay-pending');
    }
    const result = await response.json().catch(() => null);
    const { id, channel_id, guild_id, type, name, code, retry_after } = result ?? {};
    return { status: response.status, body: { id, channel_id, guild_id, type, name, code, retry_after }, retryAfter: response.headers.get('retry-after') };
}

function failedImage(error) {
    return { error: error.message, code: error.code, httpStatus: error.status };
}

export async function init(router, {
    fetchDiscord = globalThis.fetch,
    storageDirectory = fileURLToPath(new URL('./data/', import.meta.url)),
} = {}) {

    const database = await openGalleryDatabase(storageDirectory);
    async function accountLedger(profile, lane, file, legacyState) {
        const original = async () => (legacyState ?? await loadState(file)).receipts;
        if (database) return database.ledger(profile, lane, original);
        return jsonReceipts(await original(), receipts => saveState(file, legacyState ?? { receipts }));
    }
    const receiptInventory = createReceiptInventory({
        database,
        isDirectoryName: name => safeName(name) && name !== previewFolder,
        isImageName: name => Object.hasOwn(imageTypes, extname(name).toLowerCase()),
        failure: (status, message, code) => new RequestError(status, message, code),
        async imageHashes(root, file, allowInvalid) {
            const { rawBytes, cleanBytes, invalid } = await prepareImage(root, file, false, { inventory: allowInvalid });
            const rawHash = createHash('sha256').update(rawBytes).digest('hex');
            const cleanHash = cleanBytes === rawBytes ? rawHash : createHash('sha256').update(cleanBytes).digest('hex');
            const values = rawHash === cleanHash ? [rawHash] : [rawHash, cleanHash];
            return { values, invalid };
        },
    });
    const galleryHashes = ({ request, automatic = false }) => receiptInventory.scan(request.user, {
        // Also count the exact raw bytes of readable, malformed images in
        // automatic cleanup, never drop unreadable files from the inventory.
        includeRaw: automatic || request.get?.('X-Bai-Auto-Cleanup') === '1',
    });
    const active = new Set();
    const relayKeys = nacl.box.keyPair.fromSecretKey(randomBytes(32));
    const relayPublicKey = Buffer.from(relayKeys.publicKey).toString('base64url');
    const bindingSecret = randomBytes(32);
    const usedEnvelopes = new Map();
    const envelopeLifetime = 120_000;
    const clientBinding = (request, expires) => createHmac('sha256', bindingSecret)
        .update(request.user.directories.root).update('\0').update(String(expires)).digest();

    function route(method, path, action, stateless = false, exclusive = true) {
        router[method](path, async (request, response) => {
            response.set('Cache-Control', 'no-store');
            const directories = request.user?.directories;
            if (!directories?.root || !directories?.userImages) return response.status(401).json({ error: '请先登录酒馆。' });
            const profile = createHash('sha256').update(directories.root).digest('hex');
            const file = join(storageDirectory, `${profile}.json`);
            const writes = exclusive && method !== 'get';
            if (writes && active.has(profile)) return response.status(409).json({ error: '酒馆正在处理另一项投递操作，请稍后重试。', code: stateless ? 'relay-not-sent' : undefined });
            if (writes) active.add(profile);
            try {
                const state = stateless ? null : await loadState(file);
                const result = await action({
                    request, state, save: () => saveState(file, state),
                    legacyLedger: () => accountLedger(profile, 0, file, state),
                });
                return response.json(result);
            } catch (error) {
                if (error instanceof RequestError) return response.status(error.status).json({ error: error.message, code: error.code });
                return response.status(500).json({ error: '酒馆服务端处理失败，请检查插件数据目录的读写权限后重试。' });
            } finally {
                if (writes) active.delete(profile);
            }
        });
    }


    registerSyncVault({ route, storageDirectory, failure: (status, message, code) => new RequestError(status, message, code) });

    async function setLibraryRuntime({ request }) {
        const body = request.body ?? {};
        if (!Array.isArray(body.targets) || body.targets.length > 50 || !body.webhooks || typeof body.webhooks !== 'object') {
            throw new RequestError(400, '发送设置无效。');
        }
        const targets = [];
        const webhooks = {};
        if (body.mode === 'vps') {
            for (const target of body.targets) {
                if (typeof target?.id !== 'string' || target.id.length > 128 || !idPattern.test(target.threadId) || !idPattern.test(target.guildId)) {
                    throw new RequestError(400, '存在无效的帖子配置，请核对后再保存。');
                }
                const hook = Object.hasOwn(body.webhooks, target.webhookId) ? body.webhooks[target.webhookId] : null;
                // A detached explicit role binding must still win over folder
                // and label fallback. Keep it as a non-deliverable placeholder.
                const bound = hook && hook.id === target.webhookId && idPattern.test(hook.id)
                    && typeof hook.token === 'string' && /^[\w-]{30,150}$/.test(hook.token);
                if (target.roleNames !== undefined && (!Array.isArray(target.roleNames) || target.roleNames.length > 5000
                    || target.roleNames.some(role => typeof role !== 'string' || role.length > 255))) {
                    throw new RequestError(400, '角色绑定无效或超过上限，未更新发送设置。');
                }
                targets.push({ id: target.id, guildId: target.guildId, threadId: target.threadId, webhookId: bound ? hook.id : '',
                    label: String(target.label || '').slice(0, 100), folder: String(target.folder || '').slice(0, 255),
                    roleNames: target.roleNames ?? [] });
                if (bound) webhooks[hook.id] = { id: hook.id, token: hook.token };
            }
        }

        if (body.mode === 'vps' && body.receipts) await mergePersonalReceipts({ request });
        return library.syncRuntime(request.user, { ...body, targets, webhooks });
    }

    // A large import is staged in conservative, idempotent pages before
    // activating the new sender. Never drop the oldest receipt to fit a page.
    async function mergePersonalReceipts({ request }) {
        const { receipts } = request.body ?? {};
        if (!receipts || typeof receipts !== 'object' || Array.isArray(receipts) || Object.keys(receipts).length > 2500) {
            throw new RequestError(400, '回执页无效或过大，未切换发送网络。');
        }
        const ledger = await personalContext(request);
        for (const [id, incoming] of Object.entries(receipts)) {
            if (!receiptIdPattern.test(id) || !incoming || typeof incoming !== 'object') continue;
            const current = ledger.receipts.get(id);
            if (current?.pending || isRecordedUpload(current)) continue;
            const messageId = typeof incoming.messageId === 'string' && idPattern.test(incoming.messageId) ? incoming.messageId : undefined;
            const pending = incoming.pending === true || undefined;
            const reviewed = incoming.reviewed === 'uploaded' ? 'uploaded' : undefined;
            if (messageId || pending || reviewed) ledger.receipts.set(id, { messageId, pending, reviewed });
        }
        await ledger.save();
        return { imported: Object.keys(receipts).length };
    }

    async function changeRoutes({ request }) {
        if (!request.body?.routeConsent) throw new RequestError(400, '请先确认目标帖。');
        return library.syncRuntime(request.user, { mode:request.body.mode, routeConsent:request.body.routeConsent,
            queueRevision:request.body.queueRevision });
    }

    async function personalContext(request) {
        const profile = createHash('sha256').update(request.user.directories.root).digest('hex');
        const configuration = await library.deliverySettings(request.user);
        const file = join(storageDirectory, 'personal-' + profile + '.json');
        const receipts = await accountLedger(profile, 1, file);
        return { request, state: configuration, receipts, save: receipts.save };
    }

    const library = createLibrary({
        active, storageDirectory, database,
        failure: (status, message, code) => new RequestError(status, message, code),
        validateFile: (root, reference) => readGalleryImage(root, reference.folder, reference.fileName),
        readOriginalHash: async (user, image) => (await receiptInventory.inspect(user, image)).values[0],
        async deliver(runtime) {
            const request = { user: runtime.user };
            const context = runtime.mode === 'managed' ? await managedContext(request) : await personalContext(request);
            return {
                targets: context.state.targets,
                async receipt(target, reference, fingerprints) {
                    let values;
                    try { ({ values } = await receiptInventory.inspect(request.user, reference, fingerprints)); }
                    catch (error) {
                        if (error instanceof RequestError || ['ENOENT','ENOTDIR','EACCES','ELOOP','EPERM','ESTALE'].includes(error.code)) return { unreadable: true };
                        throw error;
                    }
                    const ids = values.map(hash => target.threadId + ':' + hash);
                    const records = ids.map(id => context.receipts.get(id));
                    const blocked = priorReceiptBlocked(reference.archiveMark?.priorThreads, values, id => context.receipts.get(id));
                    const messageId = records.find(isRecordedUpload)?.messageId;
                    const confirmedKeys = ids.filter((_, index) => isRecordedUpload(records[index]) && records[index]?.messageId === messageId);
                    return { ids, confirmedKeys, rawHash: values[0], blocked, pending: records.some(item => item?.pending),
                        uploaded: records.some(isRecordedUpload), messageId };
                },
                async send(target, images) {
                    context.request.body = { targetId: target.id, threadId: target.threadId, stripMetadata: true, resendUploaded: false };
                    const dispatch = async batch => {
                        try { return await sendImages(context, batch); }
                        catch (error) {
                            if (error.code !== 'split-batch' || batch.length < 2) throw error;
                            const middle = Math.ceil(batch.length / 2);
                            const first = await dispatch(batch.slice(0, middle));
                            if (first.some(result => !result.status)) return [...first, ...batch.slice(middle).map(() => ({ error: '本批未完成。' }))];
                            return [...first, ...await dispatch(batch.slice(middle))];
                        }
                    };
                    return dispatch(images);
                },
                async prune(tickets) {
                    const inventory = new Set((await galleryHashes({ request, automatic: true })).hashes);
                    const stale = new Set();
                    for (const ticket of tickets) for (const id of ticket.ids) {
                        const receipt = context.receipts.get(id);
                        if (!id.startsWith(ticket.threadId + ':') || !ticket.id || ticket.id !== receipt?.messageId
                            || !isRecordedUpload(receipt) || receipt.pending || inventory.has(id.split(':')[1])) continue;
                        stale.add(id);
                    }
                    for (const id of stale) context.receipts.delete(id);
                    if (stale.size) await context.save();
                },
            };
        },
        onError: () => console.warn('[图库投递] 后台图库任务未能完整执行。'),
    });

    route('get', '/library', async ({ request }) => library.view(await library.load(request.user)), true);
    route('post', '/library/delete-guard', async ({ request }) => {
        const proofAccount=request.body?.proofAccount;
        if (typeof proofAccount!=='string' || !proofAccount || proofAccount!==request.user?.profile?.handle) {
            throw new RequestError(403,'酒馆账号已变化，其余原图已保留。','sync-forbidden');
        }
        const state=await library.load(request.user);
        return {proofAccount,mode:state.mode,protected:state.protected,revision:state.revision,queueRevision:state.queueRevision};
    }, true, false);
    route('post', '/library/refresh', ({ request }) => library.refresh(request.user), true);
    route('post', '/library/archive', ({ request }) => library.replaceArchive(request.user, request.body), true);
    route('post', '/library/remove-missing', ({ request }) => library.removeMissing(request.user, request.body?.paths), true);
    route('post', '/library/intake', ({ request }) => library.add(request.user, request.body), true);
    route('post', '/library/folder', ({ request }) => library.setFolder(request.user, request.body?.action, request.body?.folder), true);
    route('post', '/library/runtime', setLibraryRuntime, true);
    route('post', '/library/retarget', changeRoutes, true);
    route('post', '/library/receipts', mergePersonalReceipts, true);
    route('get', '/personal/receipts', async ({ request }) => Object.fromEntries((await personalContext(request)).receipts.entries()), true);
    route('post', '/personal/send', async ({ request }) => sendOne(await personalContext(request)), true);
    route('post', '/personal/send-batch', async ({ request }) => sendBatch(await personalContext(request)), true);
    router.get('/library/events', (request, response) => {
        if (!request.user?.directories?.root || !request.user?.directories?.userImages) return response.status(401).end();
        response.set('Content-Type', 'text/event-stream');
        response.set('Cache-Control', 'no-store');
        response.set('X-Accel-Buffering', 'no');
        response.flushHeaders?.();
        response.write('event: library\ndata: ready\n\n');
        const unsubscribe = library.subscribe(request.user, revision => response.write('event: library\ndata: ' + revision + '\n\n'));
        const heartbeat = setInterval(() => response.write(': alive\n\n'), 20_000);
        heartbeat.unref?.();
        response.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
    });

    route('get', '/relay/status', async () => {
        try {
            const status = await fetchDiscord('https://discord.com/api/v10/gateway', { redirect: 'error', signal: AbortSignal.timeout(5_000) });
            await status.body?.cancel().catch(() => {});
            return { version: 1, serviceVersion: info.version, connected: status.ok || status.status === 429 };
        } catch {
            return { version: 1, serviceVersion: info.version, connected: false };
        }
    }, true);
    route('post', '/relay', context => relayWebhook(context, fetchDiscord), true);
    route('post', '/relay/inspect', context => inspectRelayImages(context, receiptInventory), true, false);

    route('get', '/relay/gallery-hashes', galleryHashes, true);
    route('get', '/relay/gallery-inventory', ({ request }) => receiptInventory.status(request.user, true), true);
    route('post', '/relay/gallery-inventory', async ({ request }) => {
        const lane = request.body?.lane;
        if (!['browser', 'managed', 'personal'].includes(lane)) throw new RequestError(400, '发送网络无效。');
        let receipts;
        if (lane !== 'browser') {
            const context = lane === 'managed' ? await managedContext(request) : await personalContext(request);
            receipts = new Map(context.receipts.entries()
                .filter(([id, receipt]) => receiptIdPattern.test(id) && (isRecordedUpload(receipt) || (receipt?.reviewed === 'new' && !receipt.pending)))
                .map(([id, receipt]) => [id, JSON.stringify(receipt)]));
        }
        return receiptInventory.start(request.user, { lane, receipts });
    }, true, false);

    route('get', '/relay/key', ({ request }) => {
        const expires = Date.now() + envelopeLifetime;
        return { version: 1, serviceVersion: info.version, galleryInspect: true, starmap: true, starmapImport: true, starmapStorage: true, stealthPng: true, publicKey: relayPublicKey, expires,
            binding: clientBinding(request, expires).toString('base64url') };
    }, true);

    route('post', '/relay/sealed', ({ request }) => {
        const invalid = () => new RequestError(400, '加密转发请求无效，请刷新图库后重试。', 'relay-not-sent');
        const { receiver, sender, nonce, ciphertext } = request.body ?? {};
        if (receiver !== relayPublicKey) throw new RequestError(409, 'VPS 加密密钥已更新。', 'relay-key');
        const decode = (value, limit) => {
            if (typeof value !== 'string' || value.length > limit || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
            return Buffer.from(value, 'base64url');
        };
        const publicKey = decode(sender, 43);
        const nonceBytes = decode(nonce, 32);
        if (publicKey.length !== nacl.box.publicKeyLength || nonceBytes.length !== nacl.box.nonceLength) throw invalid();
        const opened = nacl.box.open(decode(ciphertext, 1_600_000), nonceBytes, publicKey, relayKeys.secretKey);
        if (!opened) throw invalid();
        let sealed;
        try {
            sealed = JSON.parse(Buffer.from(opened).toString('utf8'));
        } catch {
            throw invalid();
        }
        const { expires, binding, data } = sealed ?? {};
        const now = Date.now();
        if (!Number.isSafeInteger(expires) || expires > now + envelopeLifetime) throw invalid();
        if (expires <= now) throw new RequestError(409, 'VPS 加密凭证已过期。', 'relay-key');
        const proof = decode(binding, 43);
        if (proof.length !== 32 || !timingSafeEqual(proof, clientBinding(request, expires))) throw invalid();
        for (const [id, expiration] of usedEnvelopes) {
            if (expiration <= now) usedEnvelopes.delete(id);
        }
        const replayId = createHash('sha256').update(publicKey).update(nonceBytes).digest('hex');
        if (usedEnvelopes.has(replayId)) throw new RequestError(409, '这次发送已提交，先到 Discord 核对结果。', 'relay-pending');
        if (usedEnvelopes.size >= 8192) throw new RequestError(503, 'VPS 正忙，请稍后再发送。', 'relay-not-sent');
        usedEnvelopes.set(replayId, expires);
        const context = { request: { user: request.user, body: data } };
        if (data?.operation === 'library-runtime') return setLibraryRuntime(context);
        if (data?.operation === 'library-retarget') return changeRoutes(context);
        if (data?.operation === 'library-receipts') return mergePersonalReceipts(context);
        if (data?.operation === 'inspect') return inspectRelayImages(context);
        return relayWebhook(context, fetchDiscord);
    }, true);

    async function managedSettings(request) {
        const handle = request.user.profile?.handle;
        if (typeof handle !== 'string') throw new RequestError(401, '请先登录酒馆。');
        const source = await readFile(join(storageDirectory, 'managed-targets.json'), 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '[]';
            throw error;
        });
        const targets = new Map();
        const webhooks = {};
        try {
            const entries = JSON.parse(source);
            if (!Array.isArray(entries)) throw new TypeError();
            for (const entry of entries) {
                if (entry?.account !== handle) continue;
                const { target, webhook } = parseManagedTarget(entry);
                const id = `managed:${target.threadId}`;
                targets.set(id, { ...target, id, webhookId: id });
                webhooks[id] = webhook;
            }
        } catch {
            throw new RequestError(503, '管理员转发配置无法读取，请联系管理员。');
        }
        return { targets: [...targets.values()], webhooks };
    }

    async function managedContext(request) {
        const state = await managedSettings(request);
        const profile = createHash('sha256').update(request.user.directories.root).digest('hex');
        const file = join(storageDirectory, `managed-${profile}.json`);
        const receipts = await accountLedger(profile, 2, file);
        return { request, state, receipts, save: receipts.save };
    }

    route('get', '/managed/settings', async ({ request }) => {
        const { targets } = await managedSettings(request);
        return { version: 1, starmapStorage: true, stealthPng: true, targets: targets.map(({ webhookId, ...target }) => target), webhooks: [] };
    }, true);

    async function checkReceipts({ request, state, receipts }) {
        const { images, includeKeys, pendingOnly, verifyReadable } = request.body ?? {};
        if (!Array.isArray(images) || images.length > 40) throw new RequestError(400, '每次最多核对 40 张图片。');
        const threads = new Map(state.targets.map(target => [target.id, target.threadId]));
        const checkThread = pendingOnly ? receipts.hasPending : receipts.hasThread;
        const relevantThreads = new Set(images.map(reference=>threads.get(reference?.targetId)).filter(Boolean));
        const recorded = new Set([...relevantThreads].filter(checkThread));
        const fingerprints = new Map(), results = [], receiptKeys = [], inspected = [];
        async function check(reference) {
            const threadId = threads.get(reference?.targetId);
            let result = threadId ? 'new' : 'unavailable';
            let keys = [];
            const requiresProof = Boolean(threadId && (recorded.has(threadId) || verifyReadable === true || reference.expectedRawHash !== undefined));
            if (requiresProof) {
                try {
                    const { values } = await receiptInventory.inspect(request.user, reference, fingerprints);
                    const ids = [...new Set(values)].map(hash => threadId + ':' + hash);
                    if (reference.expectedRawHash !== undefined && values[0] !== reference.expectedRawHash) result = 'unreadable';
                    else if (priorReceiptBlocked(reference.priorThreads, values, id => receipts.get(id))) result = 'unavailable';
                    else if (ids.some(id => receipts.get(id)?.pending)) result = 'pending';
                    else if (!pendingOnly) {
                        keys = ids.filter(id => isRecordedUpload(receipts.get(id)));
                        if (keys.length) result = 'sent';
                    }
                } catch {
                    result = 'unreadable';
                }
            }
            return {result,keys,requiresProof};
        }
        // At most two files in memory concurrently. Only read-only proof
        // preparation overlaps; results retain input order and no send/delete
        // or receipt decision is shared between requests.
        for (let offset=0; offset<images.length; offset+=2) {
            for (const row of await Promise.all(images.slice(offset,offset+2).map(check))) {
                if (row.requiresProof) inspected.push(results.length);
                results.push(row.result);
                receiptKeys.push(row.keys);
            }
        }
        try { receiptInventory.persist(request.user, fingerprints); }
        catch {
            for (const index of inspected) {
                results[index] = 'unreadable';
                receiptKeys[index] = [];
            }
        }
        return { results, ...(includeKeys === true && { receiptKeys }) };
    }

    route('post', '/managed/check', async ({ request }) => checkReceipts(await managedContext(request)), true, false);
    route('post', '/personal/check', async ({ request }) => checkReceipts(await personalContext(request)), true, false);
    route('post', '/check', async context => checkReceipts({ ...context, receipts: await context.legacyLedger() }), false, false);

    route('post', '/managed/resolve-pending', async ({ request }) => {
        const { images, disposition } = request.body ?? {};
        if (!Array.isArray(images) || !images.length || images.length > 40 || !['uploaded', 'new'].includes(disposition)) {
            throw new RequestError(400, '请选择 1–40 张待核对的图片及核对结果。');
        }
        const { state, receipts, save } = await managedContext(request);
        const threads = new Map(state.targets.map(target => [target.id, target.threadId]));
        const updated = [];
        for (const [index, reference] of images.entries()) {
            const thread = threads.get(reference?.targetId);
            if (!thread || thread !== reference.threadId) continue;
            let image;
            try {
                image = await prepareImage(request.user.directories.userImages, reference, false);
            } catch (error) {
                if (error instanceof RequestError) continue;
                throw error;
            }
            const ids = imageReceiptIds(thread, image).filter(id => receipts.get(id));
            if (!ids.some(id => receipts.get(id)?.pending)) continue;
            for (const id of ids) {
                const { messageId } = receipts.get(id);
                receipts.set(id, { reviewed: disposition, ...(disposition === 'uploaded' && messageId && { messageId }) });
            }
            if (ids.length) updated.push(index);
        }
        if (updated.length) {
            await save();
            library.schedule(request.user);
        }
        return { updated };
    }, true);

    route('post', '/personal/resolve-pending', async ({ request }) => {
        const { images, disposition } = request.body ?? {};
        if (!Array.isArray(images) || !images.length || images.length > 40 || !['uploaded', 'new'].includes(disposition)) {
            throw new RequestError(400, '请选择 1–40 张待核对的图片及核对结果。');
        }
        const { state, receipts, save } = await personalContext(request);
        const threads = new Map(state.targets.map(target => [target.id, target.threadId]));
        const updated = [];
        for (const [index, reference] of images.entries()) {
            const thread = threads.get(reference?.targetId);
            if (!thread || thread !== reference.threadId) continue;
            let image;
            try {
                image = await prepareImage(request.user.directories.userImages, reference, false);
            } catch (error) {
                if (error instanceof RequestError) continue;
                throw error;
            }
            const ids = imageReceiptIds(thread, image).filter(id => receipts.get(id));
            if (!ids.some(id => receipts.get(id)?.pending)) continue;
            for (const id of ids) {
                const { messageId } = receipts.get(id);
                receipts.set(id, { reviewed: disposition, ...(disposition === 'uploaded' && messageId && { messageId }) });
            }
            if (ids.length) updated.push(index);
        }
        if (updated.length) {
            await save();
            library.schedule(request.user);
        }
        return { updated };
    }, true);

    route('get', '/settings', ({ state }) => publicSettings(state));

    route('post', '/targets', async ({ request, state, save }) => {
        const { id, label, link, folder, webhookId, webhookUrl } = request.body ?? {};
        if (typeof label !== 'string' || !label.trim() || label.trim().length > 60) throw new RequestError(400, '请给帖子填一个 1–60 字的名称。');
        if (folder && (!safeName(folder) || folder === previewFolder)) throw new RequestError(400, '选中的角色目录无效。');
        const destination = parseThread(link);
        const previous = state.targets.find(target => target.id === id);
        if (id && !previous) throw new RequestError(404, '这个帖子配置已被删除，请刷新后重试。');
        if (!previous && state.targets.length >= 50) throw new RequestError(400, '最多可保存 50 个帖子。');
        if (folder && state.targets.some(item => item.id !== id && item.folder === folder)) {
            throw new RequestError(409, '这个角色已绑定帖子。请编辑原有设置后再试。');
        }
        const webhook = webhookUrl ? await verifyWebhook(webhookUrl, fetchDiscord)
            : (idPattern.test(webhookId) && state.webhooks[webhookId]);
        if (!webhook) throw new RequestError(400, '请选择已保存的 Webhook，或添加一个新的。');
        if (webhook.guildId !== destination.guildId) throw new RequestError(400, 'Webhook 和帖子属于不同的 Discord 服务器。');
        if (webhook.channelId === destination.threadId) throw new RequestError(400, '你填的是论坛频道链接，请打开具体帖子，复制帖子的链接。');
        if (state.webhooks[webhook.id] && (state.webhooks[webhook.id].channelId !== webhook.channelId || state.webhooks[webhook.id].guildId !== webhook.guildId)) {
            throw new RequestError(400, '此 Webhook 已移动到其他频道，请先删除引用旧频道的帖子配置。');
        }
        const target = { id: previous?.id ?? randomUUID(), label: label.trim(), folder: folder || '', ...destination, webhookId: webhook.id };
        state.webhooks[webhook.id] = webhook;
        state.targets = previous ? state.targets.map(item => item.id === target.id ? target : item) : [...state.targets, target];
        for (const key of Object.keys(state.webhooks)) {
            if (!state.targets.some(item => item.webhookId === key)) delete state.webhooks[key];
        }
        await save();
        return { ...publicSettings(state), selectedId: target.id };
    });

    route('delete', '/targets/:id', async ({ request, state, save }) => {
        const previous = state.targets.find(target => target.id === request.params.id);
        if (!previous) throw new RequestError(404, '这个帖子配置已经删除。');
        state.targets = state.targets.filter(target => target.id !== previous.id);
        if (!state.targets.some(target => target.webhookId === previous.webhookId)) delete state.webhooks[previous.webhookId];
        await save();
        return publicSettings(state);
    });

    async function sendImages({ request, state, receipts, save }, references) {
        const { targetId, threadId, retryPending, stripMetadata, resendUploaded } = request.body ?? {};
        const target = state.targets.find(item => item.id === targetId && item.threadId === threadId);
        if (!target) throw new RequestError(409, '目标帖子配置已变更，请刷新后重新选择。');
        const webhook = state.webhooks[target.webhookId];
        if (!webhook) throw new RequestError(400, '请先为目标帖子配置 Webhook。');
        const messageLink = messageId => `https://discord.com/channels/${target.guildId}/${target.threadId}${messageId ? '/' + messageId : ''}`;
        const receiptKey = buffer => receiptId(target.threadId, buffer);
        // Older callers keyed their receipts by the specific attachment bytes.
        const useUploadScope = typeof resendUploaded === 'boolean';
        const results = [];
        const pending = new Map();
        const attachments = [];
        let bytes = 0;
        for (const [index, reference] of references.entries()) {
            let image;
            try {
                image = await prepareImage(request.user.directories.userImages, reference, stripMetadata !== false);
            } catch (error) {
                if ((reference?.archiveMark?.rawHash ?? reference?.expectedRawHash) !== undefined) {
                    throw new RequestError(409, '原图不可读，已保留待发标记。', 'archive-changed');
                }
                if (!(error instanceof RequestError)) throw error;
                results[index] = failedImage(error);
                continue;
            }
            // Compare the actual original used for this attachment, not a
            // previous stat/cache entry or its metadata-stripped derivative.
            const expected = reference.archiveMark?.rawHash ?? reference.expectedRawHash;
            if (expected !== undefined && createHash('sha256').update(image.rawBytes).digest('hex') !== expected) {
                throw new RequestError(409, '原图已变化，已保留待发标记。', 'archive-changed');
            }
            const prior = reference.archiveMark?.priorThreads ?? reference.priorThreads;
            if (prior && priorReceiptBlocked(prior, [image.rawBytes, image.cleanBytes].map(bytes =>
                createHash('sha256').update(bytes).digest('hex')), id => receipts.get(id))) {
                throw new RequestError(409, '原帖有已发送或待确认记录，已保留待发标记。', 'archive-changed');
            }
            const key = receiptKey(useUploadScope ? image.cleanBytes : image.bytes);
            const receipt = receipts.get(key);
            const rawKey = useUploadScope ? receiptKey(image.rawBytes) : key;
            const rawReceipt = receipts.get(rawKey);
            const previous = [receipt, rawReceipt].find(value => value?.messageId || value?.reviewed === 'uploaded');
            const hasPending = receipt?.pending || rawReceipt?.pending;
            const resend = resendUploaded === true && (retryPending !== true || hasPending);
            if (previous && !resend && !(hasPending && retryPending === true)) {
                results[index] = { status: 'duplicate', link: messageLink(previous.messageId) };
            } else if (hasPending && retryPending !== true) {
                results[index] = failedImage(pendingError());
            } else {
                if (!pending.has(key) || resendUploaded === true) {
                    bytes += image.bytes.length;
                    if (bytes > maxBatchBytes) throw splitBatchError();
                    attachments.push(image);
                }
                if (!pending.has(key)) pending.set(key, { receipt, previous, rawKeys: new Set(), indices: [] });
                const entry = pending.get(key);
                if (rawKey !== key && rawReceipt?.pending) entry.rawKeys.add(rawKey);
                entry.indices.push(index);
            }
        }
        if (!pending.size) return results;
        for (const [key, { previous }] of pending) receipts.set(key, { ...previous, pending: true });
        await save();
        let messageId;
        try {
            messageId = await postImages(target, webhook, attachments, fetchDiscord);
        } catch (error) {
            const rejected = error instanceof RequestError && ['rejected', 'split-batch'].includes(error.code);
            if (rejected) {
                for (const [key, { receipt }] of pending) {
                    if (receipt) receipts.set(key, receipt);
                    else receipts.delete(key);
                }
                await save();
                if (error.code === 'split-batch') throw error;
            }
            const failure = failedImage(rejected ? error : pendingError());
            for (const { indices } of pending.values()) {
                for (const index of indices) results[index] = failure;
            }
            return results;
        }
        for (const [key, { indices, rawKeys }] of pending) {
            receipts.set(key, { messageId });
            for (const rawKey of rawKeys) receipts.set(rawKey, { messageId });
            for (const [position, index] of indices.entries()) {
                results[index] = { status: position === 0 || resendUploaded === true ? 'sent' : 'duplicate', link: messageLink(messageId) };
            }
        }
        try { await save(); } catch { throw pendingError(); }
        return results;
    }

    async function sendOne(context) {
        const [result] = await sendImages(context, [context.request.body]);
        if (result.error) throw new RequestError(result.httpStatus, result.error, result.code);
        return result;
    }

    async function sendBatch(context) {
        const references = context.request.body?.images;
        if (!Array.isArray(references) || !references.length) throw new RequestError(400, '请选择要一起发送的图片。');
        if (references.length > maxAttachments) throw splitBatchError();
        return { results: await sendImages(context, references) };
    }

    async function legacySend(context, send) {
        const receipts = await context.legacyLedger();
        return send({ ...context, receipts, save: receipts.save });
    }
    route('post', '/send', context => legacySend(context, sendOne));
    route('post', '/send-batch', context => legacySend(context, sendBatch));
    route('post', '/managed/send', async ({ request }) => sendOne(await managedContext(request)), true);
    route('post', '/managed/send-batch', async ({ request }) => sendBatch(await managedContext(request)), true);
    async function pruneManagedReceipts(request, ids) {
        const { state, receipts, save } = await managedContext(request);
        const inventory = request.body?.inventoryId ? receiptInventory.completed(request.user, request.body.inventoryId, 'managed') : null;
        const { hashes } = inventory ?? await galleryHashes({ request });
        const present = new Set(hashes);
        let removed = 0;
        const allowed = new Set(state.targets.map(target => target.threadId));
        for (const id of new Set(ids ?? receipts.entries().map(([id]) => id))) {
            const receipt = receipts.get(id);
            if (inventory && inventory.receipts?.get(id) !== JSON.stringify(receipt)) continue;
            const [threadId, hash] = id.split(':');
            const eligible = isRecordedUpload(receipt) || (!ids && receipt?.reviewed === 'new' && !receipt.pending);
            if (receiptIdPattern.test(id) && (!ids || allowed.has(threadId)) && eligible && !present.has(hash)) {
                receipts.delete(id);
                removed++;
            }
        }
        if (removed) {
            await save();
            database?.reclaimDigests();
        }
        return { removed };
    }
    route('post', '/managed/prune-receipts', ({ request }) => pruneManagedReceipts(request), true);
    route('post', '/managed/prune-selected-receipts', ({ request }) => {
        const { ids } = request.body ?? {};
        if (!Array.isArray(ids) || !ids.length || ids.length > 5_000 || ids.some(id => typeof id !== 'string' || !receiptIdPattern.test(id))) {
            throw new RequestError(400, '上传记录范围无效。');
        }
        return pruneManagedReceipts(request, ids);
    }, true);

    async function prunePersonalReceipts(request, ids) {
        const { state, receipts, save } = await personalContext(request);
        const inventory = request.body?.inventoryId ? receiptInventory.completed(request.user, request.body.inventoryId, 'personal') : null;
        const { hashes } = inventory ?? await galleryHashes({ request });
        const present = new Set(hashes);
        let removed = 0;
        const allowed = new Set(state.targets.map(target => target.threadId));
        for (const id of new Set(ids ?? receipts.entries().map(([id]) => id))) {
            const receipt = receipts.get(id);
            if (inventory && inventory.receipts?.get(id) !== JSON.stringify(receipt)) continue;
            const [threadId, hash] = id.split(':');
            const eligible = isRecordedUpload(receipt) || (!ids && receipt?.reviewed === 'new' && !receipt.pending);
            if (receiptIdPattern.test(id) && (!ids || allowed.has(threadId)) && eligible && !present.has(hash)) {
                receipts.delete(id);
                removed++;
            }
        }
        if (removed) {
            await save();
            database?.reclaimDigests();
        }
        return { removed };
    }
    route('post', '/personal/prune-receipts', ({ request }) => prunePersonalReceipts(request), true);
    route('post', '/personal/prune-selected-receipts', ({ request }) => {
        const { ids } = request.body ?? {};
        if (!Array.isArray(ids) || !ids.length || ids.length > 5_000 || ids.some(id => typeof id !== 'string' || !receiptIdPattern.test(id))) {
            throw new RequestError(400, '上传记录范围无效。');
        }
        return prunePersonalReceipts(request, ids);
    }, true);
    await library.start();
    return { async close() { await library.close(); database?.close(); } };
}
