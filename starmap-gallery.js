import { galleryImagePath, imageHash, maxImageBytes, readImageBytes, signatureMatches } from './browser-delivery.js';
import { isGeneratedStarmapImage, previewFolder } from './role-routing.js';

const inlineImage = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
const imageFormats = [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif']];

function collectSources(messages, activeChat) {
    const sources = new Set();
    for (const message of messages) {
        const swipes = message?.swipes_info ?? message?.swipe_info;
        // Tavern Helper returns swipe metadata, but some versions omit the active message's extra.
        const extra = message?.extra ?? activeChat[message?.message_id]?.extra;
        for (const page of [extra, ...(Array.isArray(swipes) ? swipes.map(swipe => swipe?.extra) : [])]) {
            if (!Array.isArray(page?.starmap_illust)) continue;
            for (const record of page.starmap_illust) {
                const versions = Array.isArray(record?.versions) ? record.versions : [];
                for (const image of [record, ...versions]) {
                    const source = image?.imageUrl;
                    if (typeof source !== 'string') continue;
                    if (inlineImage.test(source)) {
                        sources.add(source);
                    } else if (localReference(source)) {
                        sources.add(source);
                    } else if (/^https?:\/\//i.test(source)) {
                        try {
                            const url = new URL(source);
                            if (url.origin !== globalThis.location?.origin && !url.username && !url.password) sources.add(source);
                        } catch { /* Ignore a malformed image reference. */ }
                    }
                }
            }
        }
    }
    return sources;
}

function localReference(source, origin = globalThis.location?.origin) {
    let path = source.replaceAll('\\', '/');
    if (/^https?:\/\//i.test(path)) {
        try {
            const url = new URL(path);
            if (url.origin !== origin || url.username || url.password) return null;
            path = url.pathname;
        } catch {
            return null;
        }
    }
    if (!/^\/?user\/images\//.test(path)) return null;
    try {
        const parts = path.replace(/^\/?user\/images\//, '').split('/').map(part => decodeURIComponent(part));
        if (parts.length > 9 || parts.some(part => !part || part.length > 255 || /[\\/:\x00-\x1f]/.test(part)
            || /[. ]$/.test(part) || part === previewFolder)) return null;
        const fileName = parts.at(-1);
        if (!/\.(png|jpe?g|webp|gif)$/i.test(fileName)) return null;
        const folder = parts.slice(0, -1).join('/');
        return { folder, fileName, src: '/user/images/' + parts.map(encodeURIComponent).join('/') };
    } catch {
        return null;
    }
}

async function chatImageSources(context, helper) {
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const sources = collectSources(chat, chat);
    try {
        const messages = await helper?.getChatMessages?.('0-{{lastMessageId}}', { include_swipes: true });
        if (Array.isArray(messages)) {
            for (const source of collectSources(messages, chat)) sources.add(source);
        }
    } catch { /* Read host metadata when Tavern Helper is unavailable in this extension. */ }
    return sources;
}

export async function starmapChatGallery({ context, helper }) {
    const sources = await chatImageSources(context, helper);
    const images = new Map();
    for (const source of sources) {
        const reference = localReference(source);
        if (reference && isGeneratedStarmapImage(reference.fileName)) images.set(reference.src, reference);
    }
    return [...images.values()];
}

function toBase64(bytes) {
    let encoded = '';
    const chunkSize = 24 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        encoded += btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
    }
    return encoded;
}

async function saveImages(sources, read, { folder, request, knownFiles }) {
    const fileNames = new Set(knownFiles);
    const counts = { added: 0, skipped: 0, failed: 0 };
    for (const source of sources) {
        try {
            const bytes = await read(source);
            const format = imageFormats.find(([, mime]) => signatureMatches(bytes, mime))?.[0];
            if (!format) throw new Error('图片格式不受支持。');
            const filename = `illust_import_${await imageHash(bytes)}`;
            const fileName = `${filename}.${format}`;
            galleryImagePath(folder, fileName);
            if (fileNames.has(fileName)) {
                counts.skipped++;
                continue;
            }
            const saved = await request('/api/images/upload', {
                method: 'POST', data: { image: toBase64(bytes), format, ch_name: folder, filename },
            });
            if (typeof saved?.path !== 'string' || !saved.path) throw new Error('酒馆没有返回保存位置。');
            fileNames.add(fileName);
            counts.added++;
        } catch {
            counts.failed++;
        }
    }
    return counts;
}

export async function importStarmapChatImages({ context, helper, fetchImage = globalThis.fetch, ...options }) {
    const sources = await chatImageSources(context, helper);
    for (const source of sources) {
        const local = localReference(source);
        if (local && options.knownPaths?.has(local.src)) sources.delete(source);
    }
    return saveImages(sources, async source => {
        const header = source.match(inlineImage)?.[0];
        if (header && source.length - header.length > Math.ceil(maxImageBytes / 3) * 4) throw new Error('单张图片超过 20 MiB。');
        const local = localReference(source);
        const response = await fetchImage(local?.src ?? source, { credentials: local ? 'same-origin' : 'omit',
            referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error('无法读取聊天图片。');
        return readImageBytes(response);
    }, options);
}

export function importStarmapFiles(files, options) {
    return saveImages(files, async file => {
        if (file.size > maxImageBytes) throw new Error('单张图片超过 20 MiB。');
        return new Uint8Array(await file.arrayBuffer());
    }, options);
}
