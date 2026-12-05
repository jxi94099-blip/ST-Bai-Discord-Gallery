const filename = 'bai-discord-sync-v1.txt';
const remotePath = `/user/files/${filename}`;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const iterations = 600_000;
const MAX_FILE_LENGTH = 8 * 1024 * 1024;

const random = size => globalThis.crypto.getRandomValues(new Uint8Array(size));
const pack = bytes => {
    let text = '';
    for (let offset = 0; offset < bytes.length; offset += 16_384) text += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
    return btoa(text);
};
const unpack = value => Uint8Array.from(atob(value), letter => letter.charCodeAt(0));

function error(message, code) {
    return Object.assign(new Error(message), { code });
}

async function deriveKey(password, salt, subtle) {
    const secret = encoder.encode(password);
    if (subtle) {
        const material = await subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveBits']);
        return new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, 256));
    }
    const { deriveFallback } = await import('./sync-crypto-fallback.js');
    return deriveFallback(secret, salt, iterations);
}

async function protect(operation, key, iv, aad, bytes, subtle) {
    if (subtle) {
        const material = await subtle.importKey('raw', key, 'AES-GCM', false, [operation]);
        return new Uint8Array(await subtle[operation]({ name: 'AES-GCM', iv, additionalData: aad }, material, bytes));
    }
    const { protectFallback } = await import('./sync-crypto-fallback.js');
    return protectFallback(operation, key, iv, aad, bytes);
}

function documentHeader(record) {
    return encoder.encode(`bai-discord:1:${record.salt}:${record.revision}`);
}

function validRecord(record) {
    return record?.v === 1 && typeof record.salt === 'string' && typeof record.iv === 'string'
        && typeof record.revision === 'string' && typeof record.data === 'string'
        && unpack(record.salt).length === 16 && unpack(record.iv).length === 12 && unpack(record.revision).length === 16
        && record.data.length <= MAX_FILE_LENGTH;
}

export function linkMarkedTargets(marked, targets) {
    const byThread = new Map(targets.map(target => [target.threadId, target]));
    const relink = image => {
        const target = byThread.get(image.markedRoute?.threadId);
        return target ? { ...image, markedRoute: { ...image.markedRoute, id: target.id } } : image;
    };
    return { ...marked, queues: marked.queues.map(queue => ({
        ...queue,
        targetId: byThread.get(queue.threadId)?.id ?? queue.targetId,
        images: queue.images.map(relink),
        ...(queue.cleanup && { cleanup: queue.cleanup.map(relink) }),
    })) };
}

function mergeLocal(remote, local) {
    const threads = new Set(remote.targets.map(target => `${target.guildId}:${target.threadId}`));
    const ids = new Set(remote.targets.map(target => target.id));
    const folders = new Set(remote.targets.map(target => target.folder).filter(Boolean));
    const assignedRoles = new Set(remote.targets.flatMap(target => target.roleNames ?? []));
    const targets = [...remote.targets];
    const webhooks = { ...local.webhooks, ...remote.webhooks };
    for (const target of local.targets) {
        const destination = `${target.guildId}:${target.threadId}`;
        if (threads.has(destination)) continue;
        if (targets.length === 50) throw error('两台设备的目标合计超过 50 个。请先调整本机目标列表，再开启同步。', 'sync-too-many-targets');
        const currentHook = webhooks[target.webhookId];
        const localHook = local.webhooks[target.webhookId];
        if (currentHook?.channelId !== localHook?.channelId || currentHook?.guildId !== localHook?.guildId) {
            throw error('同一个 Webhook 在两台设备上配置了不同频道。请先修改本机配置，再继续同步。', 'sync-hook-conflict');
        }
        const folder = folders.has(target.folder) ? '' : target.folder;
        const id = ids.has(target.id) ? pack(random(16)) : target.id;
        const roleNames = (target.roleNames ?? []).filter(role => !assignedRoles.has(role));
        const merged = { ...target, id, folder };
        if (roleNames.length) merged.roleNames = roleNames;
        else delete merged.roleNames;
        targets.push(merged);
        for (const role of roleNames) assignedRoles.add(role);
        threads.add(destination);
        ids.add(id);
        if (folder) folders.add(folder);
    }
    const receipts = { ...remote.receipts };
    for (const [key, receipt] of Object.entries(local.receipts)) {
        if (receipts[key]?.reviewToken && receipts[key].reviewToken !== receipt.reviewToken) continue;
        if (!receipts[key] || (receipt.messageId && !receipts[key].messageId)) receipts[key] = receipt;
    }
    const merged = { ...remote, targets, webhooks, receipts, pendingPosts: { ...local.pendingPosts, ...remote.pendingPosts } };
    if (local.preferences || remote.preferences) merged.preferences = { ...local.preferences, ...remote.preferences };
    if (local.marked && !remote.marked) merged.marked = linkMarkedTargets(local.marked, targets);
    if (local.deleteProtection && !remote.deleteProtection) merged.deleteProtection = local.deleteProtection;
    return merged;
}

export function createCloudConfiguration({ request, storage, keyPrefix, fetchFile = globalThis.fetch, subtle = globalThis.crypto.subtle }) {
    const connectionKey = `${keyPrefix}/sync`;
    function connection() {
        try {
            const saved = storage.getItem(connectionKey);
            if (!saved) return null;
            const value = JSON.parse(saved);
            const raw = unpack(value.key);
            return raw.length === 32 ? { key: raw, salt: value.salt } : null;
        } catch {
            return null;
        }
    }

    async function fetchRecord(url, timeout) {
        let response;
        let raw;
        try {
            response = await fetchFile(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(timeout) });
            if (response.ok && !(Number(response.headers.get('content-length')) > MAX_FILE_LENGTH)) raw = await response.text();
        } catch (failure) {
            const detail = failure?.name === 'TimeoutError' ? '读取酒馆同步文件超时。' : '暂时无法连接酒馆的同步存储。';
            throw Object.assign(error(detail, 'sync-offline'), { retryable: true });
        }
        if (response.status === 404) return null;
        if (!response.ok) {
            const detail = [401, 403].includes(response.status) ? '请重新登录酒馆。' : '请稍后重新连接同步。';
            throw Object.assign(error(`酒馆未能读取同步文件（HTTP ${response.status}）。${detail}`, 'sync-offline'), {
                retryable: [408, 500, 502, 503, 504].includes(response.status),
            });
        }
        try {
            if (raw === undefined || raw.length > MAX_FILE_LENGTH) throw new Error();
            const data = JSON.parse(raw);
            if (!validRecord(data)) throw new Error();
            return data;
        } catch {
            throw error('酒馆里的同步配置无法读取。请保留本机配置，并检查同步文件。', 'sync-invalid');
        }
    }

    async function fetchVault(fresh = false) {
        const uncachedPath = () => `${remotePath}?bai=${encodeURIComponent(pack(random(8)))}`;
        try {
            return await fetchRecord(fresh ? uncachedPath() : remotePath, 8_000);
        } catch (failure) {
            if (failure.code !== 'sync-invalid' && !failure.retryable) throw failure;
            // Some proxies hold on to the response for the original file URL.
            const record = await fetchRecord(uncachedPath(), 12_000);
            if (!record) throw failure;
            return record;
        }
    }

    async function decrypt(record, key) {
        try {
            const plain = await protect('decrypt', key, unpack(record.iv), documentHeader(record), unpack(record.data), subtle);
            const data = JSON.parse(decoder.decode(plain));
            if (!Array.isArray(data?.targets) || !data.webhooks || !data.receipts) throw new Error();
            return data;
        } catch {
            throw error('无法解锁同步配置，请确认同步口令。', 'sync-password');
        }
    }

    async function upload(state, key, salt, previous) {
        const record = { v: 1, salt, revision: pack(random(16)), iv: pack(random(12)) };
        record.data = pack(await protect('encrypt', key, unpack(record.iv), documentHeader(record), encoder.encode(JSON.stringify(state)), subtle));
        const raw = JSON.stringify(record);
        if (raw.length > MAX_FILE_LENGTH) throw error('同步文件已达到大小上限，请整理配置后重试。', 'sync-too-large');
        const current = await fetchVault();
        if (current?.revision !== previous?.revision) {
            throw error('另一台设备刚更新了配置。请刷新图库，再重试这项操作。', 'sync-conflict');
        }
        try {
            const result = await request('/api/files/upload', {
                method: 'POST', data: { name: filename, data: pack(encoder.encode(raw)) }, signal: AbortSignal.timeout(12_000),
            });
            if (result?.path?.replace(/^\//, '') !== remotePath.slice(1)) throw new Error();
        } catch {
            const confirmed = await fetchVault(true).catch(() => null);
            if (confirmed?.revision !== record.revision) throw error('酒馆未确认本次同步保存，请刷新后核对。', 'sync-offline');
            return record;
        }
        const confirmed = await fetchVault(true);
        if (confirmed?.revision !== record.revision) throw error('另一台设备同时写入了配置，请刷新图库后核对。', 'sync-conflict');
        return record;
    }

    return {
        paired: () => Boolean(connection()),
        async status() {
            const device = connection();
            try {
                const record = await fetchVault();
                return { exists: Boolean(record), connected: Boolean(record && device?.salt === record.salt), paired: Boolean(device) };
            } catch (error) {
                return { issue: error.message, paired: Boolean(device) };
            }
        },
        async connect(password, local, setup) {
            if (typeof password !== 'string' || password.length > 256 || (setup ? password.trim().length < 10 : !password.length)) {
                throw error(setup ? '请输入至少 10 位的同步口令。' : '请输入已设置的同步口令。', 'sync-password');
            }
            const remote = await fetchVault();
            if (setup === Boolean(remote)) throw error('同步状态已在另一台设备变更，请重新打开同步设置。', 'sync-conflict');
            const salt = remote?.salt || pack(random(16));
            const key = await deriveKey(password, unpack(salt), subtle);
            const saved = remote ? await decrypt(remote, key) : null;
            const hasLocalData = local.targets.length || Object.keys(local.webhooks).length
                || Object.keys(local.receipts).length || Object.keys(local.pendingPosts ?? {}).length
                || local.preferences || local.marked;
            const state = saved && hasLocalData ? mergeLocal(saved, local) : saved ?? local;
            if (!saved || JSON.stringify(saved) !== JSON.stringify(state)) await upload(state, key, salt, remote);
            try {
                storage.setItem(connectionKey, JSON.stringify({ salt, key: pack(key) }));
            } catch {
                throw error('云端配置已保存，但浏览器无法记住本机的同步口令。', 'sync-local-storage');
            }
            return state;
        },
        disconnect() {
            storage.removeItem(connectionKey);
        },
        async start() {
            const device = connection();
            if (!device) return null;
            let record = await fetchVault();
            if (!record || device.salt !== record.salt) throw error('本机的同步凭据需要更新，请重新打开「跨设备同步」并解锁。', 'sync-locked');
            const state = await decrypt(record, device.key);
            return {
                state,
                async save(value) {
                    record = await upload(value, device.key, device.salt, record);
                },
            };
        },
    };
}
