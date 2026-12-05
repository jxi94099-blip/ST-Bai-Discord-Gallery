import { galleryImagePath } from './browser-delivery.js';

// The compiled StarMap 2.9.8 archive gallery imports this read-only function.
const starMapModule = '/dist/chunk-index-BDQ4Xh2f.js';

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
    if (typeof source !== 'string') return null;
    try {
        if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(source) || source.includes('\\')) return null;
        const origin = globalThis.location?.origin ?? 'http://localhost';
        const url = new URL(source, origin);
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
    readGallery = readInstalledGallery,
    renderedGallery = () => globalThis.document?.querySelectorAll('.stm-gallery-grid .stm-gallery-thumb > img') ?? [],
}) {
    const readIllustrations = await readGallery().catch(() => null);
    // Older or unverified bundles can still provide their own rendered archive list.
    const sources = readIllustrations
        ? [...(context.chat ?? [])].reverse().flatMap(message => readIllustrations(message).map(item => item.imageUrl))
        : Array.from(renderedGallery(), image => image.getAttribute('src'));
    const images = new Map();
    for (const source of sources) {
        const reference = localReference(source);
        if (reference) images.set(reference.src, reference);
    }
    return [...images.values()];
}
