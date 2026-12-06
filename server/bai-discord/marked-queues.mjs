import { isStarMapSource } from './intake.mjs';
import { matchingTarget } from './role-routing.mjs';

export function marksFor(images, source, role) {
    return images.filter(image => (source === 'all' || image.source === source || (isStarMapSource(source) && isStarMapSource(image.source))) && (!role || image.role === role));
}

export function addMarks(queue, images) {
    const existing = new Set(queue.images.map(image => image.src));
    let added = 0;
    for (const image of images) {
        if (existing.has(image.src)) continue;
        existing.add(image.src);
        queue.images.push({ ...image });
        added++;
    }
    return added;
}

export function trackRole(queue, role, source, images) {
    if (queue.rules.some(rule => rule.role === role && (rule.source === source || (isStarMapSource(source) && isStarMapSource(rule.source))))) return false;
    queue.rules.push({ role, source, seen: marksFor(images, source, role).map(image => image.src) });
    return true;
}

export function markedScanScope(queues) {
    const rules = queues.flatMap(queue => queue.rules);
    if (rules.some(rule => !rule.role)) return null;
    return new Set([...rules.map(rule => rule.role), ...queues.flatMap(queue => queue.images.map(image => image.folder))]);
}

const ruleKey = rule => JSON.stringify([rule.role, rule.source]);
const deletesAfterSend = (queue, image) => queue.rules.some(rule => rule.deleteAfterSend === true && image.trackedBy?.includes(ruleKey(rule)));
export const clearsReceiptAfterDelete = (queue, image) => queue.rules.some(rule =>
    rule.deleteAfterSend === true && rule.clearReceiptAfterDelete === true && image.trackedBy?.includes(ruleKey(rule)));

export function collectTrackedMarks(queue, images, excluded) {
    let changed = false;
    for (const rule of queue.rules) {
        const seen = new Set(rule.seen);
        const fresh = marksFor(images, rule.source, rule.role).filter(image => !seen.has(image.src) && !excluded?.has(image.src));
        if (!fresh.length) continue;
        const paths = new Set(fresh.map(image => image.src));
        rule.seen.push(...paths);
        addMarks(queue, fresh);
        const key = ruleKey(rule);
        queue.images = queue.images.map(image => paths.has(image.src)
            ? { ...image, trackedBy: [...new Set([...(image.trackedBy ?? []), key])] } : image);
        changed = true;
    }
    return changed;
}

export function rememberSentForCleanup(queue, results) {
    const candidates = new Map((queue.cleanup ?? []).map(image => [image.src, image]));
    for (const result of results) {
        if (result.status !== 'sent' || result.receiptWarning || !deletesAfterSend(queue, result.image)) continue;
        candidates.set(result.image.src, result.image);
    }
    if (candidates.size) queue.cleanup = [...candidates.values()];
}

export function cancelDisabledCleanup(queue) {
    if (queue.cleanup) queue.cleanup = queue.cleanup.filter(image => deletesAfterSend(queue, image));
}

export function removeTrackedRule(queue, removed) {
    const key = ruleKey(removed);
    queue.rules = queue.rules.filter(rule => ruleKey(rule) !== key);
    queue.images = queue.images.map(image => image.trackedBy?.includes(key)
        ? { ...image, trackedBy: image.trackedBy.filter(tracked => tracked !== key) } : image);
    cancelDisabledCleanup(queue);
}

export function readyForCleanup(queue, queues, target) {
    if (!queue.enabled) return [];
    const waiting = new Set(queues.flatMap(item => item.images.map(image => image.src)));
    return (queue.cleanup ?? []).filter(image => deletesAfterSend(queue, image) && !waiting.has(image.src)
        && (queue.targetId !== roleDistributionTarget.id || (target && image.markedRoute?.id === target.id && image.markedRoute?.threadId === target.threadId)));
}

export function forgetCleanup(queues, paths) {
    for (const queue of queues) {
        if (queue.cleanup) queue.cleanup = queue.cleanup.filter(image => !paths.has(image.src));
    }
}

export function excludeMarkedImage(queues, src) {
    for (const queue of queues) {
        const image = queue.images.find(item => item.src === src);
        if (!image) continue;
        for (const rule of queue.rules) {
            if (image.trackedBy?.includes(ruleKey(rule))) rule.seen = rule.seen.filter(path => path !== src);
        }
        queue.images = queue.images.filter(item => item.src !== src);
    }
    forgetCleanup(queues, new Set([src]));
}

export function clearMarks(queue) {
    collectTrackedMarks(queue, queue.images);
    queue.images = [];
    queue.issue = '';
}

export async function planMarkedBatch(queue, target, delivery, limit, sendRemainder, routePaths) {
    const images = routePaths ? queue.images.filter(image => routePaths.has(image.src)) : queue.images;
    if (!images.length || (!sendRemainder && images.length < limit)) return { items: [], blocked: 0 };
    const items = images.map(image => ({ image, target }));
    const { uploaded, unverified } = await delivery.findUploaded(items);
    queue.images = queue.images.filter(image => !uploaded.has(image.src));
    const verified = items.filter(({ image }) => !uploaded.has(image.src) && !unverified.has(image.src));
    const batch = verified.length >= limit || sendRemainder ? verified.slice(0, limit) : [];
    return { items: batch, blocked: unverified.size };
}
export const roleDistributionTarget = Object.freeze({ id: '@auto', threadId: '', label: '按角色分发' });

export function markedDestination(targets, image) {
    if (image.markedRoute) {
        return targets.find(target => target.id === image.markedRoute.id && target.threadId === image.markedRoute.threadId) ?? null;
    }
    return matchingTarget(targets, image.folder, image.source, image.role);
}

export function groupMarkedDestinations(targets, images) {
    const groups = new Map();
    for (const image of images) {
        const target = markedDestination(targets, image);
        if (!groups.has(target)) groups.set(target, []);
        groups.get(target).push(image);
    }
    return groups;
}

export function pinMarkedRoutes(items) {
    for (const { image, target } of items) image.markedRoute = { id: target.id, threadId: target.threadId };
}

export function markedDispatches(queues, targets) {
    return queues.flatMap(queue => {
        if (queue.targetId !== roleDistributionTarget.id) {
            const target = targets.find(item => item.id === queue.targetId && item.threadId === queue.threadId);
            return target ? [{ queue, target }] : [];
        }
        const groups = groupMarkedDestinations(targets, queue.images);
        for (const image of queue.cleanup ?? []) {
            if (!image.markedRoute) continue;
            const target = markedDestination(targets, image);
            if (target && !groups.has(target)) groups.set(target, []);
        }
        groups.delete(null);
        return [...groups].map(([target, images]) => ({ queue, target, routePaths: new Set(images.map(image => image.src)) }));
    });
}
