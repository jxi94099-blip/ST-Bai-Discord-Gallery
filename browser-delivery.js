import { imagePath as intakeImagePath } from './intake.js';
import { stripGenerationMetadata } from './image-metadata.js';
import { stripStealthPng } from './stealth-png.js';
import { qqShareKeyHash } from './qq-share-key.js';
import { createCloudConfiguration, linkMarkedTargets } from './cloud-configuration.js';
import { createSettingsBackup } from './settings-backup.js';
import { applyRouteConsent, priorReceiptBlocked } from './archive-marks.js';
import { gallerySource, isGeneratedStarmapImage, isImportedStarmapImage, previewFolder, roleName, missingRolePosts } from './role-routing.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const decoder = new TextDecoder('latin1');
const toHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const newId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));
const namespace = 'bai-discord/browser-v2/';
export const galleryThemeKey = 'bai-discord/gallery-theme';
const galleryThemes = new Set(['dark', 'light', 'white']);
const networkModes = new Set(['browser', 'vps', 'managed']);

const idPattern = /^\d{17,20}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
export const maxImageBytes = 20 * 1024 * 1024;
const maxAttachments = 10;
export const maxShareImages = 10;
const maxShareBytes = 64 * 1024 * 1024;
// Leave room for multipart headers below Discord's 25 MiB request limit.
const maxBatchBytes = 25 * 1024 * 1024 - 32 * 1024;
const discordHosts = new Set(['discord.com', 'www.discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);
const apiBase = 'https://discord.com/api/v10/webhooks';
export const unboundWebhook = '@unbound';
const relayApi = '/api/plugins/bai-discord/relay';
const managedApi = '/api/plugins/bai-discord/managed';

function requiresSealedRelay() {
    const site = globalThis.location;
    return site && site.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
}

function encodeBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeBase64Url(value) {
    return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0));
}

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
        // Let the caller explain which link is invalid.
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

function publicSettings({ targets, webhooks }) {
    return {
        targets,
        webhooks: Object.values(webhooks).map(({ id, name, alias, channelId, guildId }) => ({ id, name, alias, channelId, guildId })),
    };
}

function safeName(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 255
        && !/[\\/:\x00-\x1f]/.test(value) && value !== '.' && value !== '..' && !/[. ]$/.test(value);
}

export function signatureMatches(bytes, mime) {
    if (mime === 'image/png') return toHex(bytes.subarray(0, 8)) === '89504e470d0a1a0a';
    if (mime === 'image/jpeg') return toHex(bytes.subarray(0, 3)) === 'ffd8ff';
    const head = decoder.decode(bytes.subarray(0, 6));
    if (mime === 'image/gif') return /^(GIF87a|GIF89a)$/.test(head);
    return head.startsWith('RIFF') && decoder.decode(bytes.subarray(8, 12)) === 'WEBP';
}

export function galleryImagePath(folder, fileName, encode = true) {
    try { return intakeImagePath(folder, fileName, encode); }
    catch { throw new RequestError(400, '图片路径无效。'); }
}

export async function readImageBytes(response) {
    const tooLarge = () => new RequestError(413, '单张图片超过 20 MiB，请缩小后再上传。');
    if (Number(response.headers.get('content-length')) > maxImageBytes) {
        await response.body?.cancel().catch(() => {});
        throw tooLarge();
    }
    let blob;
    try {
        blob = await response.blob();
    } catch {
        throw new RequestError(502, '图库图片读取中断，请重试。');
    }
    if (blob.size > maxImageBytes) throw tooLarge();
    return new Uint8Array(await blob.arrayBuffer());
}

async function readGalleryImage(fetchGallery, folder, fileName, signal = AbortSignal.timeout(30_000)) {
    const imagePath = galleryImagePath(folder, fileName);
    const mime = imageTypes[fileName.slice(fileName.lastIndexOf('.')).toLowerCase()];
    let response;
    try {
        response = await fetchGallery(imagePath, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
    } catch {
        throw new RequestError(502, '浏览器没能读取这张图，请检查云酒馆的连接后重试。');
    }
    if (!response.ok) throw new RequestError(response.status, '无法读取图库图片，请刷新图库后重试。');
    const bytes = await readImageBytes(response);
    if (!signatureMatches(bytes, mime)) throw new RequestError(415, '文件内容与图片格式不符。');
    return { bytes, mime };
}

export async function imageHash(bytes) {
    if (globalThis.crypto?.subtle) return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const sha256 = globalThis.SillyTavern?.libs?.sha256;
    if (typeof sha256 === 'function') return sha256(bytes);
    throw new RequestError(400, '当前浏览器无法校验图片，请使用 HTTPS 打开酒馆后重试。');
}

function webhookEndpoint({ id, token }) {
    if (!idPattern.test(id) || typeof token !== 'string' || !/^[\w-]{30,150}$/.test(token)) {
        throw new RequestError(400, '请重新添加这个帖子的 Webhook。');
    }
    return `${apiBase}/${id}/${token}`;
}

async function verifyWebhook(input, fetchDiscord) {
    const webhook = parseWebhook(input);
    let response;
    try {
        response = await fetchDiscord(webhookEndpoint(webhook), { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(12_000) },
            { operation: 'verify', webhook });
    } catch (error) {
        if (typeof error.code === 'string' && error.code.startsWith('relay-')) throw error;
        throw new RequestError(502, '浏览器无法连接 Discord，请检查当前设备能否访问 Discord。');
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 429) throw new RequestError(429, 'Discord 限流，请稍后再保存。');
        if ([401, 403, 404].includes(response.status)) throw new RequestError(400, 'Discord 无法识别这个 Webhook，请检查是否已删除或重新生成。');
        throw new RequestError(502, `Discord 暂时无法验证 Webhook（HTTP ${response.status}）。`);
    }
    const result = await response.json().catch(() => null);
    if (result?.id !== webhook.id || result.type !== 1 || !idPattern.test(result.channel_id) || !idPattern.test(result.guild_id)) {
        throw new RequestError(400, '请使用帖子所在频道创建的传入 Webhook。');
    }
    return { ...webhook, name: result.name || 'Discord Webhook', channelId: result.channel_id, guildId: result.guild_id };
}

function sendError(status, discordCode, creating) {
    if (status === 429) return 'Discord 限流，请稍后再试。';
    if (status === 413 || [40005, 50045].includes(discordCode)) return '图片超过目标 Discord 频道允许的附件大小。';
    if ([401, 404].includes(status) && discordCode === 10015) return 'Webhook 已失效，请编辑帖子并更换 Webhook。';
    if (creating) {
        if (discordCode === 40067) return '这个频道建帖必须带标签。请填写有效的 Discord 标签 ID。';
        if (discordCode === 40066) return '这个频道没有可供 Webhook 使用的标签，请联系 Discord 频道管理员。';
        if ([400, 403, 404].includes(status)) return 'Discord 拒绝了建帖。请确认 Webhook 属于论坛频道，帖子内容及标签符合频道要求。';
    }
    if ([400, 403, 404].includes(status)) return 'Discord 拒绝发帖，请检查帖子是否存在、是否锁定，以及 Webhook 是否属于该帖子所在的频道。';
    return `Discord 拒绝了这次上传（HTTP ${status}）。`;
}

async function executeWebhook(webhook, { threadId, payload, images }, fetchDiscord) {
    const endpoint = `${webhookEndpoint(webhook)}?wait=true${threadId ? `&thread_id=${threadId}` : ''}`;
    const creating = !threadId;
    for (let attempt = 0; attempt < 2; attempt++) {
        let form;
        if (!images.length || images[0].bytes) {
            form = new FormData();
            form.set('payload_json', JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }));
            images.forEach(({ bytes, mime, fileName }, index) => {
                form.set(`files[${index}]`, new Blob([bytes], { type: mime }), fileName);
            });
        }
        const signal = AbortSignal.timeout(images.length ? 150_000 : 45_000);
        let response;
        try {
            response = await fetchDiscord(endpoint, { method: 'POST', body: form, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal },
                { operation: 'execute', webhook, threadId, payload, images: images.map(image => image.source) });
        } catch (error) {
            if (error.code === 'relay-split') throw splitBatchError();
            if (error.code === 'relay-not-sent') throw new RequestError(error.status, error.message, 'rejected');
            if (typeof error.code === 'string' && error.code.startsWith('relay-')) throw creating ? pendingPostError() : pendingError(error.message);
            if (creating) throw pendingPostError();
            const timedOut = signal.aborted || error?.name === 'TimeoutError';
            throw pendingError(timedOut
                ? '上传超时，平板未收到 Discord 的确认。'
                : '浏览器连不上 Discord，或上传连接中断。');
        }
        const result = await response.json().catch(() => null);
        const expectedChannel = creating
            ? idPattern.test(result?.channel_id) && result.channel_id !== webhook.channelId && (!result.guild_id || result.guild_id === webhook.guildId)
            : result?.channel_id === threadId;
        if (response.ok && expectedChannel && idPattern.test(result?.id)) return result;
        if (response.ok || response.status >= 500 || response.status === 408) {
            if (creating) throw pendingPostError();
            if (response.ok && idPattern.test(result?.id)) {
                const confirmed = await confirmWebhookReply(webhook, threadId, result.id, fetchDiscord);
                if (confirmed) return confirmed;
            }
            throw pendingError(response.ok
                ? `Discord 返回了无法核对的上传回执（HTTP ${response.status}）。`
                : `Discord 上传接口暂时异常（HTTP ${response.status}）。`);
        }
        const wait = Number(result?.retry_after ?? response.headers.get('retry-after'));
        if (response.status === 429 && attempt === 0 && wait > 0 && wait <= 5) {
            await delay(Math.ceil(wait * 1000));
            continue;
        }
        if (!creating && images.length > 1 && (response.status === 413 || [30015, 40005, 50045].includes(result?.code))) {
            throw splitBatchError();
        }
        const error = new RequestError(response.status === 429 ? 429 : 422, sendError(response.status, result?.code, creating), 'rejected');
        if (creating) error.discordCode = result?.code;
        throw error;
    }
}

async function confirmWebhookReply(webhook, threadId, messageId, fetchDiscord) {
    const endpoint = `${webhookEndpoint(webhook)}/messages/${messageId}?thread_id=${threadId}`;
    try {
        const response = await fetchDiscord(endpoint, {
            credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(10_000),
        }, { operation: 'receipt', webhook, messageId, threadId });
        const result = response.ok ? await response.json() : null;
        return result?.id === messageId && result.channel_id === threadId ? result : null;
    } catch {
        return null;
    }
}

function pendingError(reason = '上一次上传未收到 Discord 确认，本次没有重新发送。') {
    return new RequestError(409, `${reason} 如果帖子里没有这张图，请用「核对后重试」。`, 'pending');
}

function pendingPostError() {
    return new RequestError(409, 'Discord 建帖结果未确认。请打开频道核对，确认还没有同名帖子后再试。', 'post-pending');
}

function splitBatchError() {
    return new RequestError(413, '这条评论的附件超过 Discord 限制，需要拆成多条发送。', 'split-batch');
}

async function prepareGalleryAttachment(fetchGallery, { folder, fileName } = {}, stripMetadata) {
    const { bytes, mime } = await readGalleryImage(fetchGallery, folder, fileName);
    let clean = bytes;
    let attachment = bytes;
    try {
        clean = stripGenerationMetadata(bytes, mime);
        if (stripMetadata) attachment = await stripStealthPng(clean, mime);
    } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
        if (stripMetadata) {
            throw new RequestError(415, '这张图的文件结构无法无损清理参数，附件未发送。若确定可以发送原文件，请取消勾选后重试。');
        }
    }
    if (attachment.length > maxImageBytes) throw new RequestError(413, '清理参数后，单张图片仍超过 20 MiB。');
    return { raw: bytes, clean, attachment, mime };
}

async function prepareImage(fetchGallery, reference, stripMetadata, inspected) {
    const { folder, fileName } = reference ?? {};
    if (inspected) {
        if (inspected.error) throw new RequestError(inspected.httpStatus, inspected.error, inspected.code);
        const { hash, rawHash, size } = inspected;
        return { size, hash, rawHash, source: { folder, fileName, stripMetadata, sha256: stripMetadata ? hash : rawHash } };
    }
    const { raw, clean, attachment, mime } = await prepareGalleryAttachment(fetchGallery, { folder, fileName }, stripMetadata);
    const hash = await imageHash(clean);
    const rawHash = clean === raw ? hash : await imageHash(raw);
    const source = { folder, fileName, stripMetadata, sha256: stripMetadata ? hash : rawHash };
    if (stripMetadata && attachment !== clean) source.stealthPng = true;
    return { bytes: attachment, size: attachment.length, mime, fileName, hash, rawHash, source };
}

function failedImage(error) {
    return { error: error.message, code: error.code, httpStatus: error.status };
}

async function saveTarget({ state, save }, body, fetchDiscord) {
    const { id, label, link, folder, webhookId, webhookUrl, webhookAlias } = body;
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 100) throw new RequestError(400, '请给帖子填一个 1–100 字的名称。');
    if (folder && (!safeName(folder) || folder === previewFolder)) throw new RequestError(400, '选中的角色目录无效。');
    const destination = parseThread(link);
    const previous = state.targets.find(target => target.id === id);
    if (id && !previous) throw new RequestError(404, '这个帖子配置已被删除，请刷新后重试。');
    if (!previous && state.targets.length >= 50) throw new RequestError(400, '最多可保存 50 个帖子。');
    if (folder && state.targets.some(item => item.id !== id && item.folder === folder)) {
        throw new RequestError(409, '这个角色已绑定帖子。请编辑原有设置后再试。');
    }
    const detach = webhookId === unboundWebhook && previous && !webhookUrl;
    const webhook = webhookUrl ? await namedWebhook(state, { webhookUrl, alias: webhookAlias }, fetchDiscord)
        : state.webhooks[webhookId];
    if (!webhook && !detach) throw new RequestError(400, '请选择已保存的 Webhook，或添加一个新的。');
    if (webhook) {
        checkDestination(webhook, destination);
        state.webhooks[webhook.id] = webhook;
    }
    const target = { ...previous, id: previous?.id ?? newId(), label: label.trim(), folder: folder || '', ...destination, webhookId: webhook?.id ?? '' };
    state.targets = previous ? state.targets.map(item => item.id === target.id ? target : item) : [...state.targets, target];
    await save();
    return { ...publicSettings(state), selectedId: target.id };
}

function checkDestination(webhook, destination) {
    if (webhook.guildId !== destination.guildId) throw new RequestError(400, 'Webhook 和帖子属于不同的 Discord 服务器。');
    if (webhook.channelId === destination.threadId) throw new RequestError(400, '你填的是论坛频道链接，请打开具体帖子，复制帖子的链接。');
}

async function namedWebhook(state, { id, webhookUrl, alias }, fetchDiscord) {
    const provided = webhookUrl?.trim();
    const webhook = provided ? await verifyWebhook(provided, fetchDiscord) : state.webhooks[id];
    if (!webhook) throw new RequestError(400, '请填写 Webhook 地址。');
    const old = state.webhooks[webhook.id];
    if (id && id !== webhook.id) throw new RequestError(400, '这是一个不同的 Webhook，请选择「添加新的 Webhook」。');
    if (old && (old.channelId !== webhook.channelId || old.guildId !== webhook.guildId)
        && state.targets.some(target => target.webhookId === webhook.id)) {
        throw new RequestError(400, '此 Webhook 已移动到其他频道，请先删除引用旧频道的帖子配置。');
    }
    const customName = alias?.trim();
    if (customName?.length > 60) throw new RequestError(400, 'Webhook 名称最多 60 字。');
    return { ...webhook, alias: customName || (!id ? old?.alias : undefined) };
}

async function saveWebhook({ state, save }, body, fetchDiscord) {
    const webhook = await namedWebhook(state, body, fetchDiscord);
    state.webhooks[webhook.id] = webhook;
    await save();
    return { ...publicSettings(state), webhookId: webhook.id };
}

async function deleteWebhook({ state, save }, id) {
    if (state.targets.some(target => target.webhookId === id)) {
        throw new RequestError(409, '这个 Webhook 仍有帖子在使用。请先更换对应帖子的 Webhook。');
    }
    delete state.webhooks[id];
    await save();
    return publicSettings(state);
}

async function importTargets({ state, save }, { webhookId, entries }) {
    const webhook = state.webhooks[webhookId];
    if (!webhook) throw new RequestError(400, '请先选择已保存的 Webhook。');
    const targets = [];
    const errors = [];
    const existing = new Set(state.targets.map(target => target.threadId));
    let duplicates = 0;
    for (const { label, link, line } of entries) {
        try {
            const destination = parseThread(link);
            checkDestination(webhook, destination);
            if (existing.has(destination.threadId)) {
                duplicates++;
                continue;
            }
            if (state.targets.length + targets.length >= 50) throw new RequestError(400, '最多可保存 50 个帖子。');
            existing.add(destination.threadId);
            targets.push({ id: newId(), label: label?.trim().slice(0, 100) || `帖子 · …${destination.threadId.slice(-6)}`,
                folder: '', ...destination, webhookId });
        } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            errors.push({ line, message: error.message });
        }
    }
    if (targets.length) {
        state.targets.push(...targets);
        await save();
    }
    return { ...publicSettings(state), selectedId: targets[0]?.id, added: targets.length, duplicates, errors };
}

async function createPost({ state, save }, body, fetchGallery, fetchDiscord, inspectImages, { beforePublish, verifyRoute } = {}) {
    const { webhookId, stripMetadata, retryPending, role, title: postTitle = '', content: postContent = '', tags: tagIds = '', images: references = [] } = body;
    const webhook = idPattern.test(webhookId) && state.webhooks[webhookId];
    if (!webhook) throw new RequestError(400, '请先保存帖子所在频道的 Webhook。');
    if (state.targets.length >= 50) throw new RequestError(400, '目标列表最多可保存 50 个帖子。请先移除一个目标。');
    const title = postTitle.trim();
    const content = postContent.trim();
    const tags = [...new Set(tagIds.split(/[\s,，]+/).filter(Boolean))];
    if (!title || title.length > 100) throw new RequestError(400, '请填写 1–100 字的帖子标题。');
    if (content.length > 2000) throw new RequestError(400, '首楼正文最多 2000 字。');
    if (tags.length > 5 || tags.some(tag => !idPattern.test(tag))) throw new RequestError(400, '请填写有效的标签 ID，每个帖子最多 5 个标签。');
    if (!content && !references.length) throw new RequestError(400, '请填写首楼正文，或添加至少一张图片。');
    if (references.length > maxAttachments) throw new RequestError(400, '首楼最多可附 10 张图片。');

    if (role !== undefined) {
        const cover = references.map(reference => {
            const source = gallerySource(reference?.folder, reference?.fileName);
            return {...reference, source, role:source ? roleName(reference.folder, source) : ''};
        });
        if (typeof role !== 'string' || !role.trim() || role.length > 100 || role === '未命名角色'
            || cover.length !== 1 || cover[0].role !== role
            || state.targets.some(target => !target.folder && target.label?.normalize('NFKC').trim().toLowerCase() === title.normalize('NFKC').trim().toLowerCase())
            || !missingRolePosts(state.targets, cover).missing.some(group => group.role === role)) {
            throw new RequestError(409, '角色或首楼图片与未绑定角色不符，或对应帖子已存在，请刷新图库核对。');
        }
    }
    const pending = state.pendingPosts ??= {};
    const key = JSON.stringify([webhookId, title]);
    const roleKey = role === undefined ? null : JSON.stringify(['role-post', role]);
    if (roleKey && pending[roleKey] && !pending[key]) {
        throw new RequestError(409, '这个角色上一次建帖结果未确认。请核对原频道和原标题，不要另建同角色帖子。', 'post-role-pending');
    }
    const previouslyPending = pending[key];
    if (previouslyPending && !retryPending) throw pendingPostError();

    const images = [];
    let bytes = 0;
    const rawHashes = [];
    const inspected = await inspectImages(references, stripMetadata !== false);
    for (const [index, reference] of references.entries()) {
        const image = await prepareImage(fetchGallery, reference, stripMetadata !== false, inspected?.[index]);
        bytes += image.size;
        if (bytes > maxBatchBytes) throw new RequestError(413, '首楼附件总大小超过限制。请减少首楼图片数量，其余图片可在建帖后回复。');
        images.push(image);
    }
    const id = newId();
    const payload = { thread_name: title };
    if (content) payload.content = content;
    if (tags.length) payload.applied_tags = tags;
    if (verifyRoute) await verifyRoute();
    pending[key] = true;
    if (roleKey) pending[roleKey] = true;
    await save();

    let message;
    try {
        message = await executeWebhook(webhook, { payload, images }, fetchDiscord);
    } catch (error) {
        if (error.code !== 'rejected') throw pendingPostError();
        if (!previouslyPending) {
            delete pending[key];
            if (roleKey) delete pending[roleKey];
        }
        await save();
        throw error;
    }
    const target = { id, label: title, folder: '', guildId: webhook.guildId, threadId: message.channel_id, webhookId };
    const link = `https://discord.com/channels/${target.guildId}/${target.threadId}`;
    if (role !== undefined) target.roleNames = [role];
    const newReceipts = Object.fromEntries(images.flatMap(image => (role === undefined ? [`${target.threadId}:${image.hash}`] : imageReceiptIds(target.threadId, image))
        .map(id => [id, {messageId:message.id}])));
    try {
        // The backend must know the confirmed cover before it sees the new
        // role binding. Otherwise an enabled VPS queue could resend the cover.
        if (beforePublish) await beforePublish(newReceipts);
        delete pending[key];
        if (roleKey) delete pending[roleKey];
        state.targets.push(target);
        Object.assign(state.receipts, newReceipts);
        await save();
    } catch {
        throw Object.assign(new RequestError(500, 'Discord 帖子已创建，本浏览器保存失败。打开新帖后可复制链接，再用「添加帖子」保存。', 'post-not-saved'), { link, createdConfirmed: true });
    }
    return { ...publicSettings(state), selectedId: id, link };
}

async function deleteTarget({ state, save }, id) {
    const previous = state.targets.find(target => target.id === id);
    if (!previous) throw new RequestError(404, '这个帖子配置已经删除。');
    state.targets = state.targets.filter(target => target.id !== previous.id);
    await save();
    return publicSettings(state);
}

// Decode at most two originals at once on a phone. Keep attachment order,
// size checks and receipt processing serial; never issue parallel Discord sends.
async function* prepareBatch(references, strip, inspected, fetchGallery) {
    for (let i = 0; i < references.length; i += 2) {
        const group = references.slice(i, i + 2);
        const results = await Promise.allSettled(group.map((ref, j) => prepareImage(fetchGallery, ref, strip, inspected?.[i + j])));
        for (const [j, result] of results.entries()) yield [i + j, group[j], result];
    }
}

async function sendImages({ state, save }, body, references, fetchGallery, fetchDiscord, inspectImages) {
    const { targetId, threadId, retryPending, stripMetadata, resendUploaded } = body;
    const target = state.targets.find(item => item.id === targetId && item.threadId === threadId);
    if (!target) throw new RequestError(409, '目标帖子配置已变更，请刷新后重新选择。');
    const webhook = state.webhooks[target.webhookId];
    if (!webhook) throw new RequestError(400, '请先为目标帖子配置 Webhook。');
    const messageLink = messageId => `https://discord.com/channels/${target.guildId}/${target.threadId}${messageId ? '/' + messageId : ''}`;
    const results = [];
    const pending = new Map();
    const attachments = [];
    let bytes = 0;
    const rawHashes = [];
    const inspected = await inspectImages(references, stripMetadata !== false);
    for await (const [index, reference, prepared] of prepareBatch(references, stripMetadata !== false, inspected, fetchGallery)) {
        const image = prepared.value;
        if (prepared.status === 'rejected') {
            const error = prepared.reason;
            if (reference?.expectedRawHash !== undefined) {
                throw new RequestError(409, '星绘原图不可读，已保留待发标记。', 'archive-changed');
            }
            if (!(error instanceof RequestError)) throw error;
            results[index] = failedImage(error);
            continue;
        }
        rawHashes[index] = image.rawHash;
        if (reference.expectedRawHash !== undefined && image.rawHash !== reference.expectedRawHash) {
            throw new RequestError(409, '星绘原图已变化，已保留待发标记。', 'archive-changed');
        }
        if (priorReceiptBlocked(reference.priorThreads, [image.hash, image.rawHash], id => state.receipts[id])) {
            throw new RequestError(409, '原帖有已发送或待确认记录，已保留待发标记。', 'archive-changed');
        }
        const key = `${target.threadId}:${image.hash}`;
        const receipt = state.receipts[key];
        const rawKey = `${target.threadId}:${image.rawHash}`;
        const rawReceipt = state.receipts[rawKey];
        const previous = [receipt, rawReceipt].find(value => value?.messageId || value?.reviewed === 'uploaded');
        const reviewToken = receipt?.reviewToken ?? rawReceipt?.reviewToken;
        const hasPending = receipt?.pending || rawReceipt?.pending;
        const resend = resendUploaded === true && (retryPending !== true || hasPending);
        if (previous && !resend && !(hasPending && retryPending === true)) {
            results[index] = { status: 'duplicate', link: messageLink(previous.messageId) };
        } else if (hasPending && retryPending !== true) {
            results[index] = failedImage(new RequestError(409, '上次发送未确认，本次已跳过。', 'pending-existing'));
        } else {
            if (!pending.has(key) || resendUploaded === true) {
                bytes += image.size;
                if (bytes > maxBatchBytes) throw splitBatchError();
                attachments.push(image);
            }
            if (!pending.has(key)) pending.set(key, { receipt, previous, reviewToken, rawKeys: new Set(), indices: [] });
            const entry = pending.get(key);
            if (rawKey !== key && rawReceipt?.pending) entry.rawKeys.add(rawKey);
            entry.indices.push(index);
        }
    }
    if (!pending.size) return results;
    const assertCurrent = () => {
        if (body.archiveCurrent && !body.archiveCurrent()) {
            throw new RequestError(409, '星绘存档已变化，已保留待发标记。', 'archive-changed');
        }
    };
    assertCurrent();
    for (const [key, { previous, reviewToken }] of pending) state.receipts[key] = { ...previous, reviewToken, pending: true };
    await save();
    let messageId;
    try {
        assertCurrent();
        ({ id: messageId } = await executeWebhook(webhook, { threadId: target.threadId, images: attachments }, fetchDiscord));
    } catch (error) {
        const rejected = error instanceof RequestError && ['rejected', 'split-batch', 'archive-changed'].includes(error.code);
        if (rejected) {
            for (const [key, { receipt }] of pending) {
                if (receipt) state.receipts[key] = receipt;
                else delete state.receipts[key];
            }
            await save();
            if (error.code === 'split-batch' || error.code === 'archive-changed') throw error;
        }
        const failure = failedImage(rejected || error.code === 'pending' ? error : pendingError('本次上传未收到 Discord 确认。'));
        for (const { indices } of pending.values()) {
            for (const index of indices) results[index] = failure;
        }
        return results;
    }
    for (const [key, { indices, reviewToken, rawKeys }] of pending) {
        state.receipts[key] = { messageId, reviewToken };
        for (const rawKey of rawKeys) state.receipts[rawKey] = { messageId, reviewToken: state.receipts[rawKey]?.reviewToken };
        for (const [position, index] of indices.entries()) {
            results[index] = { status: position === 0 || resendUploaded === true ? 'sent' : 'duplicate', link: messageLink(messageId),
                ...(body.scheduled && {confirmedHash:rawHashes[index]}) };
        }
    }
    try {
        const syncDeferred = await save({ confirmed: [...pending.keys()] });
        if (syncDeferred) return results.map(result => result.status === 'sent' ? { ...result, syncDeferred: true } : result);
    } catch {
        return results.map(result => result.status === 'sent' ? { ...result, receiptWarning: true } : result);
    }
    return results;
}

const receiptIdPattern = /^\d{17,20}:[a-f0-9]{64}$/;
const isRecordedUpload = receipt => Boolean(receipt && !receipt.pending && (receipt.messageId || receipt.reviewed === 'uploaded'));
const imageReceiptIds = (threadId, { hash, rawHash }) => [...new Set([hash, rawHash].filter(value => typeof value === 'string').map(value => `${threadId}:${value}`))];

export function createBrowserDelivery({ account, legacyAccount, profileProof = false, storage = globalThis.localStorage, fetchGallery = globalThis.fetch, fetchDiscord = globalThis.fetch, locks = globalThis.navigator?.locks, syncRequest, syncFetch, relayRequest, checkAccount = async () => {} }) {
    const key = namespace + String(account);
    const receiptKey = `${key}/unsynced-receipts`;
    const routeKey = `${key}/network`;
    const markedKey = `${key}/marked-queues`;
    const deviceKey = `${key}/queue-device`;
    const qqShareKey = `${key}/qq-share`;
    // Preserve the existing QQ grant, including its storage key and encrypted
    // preference. It unlocks the UI; it is NOT a password or server authority.
    function isFeatureUnlocked() {
        try { return Boolean(qqShareKeyHash && storage.getItem(qqShareKey) === qqShareKeyHash); }
        catch { return false; }
    }
    function requireFeatures() {
        if (!isFeatureUnlocked()) throw new RequestError(403, '请先在「功能解锁」输入 QQ 分享和跨设备同步共用的功能密钥。', 'feature-locked');
    }
    async function setFeatureGrant(value) {
        try {
            await setPreference('qqShare', value);
        } catch (error) {
            // An unavailable private vault must not disable local QQ sharing.
            // No writes to the old cloud path or to a different account.
            if (!['sync-unavailable', 'sync-offline'].includes(error.code)) throw error;
            await checkAccount();
            applyPreferences({ qqShare: value });
            return { localOnly: true };
        }
        if (isFeatureUnlocked() !== Boolean(value)) throw new RequestError(500, '浏览器未能保存功能解锁状态。');
        return { localOnly: false };
    }
    async function unlockFeatures(value) {
        const input = typeof value === 'string' ? value.trim() : '';
        if (!qqShareKeyHash || !input || input.length > 128 || await imageHash(new TextEncoder().encode(input)) !== qqShareKeyHash) {
            throw new RequestError(403, '功能密钥不正确。');
        }
        return setFeatureGrant(qqShareKeyHash);
    }
    const lockFeatures = () => setFeatureGrant(null);
    function readMarkedState(raw = storage.getItem(markedKey)) {
        const saved = raw ? JSON.parse(raw) : [];
        if (Array.isArray(saved)) return { queues: saved, excluded: new Set(), protectedPaths: new Set() };
        if (!Array.isArray(saved?.queues) || !Array.isArray(saved?.excluded) || (saved.protected !== undefined && !Array.isArray(saved.protected))) {
            throw new RequestError(500, '无法读取本设备的待发队列。');
        }
        return { queues: saved.queues, excluded: new Set(saved.excluded), protectedPaths: new Set(saved.protected) };
    }
    const initialMode = storage.getItem(routeKey);
    let mode = networkModes.has(initialMode) ? initialMode : 'browser';
    let sealKey;
    let sealFetchedAt;
    let relayInspection;
    let browserInspection;
    let compactGuard;
    let lastGuardRevision;
    let libraryRuntime;
    let checkedRuntime = false;
    const savedNetwork = () => {
        const value = storage.getItem(routeKey);
        return networkModes.has(value) ? value : undefined;
    };
    const staleSender = () => new RequestError(409, '发送网络已变更，已停止旧队列。请重新打开图库，在「发送网络」核对当前模式。', 'sync-queue-conflict');
    const noQueueService = () => new RequestError(503, '未找到 VPS 后台队列接口（/library）。自动标记和发送已停止。请安装配套服务端 2.12.10，重启酒馆，再到「发送网络」核对并保存模式。', 'sync-queue-unavailable');
    let runtimeWarning = '';
    function guardNetwork(expected = mode) {
        if (mode !== expected || (savedNetwork() ?? mode) !== mode) throw staleSender();
    }
    function readNetwork() {
        const saved = savedNetwork();
        if (!saved || saved === mode) return;
        mode = saved;
        libraryRuntime = undefined;
        checkedRuntime = false;
    }
    const serverRunsMarked = () => mode !== 'browser' && (savedNetwork() ?? mode) === mode && libraryRuntime?.mode === mode;
    const personalLedger = () => mode === 'vps' && serverRunsMarked();
    const probeRelay = (path, timeout = 8000) => relayRequest?.(`${relayApi}/${path}`, {
        redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    function probeFailure(error) {
        const status = error.status;
        let message = '未能连接酒馆的 VPS 转发接口，请检查当前酒馆连接后重试。';
        if ([401, 403].includes(status)) message = `酒馆拒绝访问 VPS 转发接口（HTTP ${status}）。请重新登录当前酒馆后重试。`;
        else if ([404, 405].includes(status)) message = `当前酒馆找不到 VPS 转发接口（HTTP ${status}）。请查看服务端插件是否已加载。`;
        else if (status >= 500) message = `VPS 转发接口暂时不可用（HTTP ${status}）。请查看酒馆启动日志。`;
        else if (status === 200) message = '转发接口返回了网页。请检查酒馆登录状态或反向代理转发规则。';
        else if (error.name === 'TimeoutError') message = '请求 VPS 转发接口超时。请检查浏览器到酒馆的连接。';
        return new RequestError(status ?? 502, message, 'relay-not-sent');
    }
    async function getSealKey({ timeout = 8000, diagnose = true, capability } = {}) {
        if (sealKey && (!capability || sealKey[capability] === true) && Date.now() - sealFetchedAt < 90_000) return sealKey;
        let keyInfo;
        try {
            keyInfo = await probeRelay('key', timeout);
        } catch (error) {
            if (diagnose && [404, 405].includes(error.status)) {
                const older = await probeRelay('status', 6000)?.catch(() => null);
                if (older?.version === 1) {
                    throw new RequestError(503, 'VPS 转发已加载，但缺少 HTTP 加密接口。请更新图库投递的服务端插件并重启酒馆。', 'relay-not-sent');
                }
            }
            throw probeFailure(error);
        }
        if (keyInfo?.version !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(keyInfo.publicKey)
            || !/^[A-Za-z0-9_-]{43}$/.test(keyInfo.binding) || !Number.isSafeInteger(keyInfo.expires)) {
            throw new RequestError(503, 'VPS 转发接口返回了不兼容的加密配置。请确认加载的是最新版图库投递服务端。', 'relay-not-sent');
        }
        sealKey = keyInfo;
        sealFetchedAt = Date.now();
        return sealKey;
    }
    async function sealedRequest(data, timeout, signal) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const { publicKey, expires, binding } = await getSealKey();
            const { default: nacl } = await import('./tweetnacl.js');
            const random = length => crypto.getRandomValues(new Uint8Array(length));
            const sender = nacl.box.keyPair.fromSecretKey(random(nacl.box.secretKeyLength));
            const nonce = random(nacl.box.nonceLength);
            const plaintext = new TextEncoder().encode(JSON.stringify({ expires, binding, data }));
            const ciphertext = nacl.box(plaintext, nonce, decodeBase64Url(publicKey), sender.secretKey);
            if (signal?.aborted) throw signal.reason;
            try {
                return await relayRequest(`${relayApi}/sealed`, {
                    method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(timeout),
                    data: { receiver: publicKey, sender: encodeBase64Url(sender.publicKey),
                        nonce: encodeBase64Url(nonce), ciphertext: encodeBase64Url(ciphertext) },
                });
            } catch (error) {
                if (error.code !== 'relay-key') throw error;
                sealKey = undefined;
                if (attempt) throw new RequestError(409, 'VPS 加密密钥正在更新，请稍后重试。', 'relay-not-sent');
            }
        }
    }
    async function inspectImages(references, stripMetadata, signal) {
        if (!['vps', 'managed'].includes(mode) || !references.length) return null;
        const sealed = requiresSealedRelay();
        const images = references.map(reference => ({ folder: reference?.folder, fileName: reference?.fileName }));
        let result;
        try {
            if (sealed ? (await getSealKey()).galleryInspect !== true : relayInspection === false) return null;
            result = sealed ? await sealedRequest({ operation: 'inspect', images, stripMetadata }, 45_000, signal)
                : await relayRequest(`${relayApi}/inspect`, { method: 'POST', data: { images, stripMetadata }, redirect: 'error', signal: signal ?? AbortSignal.timeout(45_000) });
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (!sealed && error.status === 404 && !relayInspection) {
                relayInspection = false;
                return null;
            }
            if (error.code === 'relay-not-sent' || [401, 403, 404].includes(error.status)) {
                throw new RequestError(error.status, error.code === 'relay-not-sent' ? error.message : probeFailure(error).message, 'relay-inspection-failed');
            }
            throw new RequestError(502, error.name === 'TimeoutError' ? 'VPS 读图检查超时，本批图片尚未发送。'
                : '无法连接 VPS 读图接口，本批图片尚未发送。', 'relay-inspection-failed');
        }
        if (!Array.isArray(result?.results) || result.results.length !== images.length || !result.results.every(item =>
            (typeof item?.error === 'string' && Number.isInteger(item.httpStatus))
            || (hashPattern.test(item?.hash) && hashPattern.test(item?.rawHash) && Number.isInteger(item?.size) && item.size > 0 && item.size <= maxImageBytes))) {
            throw new RequestError(502, 'VPS 返回的读图结果不完整，本批图片尚未发送。', 'relay-inspection-failed');
        }
        relayInspection = true;
        return result.results;
    }
    async function browserHashes(group, signal) {
        if (!profileProof || !relayRequest || browserInspection === false) return null;
        let response;
        try {
            response = await relayRequest(relayApi + '/inspect', {
                method:'POST', data:{images:group, stripMetadata:false, proofAccount:account}, redirect:'error', signal,
            });
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            if ([401,403].includes(error.status)) throw error;
            if ([404,405,501].includes(error.status)) browserInspection = false;
            return null;
        }
        // Old servers omit the proofAccount echo. Do not rely on their
        // hashes for browser-only receipt/deletion decisions.
        if (response?.proofAccount === undefined) {
            browserInspection = false;
            return null;
        }
        if (response.proofAccount !== account) throw new RequestError(403,'酒馆账号已变化，请重新打开图库。','sync-forbidden');
        if (!Array.isArray(response.results) || response.results.length !== group.length || !response.results.every(row=>
            (typeof row?.error === 'string' && Number.isInteger(row.httpStatus))
            || (hashPattern.test(row?.hash) && hashPattern.test(row?.rawHash) && Number.isInteger(row.size) && row.size>0 && row.size<=maxImageBytes))) return null;
        browserInspection = true;
        return response.results;
    }
    async function* scanGalleryHashes(references, signal) {
        const encoder = new TextEncoder();
        const expected = mode;
        let accountChecked=false;
        async function local(image) {
            let rawHash;
            try {
                const { bytes, mime } = await readGalleryImage(fetchGallery, image.folder, image.fileName, signal);
                rawHash = await imageHash(bytes);
                const cleaned = stripGenerationMetadata(bytes, mime);
                return { rawHash, hash: cleaned === bytes ? rawHash : await imageHash(cleaned) };
            } catch { return { rawHash, error: '无法核对图库图片。' }; }
        }
        for (let offset = 0; offset < references.length;) {
            if (signal.aborted) throw signal.reason;
            const useRelay = ['vps','managed'].includes(mode) && relayInspection !== false;
            const useBrowserProof = mode === 'browser' && profileProof && relayRequest && browserInspection !== false;
            if (useBrowserProof) {
                guardNetwork(expected);
                if (!accountChecked) { await checkAccount(); accountChecked=true; }
            }
            const group = [];
            let size = 0;
            for (const { folder, fileName } of references.slice(offset, offset + (useRelay || useBrowserProof ? 30 : 4))) {
                const reference = { folder, fileName };
                if (useRelay || useBrowserProof) {
                    size += encoder.encode(JSON.stringify(reference)).length + 1;
                    if (size > 32_000 && group.length) break;
                }
                group.push(reference);
            }
            const inspected = useRelay ? await inspectImages(group, false, signal)
                : useBrowserProof ? await browserHashes(group, signal) : null;
            if (useBrowserProof) guardNetwork(expected);
            if (inspected) {
                if (useBrowserProof) {
                    // A metadata/format error can still have a readable raw
                    // file in browser mode; retain the former local fallback.
                    for (let i=0;i<group.length;i+=4) {
                        yield await Promise.all(group.slice(i,i+4).map((image,j)=>{
                            const row=inspected[i+j];return row.error ? local(image) : row;
                        }));
                    }
                } else yield inspected;
                offset += group.length;
                continue;
            }
            const batch = group.slice(0, 4);
            yield await Promise.all(batch.map(local));
            offset += batch.length;
        }
        if (accountChecked) { await checkAccount(); guardNetwork(expected); }
        if (signal.aborted) throw signal.reason;
    }
    const managedRequest = (path, data, signal) => relayRequest((personalLedger() ? managedApi.replace(/managed$/, 'personal') : managedApi) + path, {
        method: data === undefined ? 'GET' : 'POST', data, redirect: 'error',
        signal: signal ?? AbortSignal.timeout(path.startsWith('/send') ? 170_000 : path.includes('prune') ? 45_000 : path === '/resolve-pending' ? 30_000 : 8_000),
    });
    async function managedSettings({ requireTargets = true } = {}) {
        const settings = await relayRequest(managedApi + '/settings', {
            method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8_000),
        }).catch(error => {
            if ([401, 403, 503].includes(error.status)) throw error;
            return null;
        });
        if (settings?.version !== 1 || !Array.isArray(settings.targets)) {
            throw new RequestError(503, '当前酒馆未启用管理员转发，请联系管理员。');
        }
        if (requireTargets && !settings.targets.length) throw new RequestError(403, '管理员还没有为这个酒馆账号开放目标帖子。');
        return settings;
    }
    async function checkManagedImageSupport(images, stripMetadata) {
        const moved = images.some(({ folder }) => folder === '' || folder?.includes('/'));
        const png = stripMetadata !== false && images.some(({ fileName }) => /\.png$/i.test(fileName));
        if (!moved && !png) return;
        const settings = await managedSettings({ requireTargets: false });
        if ((moved && settings.starmapStorage !== true) || (png && settings.stealthPng !== true)) {
            throw new RequestError(503, '请安装与扩展配套的图库投递服务端，再重启酒馆。');
        }
    }
    const direct = fetchDiscord;
    fetchDiscord = async (url, options, data) => {
        if (mode === 'browser') return direct(url, options);
        if (mode === 'managed') throw new RequestError(400, '管理员转发只支持向已开放的帖子上传。', 'relay-not-sent');
        let response;
        try {
            const { id, token } = data.webhook;
            const preparedOnVps = data.operation === 'execute' && !options.body;
            const required = [];
            if (!preparedOnVps && data.images?.some(({ folder }) => folder === '' || folder.includes('/'))) required.push('starmapStorage');
            if (!preparedOnVps && data.images?.some(image => image.stealthPng)) required.push('stealthPng');
            if (required.length) {
                const capability = required.find(field => sealKey?.[field] !== true) ?? required[0];
                const key = await getSealKey({ capability });
                if (required.some(field => key[field] !== true)) {
                    throw new RequestError(503, '请安装与扩展配套的图库投递服务端，再重启酒馆。', 'relay-not-sent');
                }
            }
            if (!preparedOnVps && data.images?.some(({ folder, fileName }) => gallerySource(folder, fileName) === 'starmap')) {
                const usesImportedImages = data.images.some(({ fileName }) => isImportedStarmapImage(fileName));
                const capability = usesImportedImages ? 'starmapImport' : 'starmap';
                const key = await getSealKey({ capability });
                if (key[capability] !== true) {
                    const version = typeof key.serviceVersion === 'string' ? `当前加载 ${key.serviceVersion}。` : '';
                    const feature = usesImportedImages ? '星航仪补收图片转发' : '星航仪转发';
                    throw new RequestError(503, `VPS 未启用${feature}。${version}请安装与扩展配套的图库投递服务端，再重启酒馆。`, 'relay-not-sent');
                }
            }
            const body = { ...data, webhook: { id, token } };
            const timeout = data.operation === 'execute' ? 170_000 : 20_000;
            response = requiresSealedRelay() ? await sealedRequest(body, timeout)
                : await relayRequest(relayApi, { method: 'POST', data: body, redirect: 'error', signal: AbortSignal.timeout(timeout) });
        } catch (error) {
            if (typeof error.code === 'string' && error.code.startsWith('relay-')) throw error;
            if ([401, 403, 404, 405].includes(error.status)) {
                throw new RequestError(error.status, 'VPS 转发接口不可用，请检查酒馆登录和服务端插件安装。', 'relay-not-sent');
            }
            throw new RequestError(502, '浏览器未收到 VPS 的发送回执，请检查服务器或反向代理连接。', 'relay-pending');
        }
        if (!Number.isInteger(response?.status) || response.status < 200 || response.status > 599) {
            throw new RequestError(502, 'VPS 返回了无法核对的回执。', 'relay-pending');
        }
        return {
            status: response.status,
            ok: response.status < 300,
            headers: new Headers(response.retryAfter ? { 'retry-after': response.retryAfter } : {}),
            json: async () => response.body,
        };
    };
    const cloud = syncRequest && createCloudConfiguration({ request: syncRequest, storage, keyPrefix: key, fetchFile: syncFetch });
    let active = false;
    let unavailableUntil = 0;
    function read() {
        try {
            const value = storage.getItem(key);
            return value ? JSON.parse(value) : { targets: [], webhooks: {}, receipts: {} };
        } catch {
            throw new RequestError(500, '浏览器无法读取图库投递配置。请检查站点是否允许本地存储。');
        }
    }
    function queueDevice() {
        const saved = storage.getItem(deviceKey);
        if (saved) return saved;
        const id = newId();
        storage.setItem(deviceKey, id);
        return id;
    }
    function canRunMarked(marked) {
        return !marked?.owner || marked.owner === queueDevice();
    }
    function localPreferences() {
        const theme = storage.getItem(galleryThemeKey);
        const network = storage.getItem(routeKey);
        const share = storage.getItem(qqShareKey);
        const settings = {};
        if (galleryThemes.has(theme)) settings.theme = theme;
        if (networkModes.has(network)) settings.network = network;
        if (qqShareKeyHash && share === qqShareKeyHash) settings.qqShare = share;
        return settings;
    }
    function applyPreferences(settings = {}) {
        if (galleryThemes.has(settings.theme)) storage.setItem(galleryThemeKey, settings.theme);
        if (networkModes.has(settings.network)) {
            storage.setItem(routeKey, settings.network);
            mode = settings.network;
        }
        if (Object.hasOwn(settings, 'qqShare')) {
            if (qqShareKeyHash && settings.qqShare === qqShareKeyHash) storage.setItem(qqShareKey, qqShareKeyHash);
            else storage.removeItem(qqShareKey);
        }
    }
    function storeMarked({ queues, excluded, protected: protectedPaths = [] }) {
        storage.setItem(markedKey, JSON.stringify(excluded.length || protectedPaths.length ? { queues, excluded, protected: protectedPaths } : queues));
    }
    function readPreferencesForSync(state) {
        const local = localPreferences();
        const preferences = { ...local, ...state.preferences };
        if (Object.keys(preferences).length) state.preferences = preferences;
        if (!state.marked) {
            let marked;
            try { marked = readMarkedState(); } catch { return state; }
            if (marked.protectedPaths.size) state.deleteProtection ??= [...marked.protectedPaths];
            if (marked.queues.length || marked.excluded.size || marked.protectedPaths.size) state.marked = linkMarkedTargets({
                queues: marked.queues, excluded: [...marked.excluded], owner: marked.queues.length ? queueDevice() : null,
            }, state.targets);
        }
        return state;
    }
    function cache(state, required = false, applySync = true) {
        try {
            storage.setItem(key, JSON.stringify(state));
            // An old cloud cache may contain an enabled queue. Once disconnected,
            // local settings edits must not replay its owner, enabled state or QQ grant.
            if (!applySync || !cloud?.paired()) return;
            applyPreferences(state.preferences ?? {});
            if (state.marked) storeMarked({ ...state.marked, protected: state.deleteProtection });
        } catch {
            if (required) throw new RequestError(500, '浏览器无法保存投递记录。请检查该站点的存储空间和权限。');
        }
    }
    function readReceipts() {
        try {
            return JSON.parse(storage.getItem(receiptKey) ?? '{}');
        } catch {
            throw new RequestError(500, '本机的待同步发送记录无法读取。', 'sync-receipts');
        }
    }
    function mergeReceipts(state, receipts) {
        for (const [id, receipt] of Object.entries(receipts)) {
            const current = state.receipts[id];
            if (current?.reviewToken && receipt.reviewToken !== current.reviewToken) continue;
            const localId = receipt.messageId;
            const remoteId = current?.messageId;
            if (!remoteId || (receipt.pending && localId === remoteId)
                || (localId && (localId.length > remoteId.length || (localId.length === remoteId.length && localId > remoteId)))) {
                state.receipts[id] = receipt;
            }
        }
    }
    function saveLocalReceipts(receipts) {
        try {
            storage.setItem(receiptKey, JSON.stringify(receipts));
        } catch {
            throw new RequestError(500, '无法保存本机发送记录，上传队列已暂停。', 'sync-receipts');
        }
    }
    function receiptJournal(state) {
        const journal = readReceipts();
        const before = { ...state.receipts };
        return () => {
            for (const [id, receipt] of Object.entries(state.receipts)) {
                if (before[id] !== receipt) journal[id] = receipt;
            }
            // A definitively rejected send clears the pending entry it created.
            for (const id of Object.keys(journal)) {
                if (!state.receipts[id]) delete journal[id];
            }
            saveLocalReceipts(journal);
        };
    }
    async function syncedState() {
        const update = await cloud?.start();
        unavailableUntil = 0;
        if (!update) return null;
        const receipts = readReceipts();
        const prior = JSON.stringify(update.state.preferences);
        const hadMarked = Boolean(update.state.marked);
        readPreferencesForSync(update.state);
        if (Object.keys(receipts).length || prior !== JSON.stringify(update.state.preferences) || (!hadMarked && update.state.marked)) {
            mergeReceipts(update.state, receipts);
            await update.save(update.state);
            storage.removeItem(receiptKey);
        }
        cache(update.state);
        return update;
    }
    const busy = () => new RequestError(409, '此浏览器正在处理另一项投递操作，请稍后重试。');
    async function exclusive(action) {
        async function run() {
            if (active) throw busy();
            active = true;
            try {
                return await action();
            } finally {
                active = false;
            }
        }
        return locks ? locks.request(key, { ifAvailable: true }, lock => {
            if (!lock) throw busy();
            return run();
        }) : run();
    }
    // Same-tab archive events and user actions share a single FIFO.
    // Other tabs must still acquire the Web Lock, or fail without writing.
    let queueTurn = Promise.resolve();
    function withMarkedQueueLock(run) {
        const next = queueTurn.then(() => locks ? locks.request(markedKey, { ifAvailable: true }, lock => {
            if (!lock) throw new RequestError(409, '另一个标签页正在更新待发队列，请稍后重试。');
            return run();
        }) : run());
        queueTurn = next.catch(() => {});
        return next;
    }
    async function sendWithCache(action, destination) {
        const state = read();
        const target = state.targets.find(item => item.id === destination.targetId && item.threadId === destination.threadId);
        if (!target || !state.webhooks[target.webhookId]) {
            throw new RequestError(409, '本机没有这个目标的同步副本。请恢复同步后再上传。', 'sync-cache-unavailable');
        }
        const receipts = readReceipts();
        mergeReceipts(state, receipts);
        const save = receiptJournal(state);
        const results = await action({ state, save: async () => save() });
        return results.map(result => ({ ...result, syncDeferred: true }));
    }
    function write(action, destination) {
        return exclusive(async () => {
            const initialNetwork = mode;
            const scheduled = destination?.scheduled && cloud?.paired();
            if (destination && !scheduled && cloud?.paired() && Date.now() < unavailableUntil) return sendWithCache(action, destination);
            let update;
            try {
                update = await syncedState();
            } catch (failure) {
                if (scheduled || !destination || !cloud?.paired() || !['sync-invalid', 'sync-offline', 'sync-unavailable'].includes(failure.code)) throw failure;
                unavailableUntil = Date.now() + 15_000;
                return sendWithCache(action, destination);
            }
            const state = update?.state ?? read();
            if (destination?.scheduled) guardNetwork(initialNetwork);
            if (scheduled && !canRunMarked(state.marked)) throw new RequestError(409, '自动发送已交给另一台设备。', 'sync-queue-owner');
            if (!update) mergeReceipts(state, readReceipts());
            const saveReceipts = update && destination ? receiptJournal(state) : null;
            let localOnly = false;
            return action({
                state,
                async save({ confirmed } = {}) {
                    if (localOnly) {
                        saveReceipts();
                        return true;
                    }
                    if (update) {
                        let savedLocally = false;
                        if (confirmed?.length && saveReceipts) {
                            try {
                                saveReceipts();
                                savedLocally = true;
                            } catch {
                                // If local storage is full, the cloud can still save the receipt.
                            }
                        }
                        try {
                            await update.save(state);
                        } catch (error) {
                            if (!saveReceipts || (!confirmed?.length && (scheduled || !['sync-invalid', 'sync-offline', 'sync-unavailable'].includes(error.code)))) throw error;
                            if (!savedLocally) saveReceipts();
                            localOnly = true;
                            unavailableUntil = Date.now() + 15_000;
                            return true;
                        }
                        if (savedLocally) storage.removeItem(receiptKey);
                    }
                    cache(state, !update);
                },
            });
        });
    }
    async function setPreference(name, value) {
        if (!cloud?.paired()) {
            applyPreferences({ [name]: value });
            return;
        }
        await write(async ({ state, save }) => {
            state.preferences = { ...state.preferences, [name]: value };
            await save();
        });
    }

    function routeConflict() {
        return new RequestError(409, '角色、目标帖或待发图片已变化，请刷新后重新确认改投。', 'sync-queue-conflict');
    }

    async function confirmBrowserRoutes(next, excluded, state, { archive, consent }) {
        if (mode !== 'browser' || (cloud?.paired() && !canRunMarked(state.marked))) throw routeConflict();
        const signal = AbortSignal.timeout(60_000);
        const result = await applyRouteConsent(next, state.targets, archive, excluded, consent, async (image, target, prior) => {
            if (!state.webhooks[target.webhookId]) return { unreadable: true };
            for await (const [check] of scanGalleryHashes([image], signal)) {
                if (check.error || signal.aborted) return { unreadable: true };
                return { rawHash: check.rawHash, blocked: priorReceiptBlocked([...prior, target.threadId],
                    [check.rawHash, check.hash], id => state.receipts[id]) };
            }
        });
        signal.throwIfAborted();
        if (!result || mode !== 'browser') throw routeConflict();
        return result;
    }

    async function syncMarked(action, automatic) {
        const expectedNetwork = mode;
        const update = await exclusive(syncedState);
        guardNetwork(expectedNetwork);
        const marked = update.state.marked;
        if (automatic && !canRunMarked(marked)) return;
        const queues = marked?.queues ?? [];
        const excluded = new Set(marked?.excluded);
        const protectedPaths = new Set(update.state.deleteProtection);
        let expected = JSON.stringify(marked);
        let expectedProtection = JSON.stringify(update.state.deleteProtection);
        const save = (next, route) => write(async ({ state, save: saveCloud }) => {
            guardNetwork(expectedNetwork);
            if (JSON.stringify(state.marked) !== expected || JSON.stringify(state.deleteProtection) !== expectedProtection) {
                throw new RequestError(409, '另一台设备修改了待发队列，请刷新后重试。', 'sync-queue-conflict');
            }
            const result = route && await confirmBrowserRoutes(next, excluded, state, route);
            if (route && !result.moved) return result;
            const owner = state.marked?.owner ?? (next.length ? queueDevice() : null);
            state.marked = { queues: next, excluded: [...excluded], owner };
            if (protectedPaths.size || state.deleteProtection) state.deleteProtection = [...protectedPaths];
            await saveCloud();
            expected = JSON.stringify(state.marked);
            expectedProtection = JSON.stringify(state.deleteProtection);
            return result;
        });
        return action(queues, save, excluded, protectedPaths);
    }
    async function checkScheduledOwner() {
        if (!cloud?.paired()) return;
        const update = await exclusive(syncedState);
        if (!canRunMarked(update.state.marked)) throw new RequestError(409, '自动发送已交给另一台设备。', 'sync-queue-owner');
    }

    // GET /library and the subscribed snapshot have the same shape. A
    // complete, newer snapshot can populate the UI; all writes/deletions still
    // require a fresh request under the account and queue guards.
    function adoptRuntime(runtime) {
        if (!runtime || !networkModes.has(runtime.mode) || !Number.isInteger(runtime.queueRevision)
            || !Array.isArray(runtime.queues) || !Array.isArray(runtime.excluded) || !Array.isArray(runtime.protected)) return false;
        if (!libraryRuntime || !(runtime.revision < libraryRuntime.revision)) libraryRuntime = runtime;
        return true;
    }

    async function refreshRuntime() {
        if (!relayRequest) return null;

        try {
            const runtime = await relayRequest('/api/plugins/bai-discord/library', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000) });
            if (!adoptRuntime(runtime) || runtime.revision < libraryRuntime.revision) {
                throw new RequestError(503, '酒馆返回了不完整或过期的后台队列配置。');
            }
            runtimeWarning = '';
        } catch (error) {
            libraryRuntime = undefined;
            if (![404, 405].includes(error.status)) {
                checkedRuntime = false;
                runtimeWarning = '未能核对后台队列，已停止本机自动处理。请检查酒馆连接后刷新。';
                throw error;
            }
            runtimeWarning = '';
        }
        checkedRuntime = true;
        return libraryRuntime ?? null;
    }

    // A shared browser lock serializes tabs but cannot stop a stale tab
    // waking up after another tab has already handed its queue to the VPS.
    // Cached preferences alone are not evidence that the relay stopped.
    async function verifyMarkedNetwork() {
        const expected = mode;
        guardNetwork(expected);
        if (!relayRequest) return;
        const runtime = await refreshRuntime();
        guardNetwork(expected);
        if (!runtime && expected !== 'browser') throw noQueueService();
        if (runtime && runtime.mode !== expected) throw staleSender();
        return runtime;
    }

    async function ensureRuntime() {
        if (mode === 'vps' && !checkedRuntime && relayRequest) await refreshRuntime();
    }

    function visibleMarked() {
        return serverRunsMarked()
            ? { queues: libraryRuntime.queues, excluded: new Set(libraryRuntime.excluded), protectedPaths: new Set(libraryRuntime.protected) }
            : readMarkedState();
    }

    async function saveLibraryRuntime(modeToSave, base, queues, excluded, protectedPaths, settingsOnly = false, receipts) {
        const { webhooks, targets } = modeToSave === 'vps' ? read() : { targets: [], webhooks: {} };
        const body = { operation: 'library-runtime', mode: modeToSave, queueRevision: base.queueRevision, settingsOnly, receipts,
            queues: settingsOnly ? [] : queues, excluded: [...excluded], protected: [...protectedPaths], targets, webhooks };
        libraryRuntime = requiresSealedRelay() ? await sealedRequest(body, 20_000)
            : await relayRequest('/api/plugins/bai-discord/library/runtime', {
                method: 'POST', data: body, redirect: 'error', signal: AbortSignal.timeout(20_000),
            });
        return libraryRuntime;
    }

    async function writeSettings(action) {
        const result = await write(action);
        if (personalLedger()) await updatePersonalSettings();
        return result;
    }

    async function updatePersonalSettings() {
        const runtime = await refreshRuntime();
        if (runtime?.mode !== 'vps') throw new RequestError(409, '服务端发送方式已在另一台设备变更，请打开「发送网络」核对。');
        await saveLibraryRuntime('vps', runtime, [], [], [], true);
    }

    async function libraryOperation(name, data) {
        return requiresSealedRelay() ? sealedRequest({ ...data, operation: 'library-' + name }, 60_000)
            : relayRequest('/api/plugins/bai-discord/library/' + name, {
                method:'POST', data, redirect:'error', signal:AbortSignal.timeout(60_000),
            });
    }

    async function changeLibraryQueue(action, base) {
        if (base?.mode !== mode) throw new RequestError(409, '服务端发送方式已变更，请打开「发送网络」核对。');
        const queues = structuredClone(base.queues);
        const excluded = new Set(base.excluded);
        const protectedPaths = new Set(base.protected);
        const save = async (next, route) => {
            if (!route) { base = await saveLibraryRuntime(mode, base, next, excluded, protectedPaths); return; }
            if (mode === 'managed') throw new RequestError(409, '管理员转发不支持自行改投，请联系管理员核对原帖。');
            if (mode !== 'vps' || !base.archiveRoutes) {
                throw new RequestError(409, '请更新至配套的 2.12.10 服务端并重启，再确认改投。');
            }
            if (route.archive.isCurrent && !route.archive.isCurrent()) throw routeConflict();
            await checkAccount();
            const result = await libraryOperation('retarget', { mode, queueRevision:base.queueRevision, routeConsent:route.consent });
            if (!result?.routeResult || !Array.isArray(result.queues)) throw routeConflict();
            base = libraryRuntime = result;
            next.splice(0, next.length, ...structuredClone(base.queues));
            return result.routeResult;
        };
        return action(queues, save, excluded, protectedPaths);
    }


    const receiptLane = () => mode === 'managed' ? 'managed' : personalLedger() ? 'personal' : 'browser';

    function pruneCount(result) {
        if (!Number.isSafeInteger(result?.removed) || result.removed < 0 || result.ok === false || result.success === false || result.error) {
            throw new RequestError(502, '上传记录清理结果不完整，请重新核对。');
        }
        return result.removed;
    }

    async function fastReceiptCleanup(onProgress) {
        const lane = receiptLane();
        const eligible = (id, receipt) => receiptIdPattern.test(id)
            && (isRecordedUpload(receipt) || (receipt?.reviewed === 'new' && !receipt.pending));
        const prior = lane === 'browser' ? await write(({ state }) => new Map(
            Object.entries(state.receipts).filter(([id, receipt]) => eligible(id, receipt))
                .map(([id, receipt]) => [id, JSON.stringify(receipt)]),
        )) : null;
        if (prior && !prior.size) return 0;
        const path = relayApi + '/gallery-inventory';
        let result;
        try {
            result = await relayRequest(path, {
                method: 'POST', data: { lane }, redirect: 'error', signal: AbortSignal.timeout(8_000),
            });
        } catch (error) {
            if ([404, 405].includes(error.status)) return null;
            throw error;
        }
        const id = result?.id;
        const end = Date.now() + 10 * 60_000;
        let interval = 16;
        while (true) {
            if (!id || result?.id !== id || result.lane !== lane || receiptLane() !== lane) {
                throw new RequestError(409, '发送网络或核对任务已变更，请重新清理。');
            }
            onProgress(result);
            if (result.phase === 'complete') break;
            if (result.phase === 'failed') throw new RequestError(409, result.error || 'VPS 无法核对图库，上传记录已保留。');
            if (Date.now() >= end) throw new RequestError(408, '后台核对尚未结束，请稍后再次打开清理。');
            // Tiny inventories may already be complete. Ramp to a low fixed
            // rate for large ones, never pruning on a partial snapshot.
            await delay(interval);
            interval = Math.min(900, interval * 4);
            result = await probeRelay('gallery-inventory');
        }
        await Promise.all([checkAccount(), verifyMarkedNetwork()]);
        if (receiptLane() !== lane) throw staleSender();
        if (lane !== 'browser') return pruneCount(await managedRequest('/prune-receipts', { inventoryId: id }));
        if (!Array.isArray(result.hashes) || result.hashes.some(hash => typeof hash !== 'string' || !hashPattern.test(hash))) {
            throw new RequestError(502, '图库校验结果不完整，上传记录已保留。');
        }
        const present = new Set(result.hashes);
        return write(async ({ state, save }) => {
            if (receiptLane() !== lane) throw new RequestError(409, '发送网络已变更，请重新清理。');
            let removed = 0;
            for (const [id, old] of prior) {
                if (!present.has(id.split(':')[1]) && old === JSON.stringify(state.receipts[id])) {
                    delete state.receipts[id];
                    removed++;
                }
            }
            if (removed) await save();
            return removed;
        });
    }
    return {
        ...createSettingsBackup({
            key, storage, themeKey: galleryThemeKey, read, safeName, mode: () => mode,
            readQueues: () => readMarkedState().queues, checkAccount,
            persist: action => withMarkedQueueLock(() => exclusive(action)),
        }),
        getAccountId: () => account,
        assertAccount: checkAccount,
        supportsArchiveChecks: () => mode === 'browser' || (serverRunsMarked() && libraryRuntime.archiveChecks === true),
        async originalHashes(images) {
            const result = new Map();
            if (mode === 'browser') {
                let checked=false;
                // Each fallback keeps the original independent per-file timeout
                // and only reads four originals at once, for large selections.
                const readRaw = async image => {
                    try {
                        const {bytes}=await readGalleryImage(fetchGallery,image.folder,image.fileName,AbortSignal.timeout(15_000));
                        result.set(image.src,await imageHash(bytes));
                    } catch { /* unreadable files remain protected from deletion */ }
                };
                for(let i=0;i<images.length;){
                    const optional=profileProof && relayRequest && browserInspection!==false;
                    const group=images.slice(i,i+(optional?30:4));
                    let rows;
                    if(optional){
                        guardNetwork('browser');
                        if(!checked){ await checkAccount(); checked=true; }
                        const signal=AbortSignal.timeout(12_000);
                        try {
                            rows=await browserHashes(group.map(({folder,fileName})=>({folder,fileName})),signal);
                        } catch(error){if(!signal.aborted)throw error;}
                        guardNetwork('browser');
                    }
                    if(!rows && group.length>4)group.splice(4);
                    for(let j=0;j<group.length;j+=4){
                        await Promise.all(group.slice(j,j+4).map((image,k)=>{
                            const row=rows?.[j+k];
                            if(row && !row.error && hashPattern.test(row.rawHash))result.set(image.src,row.rawHash);
                            else return readRaw(image);
                        }));
                    }
                    i+=group.length;
                }
                if(checked){await checkAccount();guardNetwork('browser');}
                return result;
            }
            let offset = 0;
            for await (const page of scanGalleryHashes(images, AbortSignal.timeout(45_000))) {
                for (const row of page) {
                    const src = images[offset++].src;
                    if (!row.error && hashPattern.test(row.rawHash)) result.set(src, row.rawHash);
                }
            }
            return result;
        },
        async hashArchiveOriginal(image, cancel) {
            const timeout = AbortSignal.timeout(15_000);
            const signal = cancel && AbortSignal.any ? AbortSignal.any([cancel, timeout]) : timeout;
            const { bytes } = await readGalleryImage(fetchGallery, image.folder, image.fileName, signal);
            return imageHash(bytes);
        },
        getNetworkMode: () => mode,
        getGalleryTheme: () => storage.getItem(galleryThemeKey) ?? 'dark',
        setGalleryTheme: theme => setPreference('theme', theme),
        isFeatureUnlocked, unlockFeatures, lockFeatures,
        // Keep callers from older versions on the same single grant.
        isQQShareUnlocked: isFeatureUnlocked, unlockQQShare: unlockFeatures, lockQQShare: lockFeatures,
        async prepareShareFiles(references, stripMetadata) {
            requireFeatures();
            if (!references.length || references.length > maxShareImages) {
                throw new RequestError(400, `请选择 1–${maxShareImages} 张图片。`);
            }
            const files = [];
            let size = 0;
            for (const reference of references) {
                const { attachment, mime } = await prepareGalleryAttachment(fetchGallery, reference, stripMetadata);
                size += attachment.length;
                if (size > maxShareBytes) throw new RequestError(413, '这批图片超过 64 MiB，请减少选图数量再分享。');
                files.push(new File([attachment], reference.fileName, { type: mime }));
            }
            return files;
        },
        refreshRuntime,
        adoptRuntime,
        serverRunsMarked,
        markedRuntimeIssue: () => {
            if (runtimeWarning) return runtimeWarning;
            if ((savedNetwork() ?? mode) !== mode) return staleSender().message;
            if (libraryRuntime && libraryRuntime.mode !== mode) {
                if (libraryRuntime.mode === 'browser') return '后台还未接管本机队列。核对原设备的规则和回执后，请在「发送网络」重新保存模式。';
                return staleSender().message;
            }
            if (checkedRuntime && !libraryRuntime && mode !== 'browser') return noQueueService().message;
            return serverRunsMarked() ? libraryRuntime.status : '';
        },
        readMarkedQueues: () => visibleMarked().queues,
        readMarkedExclusions: () => visibleMarked().excluded,
        readProtectedImages: () => visibleMarked().protectedPaths,
        canRunMarkedQueues: () => serverRunsMarked() || !cloud?.paired() || canRunMarked(read().marked),
        async mayDeleteMarkedImage(src) {
            const expected = mode;
            guardNetwork(expected);
            if (expected !== 'browser') await verifyMarkedNetwork();
            else await checkScheduledOwner();
            guardNetwork(expected);
            const { excluded, protectedPaths } = visibleMarked();
            return !excluded.has(src) && !protectedPaths.has(src);
        },
        async mayDeleteImage(src) {
            const expected = mode;
            guardNetwork(expected);
            // Never fall back to local permissions when the user's queue has
            // moved to a server, or when the relay no longer exposes /library.
            if (expected !== 'browser') {
                await verifyMarkedNetwork();
                if (!serverRunsMarked()) throw noQueueService();
                return !libraryRuntime.protected.includes(src);
            }
            if (cloud?.paired()) {
                const update = await exclusive(syncedState);
                guardNetwork(expected);
                return !update.state.deleteProtection?.includes(src);
            }
            return !readMarkedState().protectedPaths.has(src);
        },
        async cleanupPermissions(proofs) {
            const expected = mode;
            guardNetwork(expected);
            if (expected !== 'browser') throw staleSender();
            await Promise.all([checkAccount(), verifyMarkedNetwork()]);
            await checkScheduledOwner();
            guardNetwork(expected);
            const { excluded, protectedPaths, queues } = visibleMarked();
            const denied = new Set([...excluded, ...protectedPaths]);
            const state = read();
            mergeReceipts(state, readReceipts());
            for (const [src, evidence] of proofs) {
                for (const { queue, image, ids } of evidence) {
                    const current = queues.find(item => item.targetId === queue.targetId && item.threadId === queue.threadId);
                    if (!current?.enabled || !current.cleanup?.some(item => item.src === src
                        && item.confirmedId === image.confirmedId && item.confirmedHash === image.confirmedHash)
                        || !ids.every(id => state.receipts[id]?.messageId === image.confirmedId && !state.receipts[id].pending)) {
                        denied.add(src);
                        break;
                    }
                }
            }
            return denied;
        },
        async protectedForDelete() {
            // One fresh mode/protection barrier per small wave. A modern
            // account-bound backend can omit the full image/queue inventory.
            const expected = mode;
            guardNetwork(expected);
            const narrow = async () => {
                if (!profileProof || !relayRequest || compactGuard===false) {await verifyMarkedNetwork();return null;}
                try {
                    const result = await relayRequest('/api/plugins/bai-discord/library/delete-guard', {
                        method:'POST',data:{proofAccount:account},redirect:'error',signal:AbortSignal.timeout(10_000),
                    });
                    if (result?.proofAccount!==account || !networkModes.has(result.mode)
                        || !Number.isInteger(result.revision) || !Number.isInteger(result.queueRevision)
                        || !Array.isArray(result.protected) || !result.protected.every(path=>typeof path==='string')
                        || result.revision < (libraryRuntime?.revision ?? 0) || result.revision < (lastGuardRevision ?? 0)) {
                        throw new RequestError(503,'酒馆返回了不完整或过期的删除保护信息，其余原图已保留。');
                    }
                    if (result.mode!==expected) throw staleSender();
                    lastGuardRevision=result.revision;
                    compactGuard=true;
                    return result;
                } catch (error) {
                    if ([404,405].includes(error.status)) {compactGuard=false;await verifyMarkedNetwork();return null;}
                    libraryRuntime=undefined;checkedRuntime=false;
                    runtimeWarning='未能核对后台队列，已停止本机自动处理。请检查酒馆连接后刷新。';
                    throw error;
                }
            };
            const [,proof]=await Promise.all([checkAccount(),narrow()]);
            guardNetwork(expected);
            if (expected !== 'browser') {
                if (proof) return new Set(proof.protected);
                if (!serverRunsMarked()) throw noQueueService();
                return new Set(libraryRuntime.protected);
            }
            if (!proof && libraryRuntime && libraryRuntime.mode !== 'browser') throw staleSender();
            if (cloud?.paired()) {
                const update = await exclusive(syncedState);
                guardNetwork(expected);
                return new Set(update.state.deleteProtection ?? []);
            }
            return readMarkedState().protectedPaths;
        },
        async takeOverMarkedQueues() {
            requireFeatures();
            return write(async ({ state, save }) => {
                requireFeatures(); // A refresh can receive a re-lock from another device.
                if (!cloud?.paired() || !state.marked) return;
                state.marked.owner = queueDevice();
                await save();
            });
        },
        withMarkedQueues(action, { automatic = false } = {}) {
            return withMarkedQueueLock(async () => {
                const expectedNetwork = mode;
                guardNetwork(expectedNetwork);
                const runtime = automatic || mode !== 'browser' ? await verifyMarkedNetwork() : null;
                if (serverRunsMarked()) return changeLibraryQueue(action, runtime);
                if (cloud?.paired()) return syncMarked(action, automatic);
                let raw = storage.getItem(markedKey);
                const { queues, excluded, protectedPaths } = readMarkedState(raw);
                const commit = next => {
                    guardNetwork(expectedNetwork);
                    const value = JSON.stringify(excluded.size || protectedPaths.size
                        ? { queues: next, excluded: [...excluded], protected: [...protectedPaths] } : next);
                    if (storage.getItem(markedKey) !== raw) throw new RequestError(409, '另一个标签页已更新待发队列，请重试。');
                    storage.setItem(markedKey, value);
                    raw = value;
                };
                const save = (next, route) => {
                    if (!route) return commit(next);
                    return exclusive(async () => {
                        const fingerprint = () => [key, receiptKey, routeKey, key + '/sync'].map(k => storage.getItem(k));
                        const before = fingerprint();
                        await checkAccount();
                        const state = read();
                        mergeReceipts(state, readReceipts());
                        const result = await confirmBrowserRoutes(next, excluded, state, route);
                        if (fingerprint().some((value, i) => value !== before[i])) throw routeConflict();
                        if (result.moved) commit(next);
                        return result;
                    });
                };
                return action(queues, save, excluded, protectedPaths);
            });
        },
        resetLocalData() {
            return withMarkedQueueLock(() => exclusive(async () => {
                if (serverRunsMarked()) {
                    const runtime = await refreshRuntime();
                    if (runtime) await saveLibraryRuntime('browser', runtime, runtime.queues, runtime.excluded, runtime.protected);
                }
                const keys = [key + '/sync', key + '/settings-backup', receiptKey, markedKey, qqShareKey, deviceKey, key, galleryThemeKey];
                if (legacyAccount !== account && typeof legacyAccount === 'string' && /^[a-f0-9]{32}$/.test(legacyAccount)) {
                    const legacyKey = namespace + legacyAccount;
                    for (const suffix of ['/sync', '/settings-backup', '/unsynced-receipts', '/marked-queues', '/network', '/qq-share', '']) keys.push(legacyKey + suffix);
                }
                try {
                    for (const name of keys) storage.removeItem(name);
                    // A reset explicitly chooses direct mode, including on HTTP sites that auto-detect a relay.
                    storage.setItem(routeKey, 'browser');
                } catch {
                    throw new RequestError(500, '浏览器拒绝清除本机数据。请检查站点的存储权限后再试。');
                }
                mode = 'browser';
                sealKey = undefined;
                sealFetchedAt = undefined;
                unavailableUntil = 0;
                checkedRuntime = false;
                return { targets: [], webhooks: [] };
            }));
        },
        setNetworkMode: (value, { confirmActivation } = {}) => withMarkedQueueLock(async () => {
            if (active) throw busy();
            if (!['browser', 'vps', 'managed'].includes(value)) throw new RequestError(400, '请选择发送网络。');
            if (value === 'managed') await managedSettings();
            if (value === 'vps') {
                if (requiresSealedRelay()) await getSealKey();
                const status = await probeRelay('status')?.catch(error => { throw probeFailure(error); });
                if (status?.version !== 1) throw new RequestError(503, '当前云酒馆未启用兼容的 VPS 转发。请先按 GitHub 安装说明部署服务端。');
                if (!status.connected) throw new RequestError(503, 'VPS 转发已启用，但服务器暂时连不上 Discord。');
            }

            await checkAccount();
            const existing = await refreshRuntime();
            if (!existing && value !== 'browser' && confirmActivation) throw noQueueService();
            if (existing && (value !== 'browser' || existing.mode !== 'browser')) {
                if (cloud?.paired()) await exclusive(syncedState);
                const local = readMarkedState();
                const wasOnServer = existing.mode !== 'browser';
                let queues = wasOnServer ? existing.queues : local.queues;
                const excluded = wasOnServer ? existing.excluded : [...local.excluded];
                const protectedPaths = wasOnServer ? existing.protected : [...local.protectedPaths];
                const config = read();
                mergeReceipts(config, readReceipts());
                const transferring = value === 'vps' && existing.mode !== 'vps';
                if (transferring && !wasOnServer && cloud?.paired() && !canRunMarked(config.marked)) {
                    throw new RequestError(409, '请在负责队列的原设备上移交给 VPS。', 'sync-queue-owner');
                }
                if (transferring && !wasOnServer && confirmActivation && queues.some(queue => queue.enabled)) {
                    const decision = confirmActivation(queues.filter(queue => queue.enabled), mode === 'vps');
                    if (!decision) throw new RequestError(409, '已取消移交。本机设置和待发队列未切换。');
                    if (decision === 'paused') queues = queues.map(queue => ({ ...queue, enabled: false }));
                }
                if ((existing.mode === 'managed') !== (value === 'managed')
                    && queues.some(q => q.images.length || q.cleanup?.length)) {
                    throw new RequestError(409, '管理员转发与个人模式的回执独立。请先在原模式核对并处理待发图片和清理任务，未切换发送网络。');
                }
                if (value !== 'browser' && existing.mode !== value && !existing.archiveRoutes
                    && (queues.some(q => q.images.some(i => i.archiveMark || i.archiveConstraint))
                        || config.targets.some(t => !t.webhookId || t.roleNames?.length > 100))) {
                    throw new RequestError(409, '请先升级配套的 2.12.10 服务端并重启，旧版可能丢失原帖或原图约束。');
                }
                const entries = transferring ? Object.entries(config.receipts) : [];
                if (entries.length > 25_000 || (entries.length > 2500 && !existing.archiveRoutes)) {
                    throw new RequestError(409, '发送回执太多，当前服务端无法完整接收。请升级配套服务端或先清理已不存在原图的旧回执。未切换发送网络。');
                }
                // The runtime is activated only after every earlier page has
                // been acknowledged. Partial imports only add duplicate guards.
                const original = [key, markedKey, receiptKey].map(k => storage.getItem(k));
                let offset = 0;
                for (; offset + 2500 < entries.length; offset += 2500) {
                    const page = Object.fromEntries(entries.slice(offset, offset + 2500));
                    await checkAccount();
                    const result = await libraryOperation('receipts', { receipts:page });
                    if (result?.imported !== 2500) throw new RequestError(409, '上传回执未完整迁移，未切换发送网络。');
                }
                if ([key, markedKey, receiptKey].some((k,i) => storage.getItem(k) !== original[i]) || active) throw routeConflict();
                const receipts = transferring ? Object.fromEntries(entries.slice(offset)) : undefined;
                const history = value === 'browser' && existing.mode === 'vps'
                    ? await relayRequest('/api/plugins/bai-discord/personal/receipts', { method: 'GET', redirect: 'error' }) : null;
                await checkAccount();
                await saveLibraryRuntime(value, existing, queues, excluded, protectedPaths, false, receipts);
                if (value === 'browser') {
                    if (cloud?.paired()) {
                        await write(async ({ state, save }) => {
                            if (history) mergeReceipts(state, history);
                            state.marked = { queues, excluded, owner: queueDevice() };
                            state.deleteProtection = protectedPaths;
                            await save();
                        });
                    } else {
                        if (history) { mergeReceipts(config, history); cache(config, true); }
                        storeMarked({ queues, excluded, protected: protectedPaths });
                    }
                }
            }
            await setPreference('network', value);
        }),
        async getSettings() {
            readNetwork();
            if (mode === 'browser' && requiresSealedRelay() && !storage.getItem(routeKey)) {
                const available = await getSealKey({ timeout: 2000, diagnose: false }).catch(() => null);
                if (available && !storage.getItem(routeKey)) mode = 'vps';
            }
            try {
                const update = await exclusive(syncedState);
                if (mode !== 'browser') await refreshRuntime().catch(() => {});
                if (mode === 'managed') return managedSettings();
                return publicSettings(update?.state ?? read());
            } catch (error) {
                if (typeof error?.code !== 'string' || !error.code.startsWith('sync-')) throw error;
                const current = mode === 'managed' ? await managedSettings() : publicSettings(read());
                return { ...current, syncWarning: error.message, syncWarningCode: error.code };
            }
        },
        async syncStatus() { requireFeatures(); return cloud.status(); },
        isSyncPaired: () => cloud.paired(),
        connectSync: ({ password, setup }) => exclusive(async () => {
            requireFeatures();
            const { preferences, marked, ...local } = read();
            const state = await cloud.connect(password, readPreferencesForSync(local), setup);
            cache(state);
            return mode === 'managed' ? managedSettings() : publicSettings(state);
        }),
        disconnectSync: () => exclusive(async () => {
            const state = read();
            mergeReceipts(state, readReceipts());
            // Do not replay stale cloud grants or enabled queues when disconnecting.
            cache(state, true, false);
            cloud.disconnect();
            const { queues, excluded, protectedPaths } = readMarkedState();
            if (queues.length) storeMarked({ queues: queues.map(queue => ({ ...queue, enabled: false })), excluded: [...excluded], protected: [...protectedPaths] });
            storage.removeItem(receiptKey);
            return publicSettings(state);
        }),
        saveWebhook: body => writeSettings(context => saveWebhook(context, body, fetchDiscord)),
        deleteWebhook: id => writeSettings(context => deleteWebhook(context, id)),
        importTargets: body => writeSettings(context => importTargets(context, body)),
        createPost: body => {
            if (body.role === undefined) return writeSettings(context => createPost(context, body, fetchGallery, fetchDiscord, inspectImages));
            return withMarkedQueueLock(async () => {
                // No role-guided creation from managed mode or unconfirmed
                // backend runtime. Keep the existing manual post API intact.
                readNetwork();
                if (mode === 'managed') throw new RequestError(403, '管理员转发不能自行创建帖子。');
                const expected = mode;
                await checkAccount();
                await verifyMarkedNetwork();
                const personal = personalLedger();
                const verifyRoute = async () => { guardNetwork(expected); await checkAccount(); await verifyMarkedNetwork(); };
                const beforePublish = personal ? async receipts => {
                    await verifyRoute();
                    const result = await libraryOperation('receipts', {receipts});
                    if (result?.imported !== Object.keys(receipts).length) throw new RequestError(409, 'VPS 还未确认首楼回执。');
                } : undefined;
                const result = await write(context => createPost(context, body, fetchGallery, fetchDiscord, inspectImages, {beforePublish, verifyRoute}));
                if (personal) {
                    try { await verifyRoute(); await updatePersonalSettings(); }
                    catch { return {...result, routeSyncWarning:true}; }
                }
                return result;
            });
        },
        async pruneMissingReceipts(ids, onProgress, proofs) {
            if (proofs) {
                guardNetwork('browser');
            }
            await ensureRuntime();
            try {
                if (proofs) guardNetwork('browser');
                if (!ids && onProgress && relayRequest) {
                    const removed = await fastReceiptCleanup(onProgress);
                    if (removed !== null) return removed;
                }
                if (mode === 'managed' || personalLedger()) return pruneCount(await managedRequest(ids ? '/prune-selected-receipts' : '/prune-receipts', ids ? { ids } : {}));
                return await write(async ({ state, save }) => {
                    const known = (ids ?? Object.keys(state.receipts)).filter(id => receiptIdPattern.test(id)
                        && (!proofs || proofs.get(id)?.messageId && proofs.get(id).messageId === state.receipts[id]?.messageId)
                        && (isRecordedUpload(state.receipts[id]) || (!ids && state.receipts[id]?.reviewed === 'new' && !state.receipts[id].pending)));
                    if (!known.length) return 0;
                    if (!relayRequest) throw new RequestError(404, '找不到图库核对接口。');
                    const result = proofs ? await relayRequest(relayApi + '/gallery-hashes', {
                        redirect: 'error', signal: AbortSignal.timeout(45_000), verifiedCleanup: true,
                    }) : await probeRelay('gallery-hashes', 45_000);
                    if (!Array.isArray(result?.hashes) || result.hashes.some(hash => typeof hash !== 'string' || !hashPattern.test(hash))) {
                        throw new RequestError(502, '图库校验结果不完整，上传记录已保留。');
                    }
                    const present = new Set(result.hashes);
                    if (proofs) {
                        await Promise.all([checkAccount(), verifyMarkedNetwork()]);
                        guardNetwork('browser');
                        const fresh = read();
                        mergeReceipts(fresh, readReceipts());
                        const marked = visibleMarked();
                        for (const id of known) {
                            const proof = proofs.get(id);
                            if (marked.excluded.has(proof.src) || marked.protectedPaths.has(proof.src)
                                || !marked.queues.some(q => q.enabled && q.cleanupProofs?.[id]?.messageId === proof.messageId
                                    && q.cleanupProofs[id].src === proof.src && q.rules.some(rule => rule.deleteAfterSend
                                        && rule.clearReceiptAfterDelete && proof.trackedBy?.includes(JSON.stringify([rule.role, rule.source]))))) {
                                throw new RequestError(409, '期间规则或保护设置已变更，已保留记录。');
                            }
                        }
                        for (const id of known) if (!proofs.get(id)?.messageId || fresh.receipts[id]?.pending
                            || proofs.get(id).messageId !== fresh.receipts[id]?.messageId) {
                            throw new RequestError(409, '期间回执已变化，本轮保留记录。');
                        }
                    }
                    const removed = known.filter(id => !present.has(id.split(':')[1]));
                    if (!removed.length) return 0;
                    for (const id of removed) delete state.receipts[id];
                    await save();
                    return removed.length;
                });
            } catch (error) {
                if (error.status === 404) throw new RequestError(404, `清理上传记录需要配套的图库投递服务端。`);
                throw error;
            }
        },
        async resolvePending(items, disposition) {
            await ensureRuntime();
            if (!['uploaded', 'new'].includes(disposition)) throw new RequestError(400, '请选择核对结果。');
            const updated = new Set();
            const candidates = items.filter(({ target }) => target && !target.id.startsWith('legacy:'));
            if (!candidates.length) return updated;
            if (mode === 'managed' || personalLedger()) {
                try {
                    for (let offset = 0; offset < candidates.length; offset += 40) {
                        const page = candidates.slice(offset, offset + 40);
                        const images = page.map(({ image, target }) => ({
                            folder: image.folder, fileName: image.fileName, targetId: target.id, threadId: target.threadId,
                        }));
                        const result = await managedRequest('/resolve-pending', { images, disposition });
                        for (const index of result.updated) if (page[index]) updated.add(page[index].image.src);
                    }
                    return updated;
                } catch (error) {
                    if (error.status === 404) throw new RequestError(404, '管理员转发的待核对管理需要安装配套的图库投递服务端。');
                    throw error;
                }
            }
            const signal = AbortSignal.timeout(30_000);
            return write(async ({ state, save }) => {
                const valid = new Map(state.targets.map(target => [target.id, target.threadId]));
                const reviewToken = newId();
                let offset = 0;
                for await (const inspected of scanGalleryHashes(candidates.map(({ image }) => image), signal)) {
                    for (const result of inspected) {
                        const { target, image } = candidates[offset++];
                        if (result.error || valid.get(target.id) !== target.threadId) continue;
                        const ids = imageReceiptIds(target.threadId, result).filter(id => state.receipts[id]);
                        if (!ids.some(id => state.receipts[id]?.pending)) continue;
                        for (const id of ids) {
                            state.receipts[id] = { reviewed: disposition, reviewToken,
                                ...(disposition === 'uploaded' && state.receipts[id].messageId && { messageId: state.receipts[id].messageId }) };
                        }
                        if (ids.length) updated.add(image.src);
                    }
                }
                if (updated.size) await save();
                return updated;
            });
        },
        async findUploaded(items, includeKeys = false, { pendingOnly = false, verifyReadable = false, signal: cancel } = {}) {
            await ensureRuntime();
            const uploaded = new Set();
            const pending = new Set();
            const receiptKeys = new Map();
            const unverified = new Set(items.filter(item => !item.target).map(item => item.image.src));
            let unreadable = 0;
            let unavailable = unverified.size;
            const timeout = AbortSignal.timeout(30_000);
            const signal = cancel && typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, cancel]) : timeout;
            if (mode === 'managed' || personalLedger()) {
                const candidates = items.filter(item => item.target);
                for (let offset = 0; offset < candidates.length; offset += 40) {
                    if (signal.aborted) throw signal.reason;
                    const page = candidates.slice(offset, offset + 40);
                    const images = page.map(({ image, target }) => ({ folder: image.folder, fileName: image.fileName, targetId: target.id,
                        ...(image.archiveMark && { expectedRawHash: image.archiveMark.rawHash,
                            ...(image.archiveMark.priorThreads && { priorThreads:image.archiveMark.priorThreads }) }) }));
                    const result = await managedRequest('/check', { images, includeKeys, pendingOnly, ...(verifyReadable && {verifyReadable}) }, signal);
                    const { results } = result;
                    if (!Array.isArray(results) || results.length !== page.length) throw new RequestError(502, '酒馆返回的上传记录不完整。');
                    if (includeKeys && !Array.isArray(result.receiptKeys)) throw new RequestError(409, '自动清理上传记录需要配套的图库投递服务端。');
                    for (const [index, status] of results.entries()) {
                        const { src } = page[index].image;
                        if (status === 'sent') {
                            uploaded.add(src);
                            if (includeKeys) receiptKeys.set(src, result.receiptKeys[index]);
                        } else if (status !== 'new') unverified.add(src);
                        if (status === 'pending') pending.add(src);
                        if (status === 'unreadable') unreadable++;
                        if (status === 'unavailable') unavailable++;
                    }
                }
                return { uploaded, pending, receiptKeys, unverified, unreadable, unavailable };
            }
            const update = await cloud?.start();
            const state = update?.state ?? read();
            mergeReceipts(state, readReceipts());
            const { receipts } = state;
            const checkThreads = new Set(items.filter(({target,image})=>target && !verifyReadable && !image.archiveMark).map(({target})=>target.threadId));
            const recordedThreads = new Set();
            // Scope to this fresh read and only the relevant destinations.
            // No receipt or authorization is cached between operations.
            for (const id in receipts) {
                if (!checkThreads.size) break;
                if (!Object.hasOwn(receipts,id) || (pendingOnly && !receipts[id]?.pending)) continue;
                const thread = id.slice(0,id.indexOf(':'));
                if (checkThreads.delete(thread)) recordedThreads.add(thread);
            }
            // Automated batches must check readability even on a post with no receipts yet.
            const candidates = items.filter(({ target, image }) => target && (verifyReadable || image.archiveMark || recordedThreads.has(target.threadId)));
            let offset = 0;
            for await (const inspected of scanGalleryHashes(candidates.map(({ image }) => image), signal)) {
                for (const result of inspected) {
                    const { image, target } = candidates[offset++];
                    if (image.archiveMark && (result.error || image.archiveMark.rawHash !== result.rawHash)) {
                        unreadable++;
                        unverified.add(image.src);
                        continue;
                    }
                    if (priorReceiptBlocked(image.archiveMark?.priorThreads, [result.hash, result.rawHash], id => receipts[id])) {
                        unverified.add(image.src);
                        continue;
                    }
                    const ids = imageReceiptIds(target.threadId, result);
                    if (image.confirmedHash && (image.confirmedHash !== result.rawHash || !image.confirmedId
                        || !ids.some(id => receipts[id]?.messageId === image.confirmedId))) {
                        unverified.add(image.src);
                    } else if (ids.some(id => receipts[id]?.pending)) {
                        pending.add(image.src);
                        unverified.add(image.src);
                    } else if (ids.some(id => isRecordedUpload(receipts[id]))) {
                        uploaded.add(image.src);
                        if (includeKeys) receiptKeys.set(image.src, ids.filter(id => isRecordedUpload(receipts[id])));
                    } else if (result.error) {
                        unreadable++;
                        unverified.add(image.src);
                    }
                }
            }
            return { uploaded, pending, receiptKeys, unverified, unreadable, unavailable };
        },
        saveTarget: body => writeSettings(context => saveTarget(context, body, fetchDiscord)),
        setRoleTarget: ({ role, targetId }) => writeSettings(async ({ state, save }) => {
            if (mode === 'managed') throw new RequestError(400, '请使用浏览器直连或个人 VPS 发送设置角色默认帖子。');
            if (typeof role !== 'string' || !role.trim() || role.length > 255) throw new RequestError(400, '请选择角色。');
            if (targetId && !state.targets.some(target => target.id === targetId)) throw new RequestError(404, '这个帖子配置已被删除。');
            for (const target of state.targets) {
                const names = (target.roleNames ?? []).filter(name => name !== role);
                if (target.id === targetId) names.push(role);
                if (names.length) target.roleNames = names;
                else delete target.roleNames;
            }
            await save();
            return { ...publicSettings(state), selectedId: targetId };
        }),
        deleteTarget: id => writeSettings(context => deleteTarget(context, id)),
        async send(body) {
            if (body.scheduled) await verifyMarkedNetwork();
            await ensureRuntime();
            if (mode === 'managed' || personalLedger()) {
                if (body.scheduled && !serverRunsMarked()) await checkScheduledOwner();
                const { targetId, threadId, retryPending, stripMetadata, resendUploaded, folder, fileName } = body;
                if (mode === 'managed') await checkManagedImageSupport([body], stripMetadata);
                return managedRequest('/send', { targetId, threadId, retryPending, stripMetadata, resendUploaded, folder, fileName,
                    ...(body.expectedRawHash !== undefined && { expectedRawHash: body.expectedRawHash }),
                    ...(body.priorThreads && { priorThreads:body.priorThreads }) });
            }
            const [result] = await write(context => sendImages(context, body, [body], fetchGallery, fetchDiscord, inspectImages), body);
            if (result.error) throw new RequestError(result.httpStatus, result.error, result.code);
            return result;
        },
        async sendBatch(body) {
            if (body.scheduled) await verifyMarkedNetwork();
            await ensureRuntime();
            const { images } = body;
            if (!Array.isArray(images) || !images.length) throw new RequestError(400, '请选择要一起发送的图片。');
            if (images.length > maxAttachments) throw splitBatchError();
            if (mode === 'managed' || personalLedger()) {
                if (body.scheduled && !serverRunsMarked()) await checkScheduledOwner();
                const { targetId, threadId, retryPending, stripMetadata, resendUploaded } = body;
                if (mode === 'managed') await checkManagedImageSupport(images, stripMetadata);
                return managedRequest('/send-batch', {
                    targetId, threadId, retryPending, stripMetadata, resendUploaded,
                    images: images.map(({ folder, fileName, expectedRawHash, priorThreads }) => ({ folder, fileName,
                        ...(expectedRawHash !== undefined && { expectedRawHash }), ...(priorThreads && { priorThreads }) })),
                });
            }
            return { results: await write(context => sendImages(context, body, images, fetchGallery, fetchDiscord, inspectImages), body) };
        },
    };
}

export async function connectBrowserDelivery(request) {
    const context = globalThis.SillyTavern.getContext();
    const profile = await request('/api/users/me').catch(error => {
        if (error?.status === 404 || error?.status === 405) return null;
        throw error;
    });
    const key = namespace + 'account-id';
    const fallback = context.accountStorage?.getItem(key);
    if (typeof profile?.handle === 'string' && profile.handle) {
        const currentKey = namespace + profile.handle;
        const old = fallback && localStorage.getItem(namespace + fallback);
        if (old && !localStorage.getItem(currentKey)) localStorage.setItem(currentKey, old);
        const checkAccount = async () => {
            const active = await request('/api/users/me');
            if (active?.handle !== profile.handle) throw new RequestError(403, '酒馆登录账号已变更，请重新打开图库。', 'sync-forbidden');
        };
        return createBrowserDelivery({ account: profile.handle, legacyAccount: fallback, profileProof:true, checkAccount,
            syncRequest: (url, options) => request(url, { ...options, syncAccount: profile.handle }), relayRequest: request });
    }

    // Older hosts can still isolate credentials per account through a random settings key.
    if (!context.accountStorage) throw new RequestError(401, '无法识别当前酒馆账号，请刷新或重新登录。');
    let account = fallback;
    if (!account) {
        account = newId();
        context.accountStorage.setItem(key, account);
    }
    const checkAccount = async () => {
        if (globalThis.SillyTavern.getContext().accountStorage?.getItem(key) !== account) {
            throw new RequestError(403, '酒馆账号已切换，请刷新页面。', 'sync-forbidden');
        }
    };
    return createBrowserDelivery({ account, checkAccount,
        syncRequest: async (...args) => { await checkAccount(); return request(...args); }, relayRequest: request });
}
