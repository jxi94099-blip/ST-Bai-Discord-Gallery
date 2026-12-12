import { sealBackup, openBackup } from './cloud-configuration.js';
import { markedDestination, roleDistributionTarget } from './marked-queues.js';
import { previewFolder } from './role-routing.js';

const targetFields = ['id', 'label', 'folder', 'guildId', 'threadId', 'webhookId', 'roleNames'];
const hookFields = ['id', 'token', 'channelId', 'guildId', 'name', 'alias'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, fields) => isObject(value) && Object.keys(value).every(key => fields.includes(key));
const pick = (value, fields) => Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const snowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const text = (value, max) => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\x00-\x1f]/.test(value);
const invalid = () => Object.assign(new Error('帖子、Webhook 或角色绑定格式有误，未更改本机设置。'), { code: 'backup-invalid' });

// Validate before writing anything. Never spread untrusted objects into live configuration.
function validate(settings, safeName) {
    if (!only(settings, ['theme', 'targets', 'webhooks']) || !['dark', 'light', 'white'].includes(settings.theme)
        || !Array.isArray(settings.targets) || settings.targets.length > 50
        || !isObject(settings.webhooks) || Object.keys(settings.webhooks).length > 250) throw invalid();
    const ids = new Set();
    const folders = new Set();
    const roles = new Set();
    for (const [id, hook] of Object.entries(settings.webhooks)) {
        if (!snowflake(id) || !only(hook, hookFields) || hook.id !== id || !snowflake(hook.channelId) || !snowflake(hook.guildId)
            || typeof hook.token !== 'string' || !/^[\w-]{30,150}$/.test(hook.token)
            || (hook.name !== undefined && !text(hook.name, 100)) || (hook.alias !== undefined && !text(hook.alias, 60))) throw invalid();
    }
    for (const target of settings.targets) {
        if (!only(target, targetFields) || typeof target.id !== 'string' || !/^[\w+/-]{1,128}={0,2}$/.test(target.id)
            || ['__proto__', 'constructor', 'prototype'].includes(target.id) || ids.has(target.id) || !text(target.label, 100)
            || (target.folder !== '' && (!safeName(target.folder) || target.folder === previewFolder || folders.has(target.folder)))
            || !snowflake(target.guildId) || !snowflake(target.threadId)) throw invalid();
        ids.add(target.id);
        if (target.folder) folders.add(target.folder);
        if (target.webhookId !== '') {
            if (!snowflake(target.webhookId)) throw invalid();
            const hook = settings.webhooks[target.webhookId];
            if (!hook || hook.guildId !== target.guildId || hook.channelId === target.threadId) throw invalid();
        }
        if (target.roleNames !== undefined && !Array.isArray(target.roleNames)) throw invalid();
        for (const role of target.roleNames ?? []) {
            if (!text(role, 255) || roles.has(role) || roles.size >= 5000) throw invalid();
            roles.add(role);
        }
    }
    return settings;
}

// Match the dispatcher's actual destination, not just the set of saved posts.
// In particular, reassigning a role can reroute an unpinned image even if every
// target ID is unchanged. A newly resolved (formerly unbound) image also counts.
function wouldReroute(queue, before, after) {
    const changed = (a, b) => a?.id !== b?.id || a?.threadId !== b?.threadId
        || a?.guildId !== b?.guildId || a?.webhookId !== b?.webhookId;
    if (queue.targetId === roleDistributionTarget.id) {
        return queue.images.some(image => changed(markedDestination(before, image), markedDestination(after, image)));
    }
    const selected = target => target.id === queue.targetId && target.threadId === queue.threadId;
    return changed(before.find(selected), after.find(selected));
}

export function createSettingsBackup({ key, storage, themeKey, read, safeName, mode, readQueues, persist, checkAccount }) {
    const savedKey = key + '/settings-backup';
    const snapshot = () => [key, themeKey, savedKey, key + '/sync', key + '/network', key + '/marked-queues', key + '/unsynced-receipts']
        .map(name => [name, storage.getItem(name)]);
    function unchanged(values) {
        if (values.some(([name, value]) => storage.getItem(name) !== value)) {
            throw new Error('本机设置或队列已经变化，请重新操作。');
        }
    }
    function portable() {
        const state = read();
        return validate({
            theme: storage.getItem(themeKey) ?? 'dark',
            targets: state.targets.map(target => pick(target, targetFields)),
            webhooks: Object.fromEntries(Object.entries(state.webhooks).map(([id, hook]) => [id, pick(hook, hookFields)])),
        }, safeName);
    }
    async function exportCurrent(password, save) {
        const before = snapshot();
        const sealed = await sealBackup(portable(), password);
        await checkAccount();
        unchanged(before);
        if (save) {
            try { storage.setItem(savedKey, sealed); }
            catch { throw new Error('本机空间不足或不允许保存，旧备份未被替换。请改用导出文件。'); }
        }
        return sealed;
    }
    function canRestore() {
        if (storage.getItem(key + '/sync')) throw new Error('请先在「功能解锁 → 跨设备同步」暂停此设备同步，以免覆盖云端。');
        if (mode() !== 'browser' || ![null, undefined, 'browser'].includes(storage.getItem(key + '/network'))) {
            throw new Error('导入只改本机配置。请先确认队列情况，并手动切换到浏览器直连。');
        }
        if (readQueues().some(q => q.enabled || q.cleanup?.length)) throw new Error('请先暂停本机自动发送，并等待删图操作完成。');
    }
    return {
        hasSavedBackup: () => Boolean(storage.getItem(savedKey)),
        saveSettingsBackup: password => exportCurrent(password, true),
        exportSettingsBackup: password => exportCurrent(password, false),
        async previewSettingsBackup(text, password) {
            canRestore();
            const before = snapshot();
            if (text === null) {
                text = storage.getItem(savedKey);
                if (!text) throw new Error('本机还没有保存过备份。');
            }
            const result = validate(await openBackup(text, password), safeName);
            await checkAccount();
            unchanged(before);
            const old = read();
            const { targets, webhooks, theme } = result;
            if (readQueues().some(queue => wouldReroute(queue, old.targets, targets))) {
                throw new Error('导入会改变现有队列的投递目标，已取消。请先处理该队列。');
            }
            let applied = false;
            return {
                targets: targets.length, webhooks: Object.keys(webhooks).length,
                roles: targets.reduce((n, t) => n + (t.roleNames?.length ?? 0), 0),
                previousTargets: old.targets.length, previousWebhooks: Object.keys(old.webhooks).length,
                apply: () => persist(async () => {
                    if (applied) throw new Error('这份预览已经使用过，请重新预览。');
                    await checkAccount();
                    canRestore();
                    unchanged(before);
                    const next = { ...old, targets, webhooks };
                    if (old.preferences) next.preferences = { ...old.preferences, theme };
                    const priorTheme = storage.getItem(themeKey);
                    try {
                        // Write the small preference first. The final setItem commits the
                        // whole profile or throws without changing its previous contents.
                        storage.setItem(themeKey, theme);
                        storage.setItem(key, JSON.stringify(next));
                    } catch {
                        if (priorTheme == null) storage.removeItem(themeKey);
                        else storage.setItem(themeKey, priorTheme);
                        throw new Error('浏览器无法写入设置，原有帖子和 Webhook 已保留。');
                    }
                    applied = true;
                }),
            };
        },
    };
}
