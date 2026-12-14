import { galleryImagePath } from './browser-delivery.js';

// The compiled StarMap 2.9.8 archive gallery imports this read-only function.
const starMapModule = '/dist/chunk-index-BDQ4Xh2f.js';
export const starMapImageEvent = 'universal-gallery:generated';

export function starMapChatIdentity(context) {
    return context.getCurrentChatId?.() ?? context.chatId ?? context.chat;
}

export function isSameStarMapChat(first, second) {
    return Boolean(first && second && first.characterId === second.characterId && first.groupId === second.groupId
        && starMapChatIdentity(first) === starMapChatIdentity(second));
}

export function starMapReadNotice(status) {
    if (!status?.available) return '星港画廊接口尚未读取到。请确认启用了星港 3.0.0，或先打开旧星航仪的「本存档画廊」。';
    if (!status.local) return '当前存档没有可收录的酒馆原图。请在星绘的「本存档画廊」确认这张图已保存到酒馆。';
    return '';
}

export const isStarPortNotice = detail => detail?.version === 1 && detail.sourceId === 'starmap-illust'
    && Array.isArray(detail.images) && detail.images.some(image => image?.kind === 'generated-output');

async function readInstalledGallery(resources = globalThis.performance?.getEntriesByType('resource') ?? []) {
    const origin = globalThis.location?.origin;
    for (const resource of resources) {
        const url = new URL(resource.name, origin);
        if (url.origin !== origin || !url.pathname.includes('/third-party/') || !url.pathname.endsWith(starMapModule)) continue;
        const { bu: readIllustrations } = await import(url.href);
        if (typeof readIllustrations === 'function') return readIllustrations;
    }
    return null;
}

function localReference(source) {
    if (typeof source !== 'string' || !source.trim()) return null;
    source = source.trim();
    try {
        if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(source) || source.includes('\\')) return null;
        const origin = globalThis.location?.origin ?? 'http://localhost';
        const url = new URL(source, origin + '/');
        if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith('/user/images/')) return null;
        const parts = url.pathname.slice('/user/images/'.length).split('/').map(decodeURIComponent);
        if (parts.some(part => !part || /[\\/]/.test(part))) return null;
        const fileName = parts.pop();
        const folder = parts.join('/');
        const src = galleryImagePath(folder, fileName);
        return { folder, fileName, src };
    } catch {
        return null;
    }
}

export async function starmapChatGallery({
    context,
    onRead,
    bridge = globalThis.STStarMap,
    readGallery = readInstalledGallery,
    renderedGallery = () => globalThis.document?.querySelectorAll('.stm-gallery-grid .stm-gallery-thumb > img') ?? [],
}) {


    let sources;
    if (typeof bridge?.getChatGalleryImages === 'function') {
        try {
            const result = bridge.getChatGalleryImages();
            const archive = Array.isArray(result) ? result : await result;
            if (Array.isArray(archive)) sources = [...archive].reverse();
        } catch { /* Try the public per-message reader or an older installed gallery. */ }
    }
    if (!sources) {
        const readIllustrations = typeof bridge?.readMessageIllustrations === 'function'
            ? message => bridge.readMessageIllustrations(message) : await readGallery().catch(() => null);
        if (readIllustrations) {
            sources = [...(context.chat ?? [])].reverse().flatMap(message => {
                try {
                    const items = readIllustrations(message);
                    return Array.isArray(items) ? items : [];
                } catch { return []; }
            });
        } else {
            const rendered = Array.from(renderedGallery());
            if (rendered.length) sources = rendered.map(image => image.getAttribute('src'));
        }
    }

    const images = new Map();
    for (const source of sources ?? []) {
        const reference = typeof source === 'string' ? localReference(source)
            : localReference(source?.src) ?? localReference(source?.imageUrl);
        if (reference) images.set(reference.src, reference);
    }
    onRead?.({ available: Array.isArray(sources), returned: sources?.length ?? 0, local: images.size });
    return [...images.values()];
}
