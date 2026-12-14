export const generatedEvent = 'universal-gallery:generated';
export const isStarMapSource = id => id === 'starmap' || id === 'starmap-illust';
export const maxFileBytes = 20 * 1024 * 1024;
const extension = /\.(png|jpe?g|webp|gif)$/i;
const sourceId = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const safePart = part => typeof part === 'string' && part.length > 0 && part.length <= 255
    && part !== '.' && part !== '..' && !/[\\/:\x00-\x1f]/.test(part) && !/[ .]$/.test(part);

export function imagePath(folder, fileName, encode = true) {
    const segments = typeof folder === 'string' && folder ? folder.split('/') : [];
    if (typeof folder !== 'string' || segments.length > 8 || !segments.every(safePart)
        || !safePart(fileName) || !extension.test(fileName) || segments.includes('柏宝绘_画师串')) {
        throw new Error('图片路径无效。');
    }
    const parts = [...segments, fileName];
    return encode ? '/user/images/' + parts.map(encodeURIComponent).join('/') : 'user/images/' + parts.join('/');
}

export function imageReference(path, origin) {
    if (typeof path !== 'string' || path.includes('\\') || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return null;
    try {
        const url = new URL(path, origin);
        if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith('/user/images/')) return null;
        const parts = url.pathname.slice('/user/images/'.length).split('/').map(decodeURIComponent);
        if (!parts.every(safePart)) return null;
        const fileName = parts.pop();
        const folder = parts.join('/');
        return { folder, fileName, src: imagePath(folder, fileName) };
    } catch { return null; }
}

export function normalizeSource(id, label) {
    if (typeof id !== 'string' || !sourceId.test(id) || ['all', 'constructor', 'prototype'].includes(id.toLowerCase())) return null;
    const title = typeof label === 'string' ? label.trim().slice(0, 60) : '';
    return title ? { id: id.toLowerCase(), label: title } : null;
}

export function normalizeImage(input, origin) {
    const source = normalizeSource(input?.source, input?.sourceLabel);
    const reference = imageReference(input?.src, origin);
    if (!source || !reference || !['generated', 'folder', 'manual'].includes(input.kind)) return null;
    return {
        ...reference, source: source.id, sourceLabel: source.label, kind: input.kind,
        role: (typeof input.role === 'string' ? input.role.trim().slice(0, 255) : '') || reference.folder.split('/').at(-1) || '未分配角色',
        chatId: typeof input.chatId === 'string' ? input.chatId.slice(0, 512) : '',
    };
}

export function normalizeGenerated(detail, origin) {
    if (detail?.version !== 1 || !Array.isArray(detail.images) || !detail.images.length || detail.images.length > 100) return [];
    return detail.images.flatMap(image => {
        if (image?.kind !== 'generated-output') return [];
        const record = normalizeImage({
            src: image.src, source: detail.sourceId, sourceLabel: detail.sourceLabel,
            role: image.role ?? detail.role, chatId: image.chatId ?? detail.chatId, kind: 'generated',
        }, origin);
        // StarMap's built-in bridge reads only the archive's current visible images.
        return record && !isStarMapSource(record.source) ? [record] : [];
    });
}

export function normalizedFolder(input) {
    const source = normalizeSource(input?.source, input?.sourceLabel);
    const folder = typeof input?.folder === 'string' ? input.folder.trim() : '';
    if (!source || isStarMapSource(source.id) || source.id === 'manual'
        || (source.id === 'bai' && !/^柏宝绘_[^/]+$/.test(folder)) || !folder || folder.split('/').length > 8
        || !folder.split('/').every(safePart) || folder.split('/').includes('柏宝绘_画师串')) return null;
    const fallbackRole = source.id === 'bai' ? folder.slice('柏宝绘_'.length) : folder.split('/').at(-1);
    return { folder, source: source.id, sourceLabel: source.label,
        role: (typeof input.role === 'string' && input.role.trim().slice(0, 255)) || fallbackRole };
}

export function mergeImages(current, incoming) {
    const ranks = { folder: 0, manual: 1, generated: 2 };
    const byPath = new Map(current.map(image => [image.src, image]));
    let additions = 0;
    for (const image of incoming) {
        const previous = byPath.get(image.src);
        if (!previous) additions++;
        if (!previous || ranks[image.kind] > ranks[previous.kind]) byPath.set(image.src, image);
    }
    return { images: [...byPath.values()], additions };
}
