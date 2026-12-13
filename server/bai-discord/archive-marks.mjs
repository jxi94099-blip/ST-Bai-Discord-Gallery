import { imagePath, isStarMapSource } from './intake.mjs';
import { markedDestination, marksFor, roleDistributionTarget } from './marked-queues.mjs';

// Bookmarks belong to queue entries, never to every file in an old chat.
// Keep the archive id even for an empty gallery: "hidden in this chat" differs
// from "not visible because the user switched to another chat".
export function archiveView(chatId, images) {
    const byPath = new Map(images.filter(item => item.source === 'starmap' && item.chatId === chatId)
        .map(item => [item.src, item]));
    return { chatId, byPath };
}

function canonical(image) {
    try { return image.src === imagePath(image.folder, image.fileName); }
    catch { return false; }
}

export function inCurrentArchive(image, archive) {
    if (!isStarMapSource(image.source)) return !image.archiveMark;
    if (!canBind(image) || image.chatId !== archive.chatId) return false;
    const current = archive.byPath.get(image.src);
    return Boolean(current && current.folder === image.folder && current.fileName === image.fileName);
}

const canBind = image => image.source === 'starmap' && image.kind === 'generated'
    && typeof image.chatId === 'string' && image.chatId.trim().length > 0 && image.chatId.length <= 512 && canonical(image);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const scope = (image, threadId) => JSON.stringify([image.src, image.chatId, image.role, threadId]);

const thread = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const validHistory = list => list === undefined || (Array.isArray(list) && list.length <= 50 && list.every(thread));

// Only the last component of a genuine, unchanged scope may be changed.
// Never "repair" a changed path, role, chat, original, or pinned attempt.
export function boundArchiveThread(image, mark = image.archiveMark) {
    if (!canBind(image) || !digest(mark?.rawHash) || !validHistory(mark.priorThreads)) return '';
    try {
        const id = JSON.parse(mark.scope)[3];
        return thread(id) && mark.scope === scope(image, id) ? id : '';
    } catch { return ''; }
}

export function changedArchiveRoutes(queue, targets) {
    if (queue?.targetId !== roleDistributionTarget.id || queue.threadId !== '') return [];
    const changes = [];
    for (const image of queue.images) {
        if (image.markedRoute || image.confirmedId || image.archiveConstraint) continue;
        const from = boundArchiveThread(image);
        if (!from) continue;
        const to = markedDestination(targets, image);
        if (to?.id && thread(to.threadId) && to.threadId !== from) changes.push({ image, from, to });
    }
    return changes;
}

export function visibleRouteChanges(queue, targets, archive, excluded) {
    const sent = new Set(queue?.cleanup?.map(item => item.src));
    return changedArchiveRoutes(queue, targets).filter(({ image }) =>
        !image.archiveMark.hidden && !excluded.has(image.src) && !sent.has(image.src)
        && inCurrentArchive(image, archive) && archive.byPath.get(image.src)?.role === image.role);
}

// A confirmation is specific to these images, proofs, queue state and destinations.
// It is never a general "follow the next role default" flag.
export function routeConsent(queue, changes) {
    return { enabled: Boolean(queue.enabled), items: changes.map(({ image, to }) => [
        image.archiveMark.scope, image.archiveMark.rawHash, image.archiveMark.priorThreads ?? [],
        to.id, to.threadId, to.guildId, to.webhookId,
    ]) };
}

export function priorReceiptBlocked(priorThreads, hashes, read) {
    if (!validHistory(priorThreads)) return true;
    return Boolean(priorThreads?.some(id => hashes.some(hash => {
        const row = read(id + ':' + hash);
        return row !== undefined && (!row || row.pending || row.messageId || row.reviewed !== 'new');
    })));
}

// Called only by the queue save path under its receipt lock. All decisions use
// the locked settings, not an earlier dialog or a client's replacement proof.
export async function applyRouteConsent(queues, targets, archive, excluded, consent, inspect) {
    const matches = queues.filter(item => item.targetId === roleDistributionTarget.id);
    if (matches.length !== 1 || !consent) return null;
    const queue = matches[0];
    const changes = visibleRouteChanges(queue, targets, archive, excluded);
    if (!changes.length || JSON.stringify(routeConsent(queue, changes)) !== JSON.stringify(consent)) return null;
    const verified = [];
    let receipts = 0;
    for (const change of changes) {
        const {image, from, to} = change;
        const priorThreads = [...new Set([...(image.archiveMark.priorThreads ?? []), from])].filter(id => id !== to.threadId);
        if (!validHistory(priorThreads)) continue;
        const check = await inspect(image, to, priorThreads);
        if (!check || check.unreadable || check.rawHash !== image.archiveMark.rawHash) continue;
        if (check.pending || check.uploaded || check.blocked) { receipts++; continue; }
        verified.push({image, mark:{...image.archiveMark, scope:scope(image, to.threadId), priorThreads}});
    }
    if (archive.isCurrent && !archive.isCurrent()) return null;
    for (const {image, mark} of verified) image.archiveMark = mark;
    if (verified.length) {
        queue.enabled = true;
        queue.issue = '';
    }
    return { moved: verified.length, receipts, unavailable: changes.length - verified.length - receipts };
}

export function archiveEligible(image, archive, target, supportsCarry = true) {
    if (image.archiveConstraint || !validHistory(image.archiveMark?.priorThreads)) return false;
    if (!isStarMapSource(image.source)) return !image.archiveMark;
    const visible = inCurrentArchive(image, archive);
    const mark = image.archiveMark;
    // An older relay cannot enforce the attachment check. Stay within its
    // current gallery and never interpret a missing chat id as a wildcard.
    if (!mark && !supportsCarry) return visible;
    if (!canBind(image) || !supportsCarry || !mark || mark.hidden || !digest(mark.rawHash)
        || !target?.threadId || mark.scope !== scope(image, target.threadId)) return false;
    return visible || Boolean(archive.chatId && image.chatId !== archive.chatId);
}

// Persist the first view per rule and chat. Later sessions and other tabs
// may discover genuinely new pictures. This must never add a tracking tag to
// an existing manual mark: that would opt it into automatic cleanup.
export function baselineArchive(queues, archive) {
    if (!archive.chatId) return false;
    let changed = false;
    for (const queue of queues) {
        for (const rule of queue.rules ?? []) {
            if (rule.source !== 'all' && !isStarMapSource(rule.source)) continue;
            const known = Array.isArray(rule.archiveIds) ? rule.archiveIds : [];
            if (known.includes(archive.chatId)) continue;
            const images = marksFor([...archive.byPath.values()], rule.source, rule.role);
            rule.seen = [...new Set([...rule.seen, ...images.map(image => image.src)])];
            rule.archiveIds = [...known.slice(-255), archive.chatId];
            changed = true;
        }
    }
    return changed;
}

export function updateArchiveVisibility(queues, archive) {
    let changed = false;
    if (!archive.chatId) return false;
    for (const queue of queues) {
        for (const image of queue.images) {
            if (!image?.archiveMark || image.chatId !== archive.chatId || !canBind(image)) continue;
            const hidden = !inCurrentArchive(image, archive);
            if (Boolean(image.archiveMark.hidden) === hidden) continue;
            image.archiveMark.hidden = hidden;
            changed = true;
        }
    }
    return changed;
}

export async function bindArchiveMarks(queues, archive, targets, excluded, hashOriginal, signal) {
    if (!archive.chatId || !archive.byPath.size) return false;
    const pending = new Map();
    for (const queue of queues) {
        for (const image of queue.images) {
            if (!image || image.archiveMark || !canBind(image) || excluded.has(image.src)
                || !inCurrentArchive(image, archive)) continue;
            const target = queue.targetId === roleDistributionTarget.id ? markedDestination(targets, image) : queue;
            if (!target?.threadId) continue;
            // Browser → relay transfers are constraints, not trusted proofs.
            // Verify the exact original in its chat; never sign a replacement
            // file or silently rebind the mark to today's post.
            const prior = image.archiveConstraint;
            const threadId = prior ? boundArchiveThread(image, prior) : target.threadId;
            if (!threadId || (prior && archive.byPath.get(image.src)?.role !== image.role)) continue;
            if (!pending.has(image.src)) pending.set(image.src, []);
            pending.get(image.src).push({ image, threadId, prior });
        }
    }
    const groups = [...pending.values()];
    const bindings = [];
    const stale = () => archive.isCurrent && !archive.isCurrent();
    for (let i = 0; i < groups.length; i += 3) {
        signal?.throwIfAborted();
        if (stale()) return false;
        await Promise.all(groups.slice(i, i + 3).map(async group => {
            let rawHash;
            try { rawHash = await hashOriginal(group[0].image, signal); }
            catch { return; } // Leave unreadable originals marked but ineligible.
            if (!digest(rawHash)) return;
            for (const { image, threadId, prior } of group) {
                if (prior && prior.rawHash !== rawHash) continue;
                bindings.push({ image, mark: { scope: scope(image, threadId), rawHash,
                    ...(prior?.priorThreads && { priorThreads: prior.priorThreads }) } });
            }
        }));
    }
    signal?.throwIfAborted();
    // No partial proof may survive a switch or swipe during a slow read.
    if (stale()) return false;
    for (const { image, mark } of bindings) {
        image.archiveMark = mark;
        delete image.archiveConstraint;
    }
    return bindings.length > 0;
}
