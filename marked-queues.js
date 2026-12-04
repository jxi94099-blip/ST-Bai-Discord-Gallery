export function marksFor(images, source, role) {
    return images.filter(image => (source === 'all' || image.source === source) && (!role || image.role === role));
}

export function addMarks(queue, images) {
    const existing = new Set(queue.images.map(image => image.src));
    let added = 0;
    for (const image of images) {
        if (existing.has(image.src)) continue;
        existing.add(image.src);
        queue.images.push(image);
        added++;
    }
    return added;
}

export function trackRole(queue, role, source, images) {
    if (queue.rules.some(rule => rule.role === role && rule.source === source)) return false;
    queue.rules.push({ role, source, seen: marksFor(images, source, role).map(image => image.src) });
    return true;
}

export function collectTrackedMarks(queue, images) {
    let changed = false;
    for (const rule of queue.rules) {
        const seen = new Set(rule.seen);
        const fresh = marksFor(images, rule.source, rule.role).filter(image => !seen.has(image.src));
        if (!fresh.length) continue;
        rule.seen.push(...fresh.map(image => image.src));
        addMarks(queue, fresh);
        changed = true;
    }
    return changed;
}

export function clearMarks(queue) {
    collectTrackedMarks(queue, queue.images);
    queue.images = [];
    queue.issue = '';
}

export async function planMarkedBatch(queue, target, delivery, limit, sendRemainder) {
    if (!queue.images.length || (!sendRemainder && queue.images.length < limit)) return { items: [], blocked: 0 };
    const items = queue.images.map(image => ({ image, target }));
    const { uploaded, unverified } = await delivery.findUploaded(items);
    queue.images = queue.images.filter(image => !uploaded.has(image.src));
    const verified = items.filter(({ image }) => !uploaded.has(image.src) && !unverified.has(image.src));
    const batch = verified.length >= limit || sendRemainder ? verified.slice(0, limit) : [];
    return { items: batch, blocked: unverified.size };
}
