import { maxBackupBytes } from './cloud-configuration.js';
import { connectBrowserDelivery, galleryImagePath, galleryThemeKey, maxShareImages, unboundWebhook } from './browser-delivery.js';
import { attachedRole, explicitRoleTarget, galleryRoles, gallerySource, isBaiFolder, matchingRole, matchingRoleTarget, matchingTarget, roleName } from './role-routing.js';
import { createIntake } from './intake-browser.js';
import { mergeImages } from './intake.js';
import { changedArchiveRoutes, visibleRouteChanges, routeConsent, archiveEligible, archiveView, baselineArchive, bindArchiveMarks, inCurrentArchive, updateArchiveVisibility } from './archive-marks.js';
import { isSameStarMapChat, isStarPortNotice, starMapImageEvent, starMapChatIdentity, starMapReadNotice, starmapChatGallery } from './starmap-gallery.js';
import { openQQSharePage } from './qq-share-bridge.js';
import { imageSourceLabel, installedImageSourceOptions } from './image-sources.js';
import { addMarks, cancelDisabledCleanup, clearMarks, clearsReceiptAfterDelete, collectTrackedMarks, excludeMarkedImage, forgetCleanup, groupMarkedDestinations, markedDestination, markedDispatches, marksFor, pinMarkedRoutes, planMarkedBatch, readyForCleanup, rememberSentForCleanup, removeTrackedRule, roleDistributionTarget, trackRole } from './marked-queues.js';

const legacyApi = '/api/plugins/bai-discord';
const pageSize = 36;
const maxAttachments = 10;
const autoTarget = roleDistributionTarget.id;
const allTrackedRoles = '@all-roles';
const threadLink = target => `https://discord.com/channels/${target.guildId}/${target.threadId}`;
const forumLink = hook => `https://discord.com/channels/${hook.guildId}/${hook.channelId}`;
const hookLabel = hook => `${hook.alias || hook.name} · 频道 …${hook.channelId.slice(-5)}${hook.id.startsWith('legacy:') ? ' · 旧设置' : ''}`;

function currentChatRole() {
    const context = globalThis.SillyTavern.getContext();
    if (context.groupId) return '';
    const name = globalThis.TavernHelper?.getCurrentCharacterName?.();
    // The standalone extension also runs in installations without Tavern Helper.
    return name ?? context.characters?.[context.characterId]?.name ?? '';
}

async function request(path, { method = 'GET', data, signal, redirect = 'follow', syncAccount } = {}) {
    const headers = new Headers(globalThis.SillyTavern.getContext().getRequestHeaders());
    if (syncAccount) headers.set('X-Bai-Sync-Account', encodeURIComponent(syncAccount));
    const response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect,
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: signal ?? AbortSignal.timeout(65_000),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body !== null) return body;
    const message = body?.error ?? `酒馆请求失败（HTTP ${response.status}）。`;
    throw Object.assign(new Error(message), { code: body?.code, status: response.status });
}

// Keep destinations from a previously configured 1.x installation available after updating.
async function openDelivery() {
    const browser = await connectBrowserDelivery(request);
    const getSettings = signal => request(`${legacyApi}/settings`, { signal });
    let previous = await getSettings(AbortSignal.timeout(2_000)).catch(() => null);
    if (!Array.isArray(previous?.targets) || !previous.targets.length || !Array.isArray(previous.webhooks)) return browser;
    const prefix = 'legacy:';
    const isLegacy = id => id?.startsWith(prefix);
    const unwrap = id => isLegacy(id) ? id.slice(prefix.length) : id;
    const combined = async (settings, selectedId) => {
        settings ??= await browser.getSettings();
        if (browser.getNetworkMode() === 'managed') return settings;
        return {
            ...settings,
            selectedId: selectedId ?? settings.selectedId,
            targets: [...settings.targets, ...previous.targets.map(target => ({ ...target, id: prefix + target.id, webhookId: prefix + target.webhookId }))],
            webhooks: [...settings.webhooks, ...previous.webhooks.map(hook => ({ ...hook, id: prefix + hook.id }))],
        };
    };
    const saveLegacy = async (path, options) => {
        previous = await request(legacyApi + path, options);
        return combined(undefined, previous.selectedId ? prefix + previous.selectedId : undefined);
    };
    return {
        ...browser,
        async getSettings() {
            if (browser.getNetworkMode() === 'managed') return browser.getSettings();
            previous = await getSettings(AbortSignal.timeout(2_000)).catch(() => previous);
            return combined();
        },
        async saveTarget(data) {
            if (!isLegacy(data.id) && !isLegacy(data.webhookId)) return combined(await browser.saveTarget(data));
            return saveLegacy('/targets', { method: 'POST', data: { ...data, id: unwrap(data.id), webhookId: unwrap(data.webhookId) } });
        },
        async deleteTarget(id) {
            return isLegacy(id) ? saveLegacy(`/targets/${encodeURIComponent(unwrap(id))}`, { method: 'DELETE' }) : combined(await browser.deleteTarget(id));
        },
        async saveWebhook(data) { return combined(await browser.saveWebhook(data)); },
        async setRoleTarget(data) { return combined(await browser.setRoleTarget(data)); },
        async deleteWebhook(id) { return combined(await browser.deleteWebhook(id)); },
        async importTargets(data) { return combined(await browser.importTargets(data)); },
        async createPost(data) { return combined(await browser.createPost(data)); },
        async connectSync(data) { return combined(await browser.connectSync(data)); },
        async disconnectSync() { return combined(await browser.disconnectSync()); },
        async resetLocalData() { return combined(await browser.resetLocalData()); },
        async findUploaded(items, includeKeys, options) {
            const eligible = items.filter(item => !isLegacy(item.target?.id));
            const legacy = items.filter(item => isLegacy(item.target?.id));
            const result = await browser.findUploaded(eligible, includeKeys, options);
            if (options?.pendingOnly) {
                for (let offset = 0; offset < legacy.length; offset += 40) {
                    const page = legacy.slice(offset, offset + 40);
                    const images = page.map(({ image, target }) => ({ folder: image.folder, fileName: image.fileName, targetId: unwrap(target.id) }));
                    const checked = await request(legacyApi + '/check', {
                        method: 'POST', data: { images, pendingOnly: true }, signal: AbortSignal.timeout(15_000),
                    }).catch(() => null);
                    checked?.results?.forEach((status, index) => {
                        if (status === 'pending') result.pending.add(page[index].image.src);
                    });
                }
            }
            for (const { image } of legacy) result.unverified.add(image.src);
            return { ...result, unavailable: (result.unavailable ?? 0) + legacy.length };
        },
        send: data => isLegacy(data.targetId) ? request(`${legacyApi}/send`, { method: 'POST', data: { ...data, targetId: unwrap(data.targetId) } }) : browser.send(data),
        sendBatch: data => isLegacy(data.targetId) ? request(`${legacyApi}/send-batch`, { method: 'POST', data: { ...data, targetId: unwrap(data.targetId) } }) : browser.sendBatch(data),
    };
}

function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

function link(label, href) {
    const element = make('a', '', label);
    element.href = href;
    element.target = '_blank';
    element.rel = 'noopener noreferrer';
    return element;
}

function icon(name) {
    const element = make('i', `fa-solid fa-${name}`);
    element.setAttribute('aria-hidden', 'true');
    return element;
}

function setOptions(select, options, value) {
    select.replaceChildren(...options.map(([key, title]) => new Option(title, key)));
    if (options.some(([key]) => key === value)) select.value = value;
}

function createDropdown(container) {
    const select = container.querySelector('select');
    const details = container.querySelector('details');
    const summary = details.querySelector('summary');
    const choice = summary.querySelector('[data-role-choice]');
    const search = details.querySelector('input');
    const panel = details.querySelector('.bd-role-options');
    const list = details.querySelector('.bd-role-list');
    let disabled = false;
    let focusOnOpen;
    const blocked = () => disabled || select.disabled || ![...select.options].some(option => !option.disabled);
    const focusable = () => [...list.querySelectorAll('button:not(:disabled)')];
    const scrollArea = container.closest('.bd-gallery, .bd-delivery, .bd-modal');
    function positionMenu() {
        if (!details.open || !scrollArea) return;
        const control = summary.getBoundingClientRect();
        const area = scrollArea.getBoundingClientRect();
        const viewport = globalThis.visualViewport;
        const visibleTop = viewport?.offsetTop ?? 0;
        const visibleBottom = visibleTop + (viewport?.height ?? document.documentElement.clientHeight);
        const above = control.top - Math.max(area.top, visibleTop) - 6;
        const below = Math.min(area.bottom, visibleBottom) - control.bottom - 6;
        const desired = 20 + Math.min(list.scrollHeight, 218) + (search?.offsetHeight ?? 0);
        const upwards = desired > below && above > below;
        details.dataset.direction = upwards ? 'up' : 'down';
        panel.style.maxHeight = `${Math.max(92, upwards ? above : below)}px`;
    }
    function render() {
        const query = search?.value.trim().toLowerCase() ?? '';
        const fragment = document.createDocumentFragment();
        const matches = [...select.options].filter(option => !option.value || option.text.toLowerCase().includes(query));
        for (const option of matches) {
            const button = make('button', 'bd-button bd-subtle', option.text);
            button.type = 'button';
            button.disabled = option.disabled;
            button.setAttribute('aria-pressed', String(option.selected));
            button.addEventListener('click', () => {
                if (blocked()) return;
                const previous = select.selectedIndex;
                select.selectedIndex = option.index;
                details.open = false;
                summary.focus();
                if (select.selectedIndex !== previous) select.dispatchEvent(new Event('change', { bubbles: true }));
            });
            fragment.append(button);
        }
        if (query && !matches.some(option => option.value)) fragment.append(make('p', 'bd-muted', '没有匹配的角色'));
        list.replaceChildren(fragment);
        positionMenu();
    }
    function sync() {
        choice.textContent = select.selectedOptions[0]?.textContent || '暂无可选项';
        summary.setAttribute('aria-disabled', String(blocked()));
        if (blocked()) details.open = false;
        if (details.open) render();
    }
    function focusOption(direction) {
        const buttons = focusable();
        (direction === 'ArrowUp' ? buttons.at(-1) : search ?? buttons[0])?.focus();
    }
    summary.addEventListener('click', event => { if (blocked()) event.preventDefault(); });
    summary.addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp'].includes(event.key) || blocked()) return;
        event.preventDefault();
        if (details.open) focusOption(event.key);
        else {
            focusOnOpen = event.key;
            details.open = true;
        }
    });
    details.addEventListener('toggle', () => {
        if (details.open) {
            if (search) search.value = '';
            render();
            if (focusOnOpen) focusOption(focusOnOpen);
        }
        focusOnOpen = undefined;
    });
    details.addEventListener('keydown', event => {
        if (event.key === 'Escape' && details.open) {
            event.preventDefault();
            event.stopPropagation();
            details.open = false;
            summary.focus();
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            const buttons = focusable();
            const index = buttons.indexOf(event.target);
            if (event.target === search || index >= 0) {
                if (event.target === search && ['Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const next = { Home: 0, End: buttons.length - 1, ArrowDown: index + 1, ArrowUp: index - 1 }[event.key];
                (next < 0 && search ? search : buttons[Math.max(0, Math.min(next, buttons.length - 1))])?.focus();
            }
        }
    });
    search?.addEventListener('input', render);
    search?.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        const buttons = focusable();
        (search.value.trim() ? buttons[1] : buttons[0])?.click();
    });
    container.addEventListener('keydown', event => {
        if (event.key !== 'Tab') return;
        setTimeout(() => {
            if (!container.contains(document.activeElement)) details.open = false;
        }, 0);
    });
    scrollArea?.addEventListener('scroll', positionMenu, { passive: true });
    globalThis.addEventListener?.('resize', positionMenu);
    globalThis.visualViewport?.addEventListener('resize', positionMenu);
    select.addEventListener('change', sync);
    select.form?.addEventListener('reset', () => queueMicrotask(sync));
    select.addEventListener('invalid', event => {
        event.preventDefault();
        if (blocked()) return;
        summary.focus();
        details.open = true;
    });
    const observer = new MutationObserver(sync);
    observer.observe(select, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'selected'] });
    sync();
    return {
        sync,
        setDisabled(value) {
            disabled = value;
            sync();
        },
    };
}

function enhanceDropdowns(root) {
    const pickers = new Map();
    for (const [index, select] of [...root.querySelectorAll('select:not([hidden])')].entries()) {
        const label = select.parentElement;
        const field = make('div');
        for (const attribute of label.attributes) field.setAttribute(attribute.name, attribute.value);
        const caption = make('span');
        caption.id = `bd-dropdown-label-${index}`;
        const choice = make('span');
        choice.id = `bd-dropdown-choice-${index}`;
        choice.dataset.roleChoice = '';
        for (const node of [...label.childNodes]) if (node !== select) caption.append(node);
        const container = make('div', 'bd-role-picker bd-role-picker-form bd-plain-picker');
        const details = make('details');
        const summary = make('summary', 'bd-button bd-subtle');
        summary.setAttribute('aria-labelledby', `${caption.id} ${choice.id}`);
        const description = select.getAttribute('aria-describedby');
        if (description) summary.setAttribute('aria-describedby', description);
        summary.append(choice, icon('chevron-down'));
        const options = make('div', 'bd-role-options');
        options.append(make('div', 'bd-role-list'));
        details.append(summary, options);
        select.hidden = true;
        container.append(select, details);
        field.append(caption, container);
        label.replaceWith(field);
        pickers.set(select, createDropdown(container));
    }
    return pickers;
}

function showMessage(element, message = '', tone = '') {
    element.textContent = message;
    element.dataset.tone = tone;
    element.hidden = !message;
}

const isSyncError = error => typeof error?.code === 'string' && error.code.startsWith('sync-');

function niceError(error) {
    if (error.name === 'QuotaExceededError') return '浏览器本机存储空间不足，未能保存。请先整理空间后重试。';
    if (error.name === 'TimeoutError' || error instanceof TypeError) return '网络请求未完成，请检查酒馆连接后重试。';
    return error.message;
}

async function fetchGallery(onlyRoles, signal) {
    // TavernHelper exposes chat data but has no user-image listing interface.
    const timeout = ms => signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal ?? AbortSignal.timeout(ms);
    const folders = await request('/api/images/folders', { method: 'POST', data: {}, signal: timeout(65_000) });
    if (!Array.isArray(folders)) throw new Error('酒馆返回了无法读取的图库目录。');
    const roleFolders = folders.filter(folder => isBaiFolder(folder)
        && (!onlyRoles || onlyRoles.has(folder) || onlyRoles.has(roleName(folder))))
        .sort((first, second) => first.localeCompare(second, 'zh-CN'));
    const images = [];
    let failed = 0;
    for (let offset = 0; offset < roleFolders.length; offset += 5) {
        if (signal?.aborted) throw signal.reason;
        const batch = roleFolders.slice(offset, offset + 5);
        const entries = await Promise.allSettled(batch.map(folder => request('/api/images/list', {
            method: 'POST', data: { folder, sortField: 'date', sortOrder: 'desc' }, signal: timeout(65_000),
        })));
        entries.forEach((entry, index) => {
            if (entry.status !== 'fulfilled' || !Array.isArray(entry.value)) {
                failed++;
                return;
            }
            const folder = batch[index];
            for (const fileName of entry.value) {
                if (typeof fileName !== 'string' || !/\.(png|jpe?g|webp|gif)$/i.test(fileName)) continue;
                const source = gallerySource(folder, fileName);
                if (source !== 'bai') continue;
                let src;
                try {
                    src = galleryImagePath(folder, fileName);
                } catch {
                    continue;
                }
                images.push({ folder, fileName, src, source, role: roleName(folder, source) });
            }
        });
    }
    return { images, failed };
}

function groupItems(items, keyFor) {
    const destinations = new Map();
    for (const item of items) {
        const key = keyFor(item);
        if (!destinations.has(key)) destinations.set(key, []);
        destinations.get(key).push(item);
    }
    return destinations;
}

function makeBatches(items, together, retry, stripMetadata) {
    if (!together) return items.map(item => [item]);
    const batches = [];
    const groups = groupItems(items, ({ target, stripMetadata: previous, resendUploaded }) =>
        JSON.stringify([target.id, target.threadId, retry ? (previous ?? stripMetadata) : stripMetadata, resendUploaded]));
    for (const group of groups.values()) {
        for (let start = 0; start < group.length; start += maxAttachments) {
            batches.push(group.slice(start, start + maxAttachments));
        }
    }
    return batches;
}

export async function mount() {
    const template = await fetch(new URL('./panel.html', import.meta.url), { cache: 'no-store' });
    if (!template.ok) throw new Error('无法加载图库投递界面。');
    const container = make('div', 'bd-container');
    container.innerHTML = await template.text();
    document.body.append(container);
    const dropdownPickers = enhanceDropdowns(container);
    for (const checkbox of container.querySelectorAll('.bd-privacy input[type="checkbox"]')) {
        checkbox.classList.add('bd-checkbox');
        const mark = make('span', 'bd-checkmark');
        mark.setAttribute('aria-hidden', 'true');
        checkbox.after(mark);
    }

    const main = container.querySelector('.bd-main');
    const dialogs = Object.fromEntries([...container.querySelectorAll('[data-dialog]')].map(node => [node.dataset.dialog, node]));
    const refs = Object.fromEntries([...container.querySelectorAll('[data-ref]')].map(node => [node.dataset.ref, node]));
    const actions = Object.fromEntries([...container.querySelectorAll('[data-action]')].map(node => [node.dataset.action, node]));
    const themeMenu = container.querySelector('.bd-theme-menu');
    const themeChoices = [...themeMenu.querySelectorAll('[data-theme-choice]')];
    const applyTheme = theme => {
        container.dataset.theme = theme;
        for (const choice of themeChoices) choice.setAttribute('aria-pressed', String(choice.dataset.themeChoice === theme));
    };
    let storedTheme;
    try { storedTheme = globalThis.localStorage.getItem(galleryThemeKey); } catch { /* Keep the current theme usable in this session. */ }
    applyTheme(themeChoices.some(choice => choice.dataset.themeChoice === storedTheme) ? storedTheme : 'dark');
    for (const choice of themeChoices) {
        choice.addEventListener('click', async () => {
            const theme = choice.dataset.themeChoice;
            themeMenu.open = false;
            themeMenu.querySelector('summary').focus();
            try {
                const connection = await connectedDelivery();
                await connection.setGalleryTheme(theme);
                applyTheme(theme);
            } catch (error) {
                showMessage(refs.notice, niceError(error), 'warning');
            }
        });
    }
    const dropdowns = [...container.querySelectorAll('.bd-select-menu, .bd-role-picker details')];
    container.addEventListener('click', event => {
        for (const dropdown of dropdowns) {
            if (dropdown.open && dropdown.closest('dialog') === event.target.closest('dialog') && !dropdown.contains(event.target)) dropdown.open = false;
        }
    });
    for (const dropdown of container.querySelectorAll('.bd-select-menu')) {
        dropdown.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !dropdown.open) return;
            event.preventDefault();
            event.stopPropagation();
            dropdown.open = false;
            dropdown.querySelector('summary').focus();
        });
    }
    const state = {
        groups: new Map(), images: [], targets: [], webhooks: [], selected: new Map(), limit: pageSize, loading: false,
        sending: false, automaticSend: false, checking: '', pruning: false, anchor: '', editing: '', results: [], galleryIssue: '', settingsIssue: '', draft: null, deleteDraft: null,
        marked: [], markedSyncIssue: '', queueBusy: false,
    };
    const fields = refs.targetForm.elements;
    const hookFields = refs.webhookForm.elements;
    const importFields = refs.importForm.elements;
    const newPostFields = refs.newPostForm.elements;
    const syncFields = refs.syncForm.elements;
    const markedFields = refs.markedForm.elements;
    const roleDefaultFields = refs.roleDefaultForm.elements;
    const galleryRolePicker = createDropdown(refs.galleryRolePicker);
    const targetRolePicker = createDropdown(refs.targetRolePicker);
    const markedRolePicker = createDropdown(refs.markedRolePicker);
    const defaultRolePicker = createDropdown(refs.defaultRolePicker);
    let delivery;
    let deliveryConnection;
    let settingsRequest;
    let starMapStatus;
    let archiveChatId = '';
    let archiveEpoch = 0;
    const observedArchives = new Map();
    let archiveReading = false;
    function currentArchive() {
        const view = archiveView(archiveChatId, archiveImages);
        const epoch = archiveEpoch;
        view.isCurrent = () => {
            if (!view.chatId || !starMapStatus?.available || archiveReading
                || epoch !== archiveEpoch) return false;
            const context = globalThis.SillyTavern.getContext();
            const chat = starMapChatIdentity(context);
            return (typeof chat === 'string' || typeof chat === 'number')
                && view.chatId === JSON.stringify([context.groupId || '', context.characterId ?? '', chat]);
        };
        if (!view.isCurrent()) {
            view.chatId = '';
            view.byPath.clear();
        }
        return view;
    }

    // Remember same-chat removals even if the gallery is open, the queue is
    // paused or a send is busy. These observations never enqueue new images.
    async function flushArchiveVisibility(queues, save) {
        const pending = [...observedArchives.values()];
        let changed = false;
        for (const archive of pending) {
            if (baselineArchive(queues, archive.initial)) changed = true;
            if (updateArchiveVisibility(queues, archive)) changed = true;
        }
        if (changed) await save(queues);
        for (const archive of pending) {
            if (observedArchives.get(archive.chatId) === archive) observedArchives.delete(archive.chatId);
        }
    }
    let backgroundQueue;
    let backgroundDone;
    let previewImages = [];
    let previewIndex = -1;
    let previewExclusions = new Set();
    let previewProtected = new Set();
    let swipeStart;
    let manualPostTitle = '';
    let refreshAfterQueue = false;
    let qqShareImages = [];
    let qqShareFiles = [];
    let qqSharing = false;
    let qqShareHandoff;
    let pendingRows = [];
    let tileImages = [];
    let badgeScope = '';
    let badgeTimer;
    let badgeRevision = 0;
    let intake;
    let archiveImages = [];
    let legacyImages = [];
    let loadedLegacy = false;
    let sourceOptions = [];
    let queueTimer;
    let queueWakePending = false;
    let archiveRevision = 0;
    let renderedStarMapContext;

    let updatingPending = false;

    async function connectedDelivery() {
        if (delivery) return delivery;
        deliveryConnection ??= openDelivery().then(connection => { delivery = connection; return connection; }).finally(() => { deliveryConnection = undefined; });
        return deliveryConnection;
    }


    function updateSourceOptions() {
        const published = intake?.state().images ?? [];
        state.images = mergeImages(mergeImages(legacyImages, archiveImages).images, published).images;
        const options = new Map(sourceOptions);
        if (starMapStatus?.available) options.set('starmap', imageSourceLabel('starmap'));
        for (const image of [...archiveImages, ...published]) if (image.sourceLabel) options.set(image.source, imageSourceLabel(image.source, image.sourceLabel));
        for (const folder of intake?.state().folders ?? []) options.set(folder.source, imageSourceLabel(folder.source, folder.sourceLabel));
        setOptions(refs.source, [['all', '全部图片'], ...options], refs.source.value);
        setOptions(markedFields.source, [['all', '全部来源'], ...options], markedFields.source.value);
    }

    function redrawIntake() {
        updateSourceOptions();
        if (main.open && !state.loading) {
            updateRoleOptions();
            renderGallery();
            renderSelection();
        }
        if (dialogs.intake.open) renderIntake();
    }

    function intakeError(error) {
        showMessage(dialogs.intake.open ? refs.intakeStatus : refs.notice, niceError(error), 'warning');
    }

    async function prepareIntake() {
        const connection = await connectedDelivery();
        if (!intake) {
            intake = createIntake({
                request, account: connection.getAccountId(), onError: intakeError,
                onChange: ({ available }) => {
                    redrawIntake();
                    if (available && connection.getNetworkMode() !== 'browser') {
                        void connection.refreshRuntime().then(() => {
                            state.marked = readMarkedQueues();
                            if (!state.queueBusy && dialogs.marked.open) renderMarkedForm();
                        }).catch(() => {});
                    }
                    kickQueue();
                },
            });
            await intake.read().catch(intakeError);
        }
        return intake;
    }

    function kickQueue() {
        // Coalesce bursts without postponing a ready batch indefinitely.
        if (queueTimer !== undefined) return;
        queueTimer = setTimeout(() => {
            queueTimer = undefined;
            if (backgroundQueue) queueWakePending = true;
            else void processMarkedQueues();
        }, 350);
    }

    async function updateArchive() {
        const context = globalThis.SillyTavern.getContext();
        const revision = ++archiveRevision;
        archiveReading = true;
        const chat = starMapChatIdentity(context);
        const hasId = typeof chat === 'string' || typeof chat === 'number';
        const chatId = hasId ? JSON.stringify([context.groupId || '', context.characterId ?? '', chat]) : '';
        let status;
        const pictures = await starmapChatGallery({ context, onRead: result => { status = result; } });
        const latest = globalThis.SillyTavern.getContext();
        if (revision !== archiveRevision || (hasId && chat !== starMapChatIdentity(latest)) || !isSameStarMapChat(context, latest)) return;
        archiveReading = false;
        const sameChat = isSameStarMapChat(renderedStarMapContext, context);
        renderedStarMapContext = context;
        starMapStatus = status;
        if (!status.available && sameChat) return;
        const role = context.groupId ? String(context.groupId) : currentChatRole();
        const available = new Set(pictures.map(image => image.src));
        for (const [src, selected] of state.selected) {
            if (selected.source === 'starmap' && (selected.chatId !== chatId || !available.has(src))) state.selected.delete(src);
        }
        const nextId = status.available ? chatId : '';
        // Appending a new picture or replaying the same event must not
        // invalidate an unchanged in-flight batch. Removal and switching must.
        if (archiveChatId !== nextId || archiveImages.some(image => !available.has(image.src))) {
            archiveEpoch++;
        }
        archiveChatId = nextId;
        archiveImages = pictures.map(image => ({ ...image, role: role || roleName(image.folder, 'starmap'),
            source: 'starmap', sourceLabel: imageSourceLabel('starmap'), kind: 'generated', chatId }));
        redrawIntake();

        const recorded = archiveImages;
        if (archiveChatId) {
            const view = archiveView(archiveChatId, recorded);
            view.initial = observedArchives.get(archiveChatId)?.initial ?? archiveView(archiveChatId, recorded);
            observedArchives.set(archiveChatId, view);
        }
        // The initial gallery can finish before the delivery account opens.
        // Keep that snapshot, including an empty one, until the queue lock is held.
        void prepareIntake().then(async source => {
            if (delivery.getNetworkMode() === 'browser') {
                if (!state.queueBusy && !backgroundQueue && observedArchives.size) {
                    await delivery.withMarkedQueues(flushArchiveVisibility, { automatic: true });
                }
            } else observedArchives.clear();
            if (status.available && chatId) return source.archive(recorded, chatId);
        }).catch(intakeError);
        kickQueue();
    }

    function renderIntake() {
        const gallery = intake?.state();
        refs.watchForm.querySelector('button').disabled = !gallery?.available;
        const rows = (gallery?.folders ?? []).map(folder => {
            const row = make('li');
            const remove = make('button', 'bd-link', '停止监听');
            remove.type = 'button';
            remove.addEventListener('click', async () => {
                remove.disabled = true;
                try { await intake.folder('remove', folder); }
                catch (error) { intakeError(error); remove.disabled = false; }
            });
            row.append(make('span', '', folder.sourceLabel + ' · ' + folder.folder), remove);
            return row;
        });
        refs.watchList.replaceChildren(...rows);
    }

    function submitIntake(form, action) {
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const button = form.querySelector('button[type="submit"]');
            button.disabled = true;
            showMessage(refs.intakeStatus);
            try {
                const source = await prepareIntake();
                const value = await action(source, form.elements);
                showMessage(refs.intakeStatus, value);
                form.reset();
            } catch (error) { intakeError(error); }
            finally { button.disabled = form === refs.watchForm && !intake?.state().available; }
        });
    }

    function getSettings() {
        settingsRequest ??= connectedDelivery().then(connection => connection.getSettings()).finally(() => { settingsRequest = undefined; });
        return settingsRequest;
    }

    function visibleImages() {
        const role = refs.folders.value;
        const source = refs.source.value;
        const query = refs.search.value.trim().toLowerCase();
        return state.images.filter(image => (source === 'all' || image.source === source) && (!role || image.role === role)
            && (!query || `${image.role} ${image.fileName}`.toLowerCase().includes(query)));
    }

    function updateRoleOptions(preferred = refs.folders.value) {
        state.groups = galleryRoles(state.images, refs.source.value);
        const role = matchingRole(state.groups, preferred);
        setOptions(refs.folders, [['', '全部角色'], ...[...state.groups.keys()].map(name => [name, name])], role);
        galleryRolePicker.sync();
        return role;
    }

    function renderGallery() {
        const filtered = visibleImages();
        const fragment = document.createDocumentFragment();
        tileImages = filtered.slice(0, state.limit);
        for (const image of tileImages) {
            const card = make('article', 'bd-tile');
            const choose = make('button', 'bd-choose');
            choose.type = 'button';
            choose.dataset.src = image.src;
            choose.setAttribute('aria-label', `选择 ${image.role} · ${image.fileName}`);
            choose.addEventListener('click', event => toggleImage(image, event.shiftKey));
            const thumbnail = make('img');
            thumbnail.src = image.src;
            thumbnail.alt = '';
            thumbnail.loading = 'lazy';
            thumbnail.decoding = 'async';
            thumbnail.addEventListener('error', () => card.classList.add('bd-image-missing'), { once: true });
            const check = make('span', 'bd-check');
            check.append(icon('check'));
            const pending = make('span', 'bd-pending-badge', '待核对');
            pending.hidden = true;
            choose.append(thumbnail, check, pending);
            const preview = make('button', 'bd-tile-preview');
            preview.type = 'button';
            preview.setAttribute('aria-label', `预览 ${image.fileName}`);
            preview.title = '预览原图';
            preview.append(icon('expand'));
            preview.addEventListener('click', () => openPreview(image));
            const caption = make('span', 'bd-caption', image.role);
            caption.title = image.fileName;
            card.append(choose, preview, caption);
            fragment.append(card);
        }
        refs.grid.replaceChildren(fragment);
        const total = filtered.length;
        refs.galleryInfo.textContent = state.loading ? '正在读取图库…' : `${total} 张图片 · ${state.groups.size} 个角色${state.galleryIssue ? ` · ${state.galleryIssue}` : ''}`;
        let empty = '';
        if (!total) {
            const sourceName = refs.source.selectedOptions[0].textContent;
            empty = state.loading ? `正在读取${sourceName}图库…` : (refs.source.value !== 'starmap' && state.galleryIssue)
                || (state.groups.size ? '没有匹配的图片，试试其他角色或搜索词。'
                    : refs.source.value === 'starmap' ? starMapReadNotice(starMapStatus)
                        : `${sourceName}图库里还没有图片。`);
        }
        refs.empty.textContent = empty;
        refs.empty.hidden = !empty;
        actions.more.hidden = total <= state.limit;
        refreshPendingBadges(true);
    }

    function refreshPendingBadges(force = false) {
        if (!main.open || !delivery) return;
        const buttons = [...refs.grid.querySelectorAll('.bd-choose')];
        const items = planned(tileImages);
        const scope = JSON.stringify([delivery.getNetworkMode(), ...items.map(({ image, target }) => [image.src, target?.id, target?.threadId])]);
        if (!force && scope === badgeScope) return;
        const changed = scope !== badgeScope;
        badgeScope = scope;
        const revision = ++badgeRevision;
        clearTimeout(badgeTimer);
        function paint(pending) {
            buttons.forEach((button, index) => {
                const hasPending = pending.has(button.dataset.src);
                button.querySelector('.bd-pending-badge').hidden = !hasPending;
                const image = items[index].image;
                button.setAttribute('aria-label', `选择 ${image.role} · ${image.fileName}${hasPending ? ' · 待核对' : ''}`);
            });
        }
        if (changed) paint(new Set());
        const candidates = items.filter(({ target }) => target);
        if (!candidates.length) return;
        const lookup = async () => {
            try {
                const { pending } = await delivery.findUploaded(candidates, false, { pendingOnly: true });
                if (revision === badgeRevision && main.open) paint(pending);
            } catch {
                if (revision === badgeRevision) badgeScope = '';
            }
        };
        badgeTimer = setTimeout(lookup, 200);
    }

    function renderTargets(preferred = refs.targets.value) {
        const targetOptions = state.targets.map(target => [target.id, target.label]);
        if ([...state.groups].some(([role, folders]) => matchingRoleTarget(state.targets, folders, role))) {
            targetOptions.unshift([autoTarget, '按角色分发']);
        }
        if (!targetOptions.length) targetOptions.push(['', delivery?.getNetworkMode() === 'managed' ? '没有开放的目标帖子' : '请先添加帖子']);
        else if (preferred === '') targetOptions.unshift(['', '请选择目标帖子']);
        setOptions(refs.targets, targetOptions, preferred);
        refs.targets.disabled = state.sending || !state.targets.length;
        refs.targetField.hidden = !state.targets.length;
        syncTarget();
    }

    function syncTarget() {
        const target = state.targets.find(item => item.id === refs.targets.value);
        const unbound = target && !hasTargetWebhook(target);
        refs.targetLinks.hidden = !target;
        if (target) refs.targetLink.href = threadLink(target);
        const role = refs.folders.value;
        refs.targetHint.textContent = unbound ? '这个帖子未绑定 Webhook，请先编辑绑定。'
            : target ? (explicitRoleTarget(state.targets, role) === target ? `角色默认帖子 · ${role}`
            : target.folder ? `自动分发角色 · ${roleName(target.folder)}` : '已选图片会发到这个帖子的回复区。')
            : refs.targets.value === autoTarget ? '按角色绑定或同名备注选择对应帖子。'
                : refs.folders.value && state.targets.length ? '给当前角色手动选一个目标帖子。'
                : delivery?.getNetworkMode() === 'managed' ? '从管理员开放的帖子中选择。'
                    : browserHooks().length ? '新建帖子，或添加一个已有的 Discord 帖子。' : '先保存论坛频道的 Webhook，再新建或添加帖子。';
        actions.review.disabled = actions['review-all'].disabled = unbound || !state.selected.size || !refs.targets.value
            || state.sending || state.loading || state.checking || state.queueBusy;
        refreshPendingBadges();
    }

    function selectionLocked() {
        return (state.sending && !state.automaticSend) || Boolean(state.checking) || (state.loading && !state.images.length);
    }

    function renderSelection() {
        const inactive = state.sending || state.loading || state.checking || state.queueBusy;
        const selectionDisabled = selectionLocked();
        showMessage(refs.activity, state.checking || (state.automaticSend ? '上一批自动发送正在收尾，可以继续选图。'
            : state.sending ? '正在发送图片，可以预览图库。'
                : state.pruning ? '正在后台核对上传记录。'
                    : state.queueBusy ? '正在更新待发标记，可以继续选图。' : ''));
        actions['open-qq-share'].hidden = !renderSyncEntry();
        actions['open-qq-share'].disabled = selectionDisabled || !state.selected.size;
        actions['manage-posts'].disabled = inactive || !delivery || Boolean(state.settingsIssue);
        actions['prune-receipts'].disabled = state.pruning || inactive || !delivery;
        actions['marked-queues'].disabled = inactive || !delivery;
        actions['role-default'].disabled = inactive || !roleDefaultTargets().length
            || !(state.images.length || currentChatRole() || state.targets.some(target => target.roleNames?.length));
        const waiting = state.marked.reduce((sum, queue) => sum + queue.images.length, 0);
        refs.markedSummary.textContent = waiting ? `${waiting} 张待发` : '';
        refs.source.disabled = Boolean(state.checking);
        for (const button of refs.grid.querySelectorAll('.bd-choose')) {
            button.disabled = selectionDisabled;
            button.setAttribute('aria-pressed', String(state.selected.has(button.dataset.src)));
        }
        refs.count.textContent = `已选 ${state.selected.size} 张`;
        actions.clear.disabled = !state.selected.size || selectionDisabled;
        refs.strip.replaceChildren();
        let count = 0;
        for (const image of state.selected.values()) {
            if (count++ === 5) break;
            const thumb = make('img');
            thumb.src = image.src;
            thumb.alt = image.role;
            refs.strip.append(thumb);
        }
        if (state.selected.size > 5) refs.strip.append(make('span', '', `+${state.selected.size - 5}`));
        refs.selectionHint.hidden = !!state.selected.size;
        const hasImages = Boolean(visibleImages().length);
        const canSelect = hasImages && !inactive;
        actions['select-all'].disabled = !hasImages || selectionDisabled;
        actions['select-new'].disabled = !canSelect;
        actions['select-uploaded'].disabled = !canSelect;
        actions['review-pending-gallery'].disabled = !canSelect || !refs.targets.value || !delivery;
        actions['delete-selected'].disabled = inactive || !state.selected.size;
        actions['delete-uploaded'].disabled = !canSelect;
        actions['delete-all'].disabled = !canSelect;
        if (dialogs.preview.open) syncPreviewSelection();
        syncTarget();
    }

    function toggleImage(image, useRange = false) {
        if (selectionLocked()) return;
        if (useRange && state.anchor) {
            const images = visibleImages();
            const from = images.findIndex(item => item.src === state.anchor);
            const to = images.findIndex(item => item.src === image.src);
            if (from >= 0 && to >= 0 && from !== to) {
                for (const item of images.slice(Math.min(from, to), Math.max(from, to) + 1)) state.selected.set(item.src, item);
                renderSelection();
                return;
            }
        }
        if (state.selected.has(image.src)) state.selected.delete(image.src);
        else state.selected.set(image.src, image);
        state.anchor = image.src;
        showMessage(refs.notice);
        renderSelection();
    }

    async function selectAll(scope) {
        refs.selectMenu.open = false;
        const images = visibleImages();
        if (selectionLocked() || !images.length) return;
        if (scope === 'all') {
            for (const image of images) state.selected.set(image.src, image);
            showMessage(refs.notice);
            renderSelection();
            return;
        }
        if (state.sending || state.loading || state.queueBusy) return;
        if (!delivery || !refs.targets.value) return showMessage(refs.notice, '先选目标帖子，再核对哪些图片已上传。', 'warning');
        setGalleryChecking(`正在核对 ${images.length} 张图的发送记录…`);
        try {
            const { uploaded, unverified } = await delivery.findUploaded(planned(images));
            let selected = 0;
            for (const image of images) {
                const matches = scope === 'uploaded' ? uploaded.has(image.src) : !uploaded.has(image.src) && !unverified.has(image.src);
                if (matches) {
                    state.selected.set(image.src, image);
                    selected++;
                } else state.selected.delete(image.src);
            }
            const unknown = unverified.size;
            showMessage(refs.notice, `当前筛选选中 ${selected} 张${unknown ? `，跳过 ${unknown} 张待确认或无法核对的图` : ''}。`, unknown ? 'warning' : 'success');
        } catch (error) {
            showMessage(refs.notice, niceError(error), 'warning');
        } finally {
            setGalleryChecking();
        }
    }

    function setGalleryChecking(message = '') {
        state.checking = message;
        const checking = Boolean(message);
        actions.refresh.disabled = checking || state.loading || state.sending;
        refs.targets.disabled = checking || !state.targets.length;
        refs.folders.disabled = checking;
        galleryRolePicker.setDisabled(checking);
        refs.search.disabled = checking;
        renderSelection();
    }

    function syncPendingControls() {
        const selected = pendingRows.filter(row => row.checkbox.checked && !row.checkbox.disabled).length;
        const available = pendingRows.filter(row => !row.checkbox.disabled).length;
        refs.pendingCount.textContent = `已选 ${selected} 张 · ${available} 张待核对`;
        actions['select-pending-all'].disabled = updatingPending || !available;
        actions['select-pending-all'].textContent = selected && selected === available ? '取消全选' : '全选';
        actions['pending-uploaded'].disabled = actions['pending-not-uploaded'].disabled = updatingPending || !selected;
    }

    async function openPendingGallery() {
        refs.selectMenu.open = false;
        if (actions['review-pending-gallery'].disabled || updatingPending) return;
        const items = planned(visibleImages());
        pendingRows = [];
        refs.pendingList.replaceChildren();
        showMessage(refs.pendingNotice, '正在读取待核对记录…');
        syncPendingControls();
        dialogs['gallery-pending'].showModal();
        setGalleryChecking('正在读取待核对记录…');
        try {
            const { pending, unverified } = await delivery.findUploaded(items);
            if (!dialogs['gallery-pending'].open) return;
            pendingRows = items.filter(({ image }) => pending.has(image.src)).map(item => {
                const { image, target } = item;
                const row = make('li');
                const label = make('label', 'bd-privacy');
                const checkbox = make('input', 'bd-checkbox');
                checkbox.type = 'checkbox';
                checkbox.addEventListener('change', syncPendingControls);
                const mark = make('span', 'bd-checkmark');
                mark.setAttribute('aria-hidden', 'true');
                const thumb = make('img', 'bd-pending-thumb');
                thumb.src = image.src;
                thumb.alt = '';
                thumb.loading = 'lazy';
                label.append(checkbox, mark, thumb, make('span', '', `${image.role} · ${image.fileName}`));
                row.append(label, link(`核对「${target.label}」`, threadLink(target)));
                return { item, row, checkbox };
            });
            refs.pendingList.replaceChildren(...pendingRows.map(row => row.row));
            const skipped = unverified.size - pending.size;
            showMessage(refs.pendingNotice, [
                !pendingRows.length && '当前筛选和目标帖子里没有待核对图片。',
                skipped > 0 && `另有 ${skipped} 张未分配目标或无法读取。`,
            ].filter(Boolean).join(' '), skipped > 0 ? 'warning' : '');
        } catch (error) {
            showMessage(refs.pendingNotice, niceError(error), 'warning');
        } finally {
            setGalleryChecking();
            syncPendingControls();
        }
    }

    async function updatePendingGallery(disposition) {
        if (updatingPending) return;
        const selected = pendingRows.filter(row => row.checkbox.checked && !row.checkbox.disabled);
        if (!selected.length) return;
        updatingPending = true;
        syncPendingControls();
        showMessage(refs.pendingNotice, '正在保存核对结果…');
        try {
            const updated = await delivery.resolvePending(selected.map(row => row.item), disposition);
            pendingRows = pendingRows.filter(row => !updated.has(row.item.image.src));
            refs.pendingList.replaceChildren(...pendingRows.map(row => row.row));
            state.results = state.results.filter(result => !(result.pending && selected.some(({ item }) =>
                item.target.threadId === result.target.threadId && item.image.src === result.image.src && updated.has(item.image.src))));
            renderResults();
            refreshPendingBadges(true);
            showMessage(refs.pendingNotice, `已更新 ${updated.size} 张。${updated.size < selected.length ? ' 部分记录已变更或原图无法读取，请重新核对。' : ''}`, updated.size === selected.length ? 'success' : 'warning');
        } catch (error) {
            showMessage(refs.pendingNotice, niceError(error), 'warning');
        } finally {
            updatingPending = false;
            syncPendingControls();
        }
    }

    async function pruneReceipts() {
        if (!delivery || state.loading || state.checking || state.sending || state.queueBusy || state.pruning) return;
        state.pruning = true;
        renderSelection();
        showMessage(refs.galleryNotice, '正在后台核对图库，可以继续选图和发送。');
        let skipped = 0;
        let previous = '';
        try {
            const removed = await delivery.pruneMissingReceipts(undefined, progress => {
                skipped = progress.skipped ?? 0;
                const message = progress.phase === 'verifying'
                    ? '正在确认核对期间图片没有变化…'
                    : '正在后台核对图库，已检查 ' + (progress.checked ?? 0) + ' 张。';
                if (message !== previous) showMessage(refs.galleryNotice, message);
                previous = message;
            });
            const detail = skipped ? ' 发现 ' + skipped + ' 个格式无效或超出上传大小的文件。' : '';
            const message = removed ? '已清理 ' + removed + ' 条已删图的上传记录。' : '没有需要清理的上传记录。';
            showMessage(refs.galleryNotice, message + detail, 'success');
        } catch (error) {
            showMessage(refs.galleryNotice, niceError(error), 'warning');
        } finally {
            state.pruning = false;
            renderSelection();
        }
    }

    async function reviewDeletion(mode) {
        refs.deleteMenu.open = false;
        const selectedOnly = mode === 'selected';
        const onlyUploaded = mode === 'uploaded';
        const visible = visibleImages();
        let images = selectedOnly ? [...state.selected.values()] : visible;
        if (state.sending || state.checking || state.loading || !images.length || !delivery) return;
        let protectedPaths;
        try { protectedPaths = delivery.readProtectedImages(); }
        catch { return showMessage(refs.notice, '无法读取删除保护，已保留原图。', 'warning'); }
        const protectedCount = images.filter(image => protectedPaths.has(image.src)).length;
        images = images.filter(image => !protectedPaths.has(image.src));
        let items = [];
        let scope = selectedOnly ? '已勾选的图片' : '当前筛选结果里的全部图片';
        const visiblePaths = selectedOnly ? new Set(visible.map(image => image.src)) : null;
        const outsideFilter = selectedOnly ? images.filter(image => !visiblePaths.has(image.src)).length : 0;
        let unchecked = 0;
        if (onlyUploaded) {
            if (!delivery || !refs.targets.value) return showMessage(refs.notice, '先选目标帖子，再核对哪些图片已上传。', 'warning');
            setGalleryChecking(`正在核对 ${images.length} 张图的发送记录…`);
            items = planned(images);
            try {
                const { uploaded, unverified } = await delivery.findUploaded(items);
                unchecked = unverified.size;
                images = images.filter(image => uploaded.has(image.src));
                items = items.filter(item => uploaded.has(item.image.src));
            } catch (error) {
                showMessage(refs.notice, niceError(error), 'warning');
                return;
            } finally {
                setGalleryChecking();
            }
            const target = refs.targets.selectedOptions[0]?.textContent ?? '';
            scope = `当前筛选结果里已有「${target}」成功发送记录的图片`;
        }
        if (!images.length) {
            const message = ['没有可删除的图片。', protectedCount && `${protectedCount} 张开启了删除保护。`,
                unchecked && `${unchecked} 张记录无法核对，已保留。`].filter(Boolean).join(' ');
            return showMessage(refs.notice, message, 'warning');
        }
        showMessage(refs.notice);
        refs.deleteTitle.textContent = selectedOnly ? '删除已选图片' : onlyUploaded ? '删除已上传图片' : '删除全部图片';
        refs.deleteSummary.textContent = `${scope}，共 ${images.length} 张。${outsideFilter ? `其中 ${outsideFilter} 张不在当前筛选结果里。` : ''}${unchecked ? `另有 ${unchecked} 张记录无法核对，会保留。` : ''}${protectedCount ? `已跳过 ${protectedCount} 张受保护的图。` : ''}`;
        refs.deleteButton.textContent = `删除 ${images.length} 张原图`;
        state.deleteDraft = { images, items };
        dialogs['delete-images'].returnValue = '';
        dialogs['delete-images'].showModal();
    }

    async function deleteImages(draft) {
        if (state.sending || state.checking || state.loading) return;
        setGalleryChecking('正在处理删除请求…');
        let removed = 0;
        let failed = 0;
        let skipped = 0;
        let protectedCount = 0;
        let issue = '';
        const deletedPaths = new Set();
        try {
            const { deleteMediaFromServer } = await import('/scripts/chats.js');
            let { images } = draft;
            if (draft.items.length) {
                showMessage(refs.notice, '正在重新核对已上传的图片…');
                const { uploaded } = await delivery.findUploaded(draft.items);
                images = images.filter(image => uploaded.has(image.src));
                skipped = draft.images.length - images.length;
            }
            for (const [index, image] of images.entries()) {
                showMessage(refs.notice, `正在删除 ${index + 1} / ${images.length} 张原图…`);
                const path = galleryImagePath(image.folder, image.fileName, false);
                if (!await delivery.mayDeleteImage(image.src)) { protectedCount++; continue; }
                if (await deleteMediaFromServer(path, true)) {
                    removed++;
                    deletedPaths.add(image.src);
                    state.selected.delete(image.src);
                } else failed++;
            }
        } catch (error) {
            issue = niceError(error);
        } finally {
            setGalleryChecking();
        }
        if (deletedPaths.size && delivery) {
            legacyImages = legacyImages.filter(image => !deletedPaths.has(image.src));
            archiveImages = archiveImages.filter(image => !deletedPaths.has(image.src));
            try {
                await intake?.removeMissing([...deletedPaths]);
                await delivery.withMarkedQueues(async (queues, save, excluded) => {
                    for (const queue of queues) queue.images = queue.images.filter(image => !deletedPaths.has(image.src));
                    forgetCleanup(queues, deletedPaths);
                    for (const path of deletedPaths) excluded.delete(path);
                    await save(queues);
                    state.marked = queues;
                });
            } catch (error) { issue ||= niceError(error); }
        }
        await refresh();
        const summary = [`已删除 ${removed} 张原图`, failed && `${failed} 张删除失败`, skipped && `${skipped} 张复核未通过，已保留`,
            protectedCount && `跳过 ${protectedCount} 张受保护的图`, issue].filter(Boolean).join(' · ');
        showMessage(refs.notice, summary, failed || skipped || protectedCount || issue ? 'warning' : 'success');
    }

    function openPreview(image) {
        previewImages = visibleImages();
        previewIndex = previewImages.findIndex(item => item.src === image.src);
        if (previewIndex < 0) return;
        try {
            previewExclusions = delivery?.readMarkedExclusions() ?? new Set();
            previewProtected = delivery?.readProtectedImages() ?? new Set();
        } catch {
            previewExclusions = new Set();
            previewProtected = new Set();
        }
        showPreviewImage();
        dialogs.preview.showModal();
    }

    function showPreviewImage() {
        const image = previewImages[previewIndex];
        refs.previewImage.src = image.src;
        refs.previewImage.alt = image.fileName;
        refs.previewLabel.textContent = `${image.role} · ${image.fileName}`;
        refs.previewCount.textContent = `${previewIndex + 1} / ${previewImages.length}`;
        showMessage(refs.previewAutoSendStatus);
        const focused = document.activeElement;
        actions['preview-prev'].disabled = previewIndex === 0;
        actions['preview-next'].disabled = previewIndex === previewImages.length - 1;
        if (focused?.disabled && focused === actions['preview-prev']) actions['preview-next'].focus();
        if (focused?.disabled && focused === actions['preview-next']) actions['preview-prev'].focus();
        syncPreviewSelection();
    }

    function syncPreviewSelection() {
        const image = previewImages[previewIndex];
        refs.previewSelected.checked = Boolean(image && state.selected.has(image.src));
        refs.previewSelected.disabled = !image || selectionLocked();
        const button = actions['preview-auto-send'];
        button.textContent = previewExclusions.has(image?.src) ? '恢复自动发送' : '跳过自动发送';
        button.disabled = refs.previewSelected.disabled || !delivery || state.queueBusy;
        refs.previewDeleteProtection.checked = previewProtected.has(image?.src);
        refs.previewDeleteProtection.disabled = button.disabled;
    }

    async function togglePreviewAutoSend() {
        const image = previewImages[previewIndex];
        if (!image || actions['preview-auto-send'].disabled) return;
        const skip = !previewExclusions.has(image.src);
        state.queueBusy = true;
        syncPreviewSelection();
        let message;
        let level = 'success';
        try {
            await delivery.withMarkedQueues(async (queues, save, excluded) => {
                if (skip) {
                    excluded.add(image.src);
                    excludeMarkedImage(queues, image.src);
                } else {
                    excluded.delete(image.src);
                }
                await save(queues);
                previewExclusions = excluded;
                state.marked = queues;
            });
            message = skip ? '这张图已退出待发队列，仍可手动上传。' : '这张图已恢复参与自动发送。';
        } catch (error) {
            message = niceError(error);
            level = 'warning';
        } finally {
            state.queueBusy = false;
            renderSelection();
            if (dialogs.preview.open && previewImages[previewIndex]?.src === image.src) {
                showMessage(refs.previewAutoSendStatus, message, level);
            }
        }
    }

    async function togglePreviewProtection() {
        const image = previewImages[previewIndex];
        if (!image || refs.previewDeleteProtection.disabled) return;
        const enabled = refs.previewDeleteProtection.checked;
        state.queueBusy = true;
        syncPreviewSelection();
        let message;
        let tone = 'success';
        try {
            await delivery.withMarkedQueues(async (queues, save, excluded, protectedPaths) => {
                if (enabled) protectedPaths.add(image.src);
                else protectedPaths.delete(image.src);
                await save(queues);
                previewProtected = protectedPaths;
                state.marked = queues;
            });
            message = enabled ? '已保护这张图片。手动和自动删除都会跳过它。' : '已关闭这张图片的删除保护。';
        } catch (error) {
            message = niceError(error);
            tone = 'warning';
        } finally {
            state.queueBusy = false;
            renderSelection();
            if (dialogs.preview.open && previewImages[previewIndex]?.src === image.src) showMessage(refs.previewAutoSendStatus, message, tone);
        }
    }

    function movePreview(direction) {
        const next = previewIndex + direction;
        if (next < 0 || next >= previewImages.length) return;
        previewIndex = next;
        showPreviewImage();
    }

    async function refresh({ followChat = false, settingsOnly = false, forceScan = false } = {}) {
        if (state.loading || state.sending || state.checking || state.queueBusy) return;
        const initialRole = refs.folders.value;
        const scanLegacy = !settingsOnly && (!loadedLegacy || forceScan);
        state.loading = true;
        for (const action of ['refresh', 'add', 'edit', 'webhooks', 'import', 'new-post', 'sync', 'backup', 'network']) actions[action].disabled = true;
        renderGallery();
        renderSelection();
        // Tavern Helper has no installed-extension list. Use the host's extension discovery.
        let results;
        try {
            results = await Promise.allSettled([
                !scanLegacy ? null : fetchGallery(undefined, AbortSignal.timeout(18_000)),
                getSettings(),
                settingsOnly ? null : request('/api/extensions/discover', { signal: AbortSignal.timeout(5_000) }),
                settingsOnly ? null : updateArchive(),
            ]);
        } finally {
            state.loading = false;
            actions.refresh.disabled = false;
            renderSelection();
        }
        const [gallery, settings, extensions] = results;
        let preferred = settingsOnly ? (refs.folders.value ? null : undefined) : refs.targets.value || (refs.folders.value ? '' : undefined);
        for (const action of ['add', 'edit', 'webhooks', 'sync']) actions[action].disabled = settings.status === 'rejected';
        actions.network.disabled = actions.backup.disabled = !delivery;
        if (extensions.status === 'fulfilled' && Array.isArray(extensions.value)) {
            sourceOptions = installedImageSourceOptions(extensions.value);
            updateSourceOptions();
        }
        if (gallery.status === 'fulfilled' && gallery.value) {
            const { images, failed } = gallery.value;
            legacyImages = images.filter(image => image.source !== 'starmap');
            loadedLegacy = !failed;
            updateSourceOptions();
            state.galleryIssue = failed ? `${failed} 个目录读取失败` : '';
            const chatRole = followChat && refs.folders.value === initialRole ? currentChatRole() : '';
            const previousRole = refs.folders.value;
            const currentRole = updateRoleOptions(chatRole || previousRole);
            if (currentRole !== previousRole) {
                refs.search.value = '';
                state.limit = pageSize;
                state.anchor = '';
            }
            if (chatRole) preferred = currentRole ? null : '';
            if (!failed) {
                const available = new Set(state.images.map(image => image.src));
                for (const key of state.selected.keys()) if (!available.has(key)) state.selected.delete(key);
            }
        } else if (gallery.status === 'rejected') {
            state.galleryIssue = niceError(gallery.reason);
        } else if (followChat && refs.folders.value === initialRole) {
            const role = updateRoleOptions(currentChatRole() || initialRole);
            if (role !== initialRole) { refs.search.value = ''; state.limit = pageSize; state.anchor = ''; preferred = role ? null : ''; }
        }
        if (settings.status === 'fulfilled') {
            applyTheme(delivery.getGalleryTheme());
            state.targets = settings.value.targets;
            state.webhooks = settings.value.webhooks;
            state.settingsIssue = '';
            state.marked = readMarkedQueues();
            state.markedSyncIssue = settings.value.syncWarning ?? '';
        } else {
            state.settingsIssue = niceError(settings.reason);
            if (delivery?.getNetworkMode() === 'managed' || settingsOnly) {
                state.targets = [];
                state.webhooks = [];
            }
        }
        syncPostActions();
        showMessage(refs.notice, state.settingsIssue || settings.value?.syncWarning, 'warning');
        renderGallery();
        renderTargets(preferred === null ? matchingRoleTarget(state.targets, state.groups.get(refs.folders.value), refs.folders.value)?.id ?? '' : preferred ?? (state.targets[0]?.id ?? ''));
        renderSelection();
    }

    function syncWebhook() {
        const adding = fields.webhookId.value === '';
        refs.webhookUnboundHint.hidden = fields.webhookId.value !== unboundWebhook;
        refs.webhookField.hidden = !adding;
        refs.webhookAlias.hidden = !adding || state.editing.startsWith('legacy:');
        fields.webhookUrl.required = adding;
        if (!adding) fields.webhookUrl.value = '';
    }

    function roleDefaultTargets() {
        return state.targets.filter(target => !target.id.startsWith('legacy:') && !target.id.startsWith('managed:'));
    }

    function syncRoleDefault() {
        const assigned = explicitRoleTarget(state.targets, roleDefaultFields.role.value);
        setOptions(roleDefaultFields.targetId, [['', '未指定，沿用自动分发'], ...roleDefaultTargets().map(target => [target.id, target.label])], assigned?.id ?? '');
    }

    function openRoleDefault() {
        const roles = new Set(galleryRoles(state.images, 'all').keys());
        for (const target of state.targets) for (const role of target.roleNames ?? []) roles.add(role);
        const current = currentChatRole();
        if (current) roles.add(current);
        const preferred = refs.folders.value || current;
        setOptions(roleDefaultFields.role, [...roles].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(role => [role, role]), preferred);
        defaultRolePicker.sync();
        syncRoleDefault();
        showMessage(refs.roleDefaultStatus);
        dialogs['role-default'].showModal();
    }

    function saveRoleDefault(event) {
        event.preventDefault();
        const role = roleDefaultFields.role.value;
        const targetId = roleDefaultFields.targetId.value;
        const selectedId = refs.targets.value;
        return handleConfig(refs.roleDefaultForm, actions['close-role-default'], refs.roleDefaultStatus, '正在保存默认帖子…', async () => {
            const result = await delivery.setRoleTarget({ role, targetId });
            const target = matchingRoleTarget(result.targets, state.groups.get(role), role);
            applySettings({ ...result, selectedId: refs.folders.value === role ? target?.id ?? '' : selectedId });
            renderSelection();
            dialogs['role-default'].close();
            const changed = changedArchiveRoutes(markedQueue(readMarkedQueues(), roleDistributionTarget),
                availableMarkedTargets()).filter(row => row.image.role === role);
            if (changed.length) {
                showMessage(refs.notice, '已保存。' + changed.length + ' 张待发星绘图的目标帖已变更，未自动改投。请回原存档，在「待发标记 → 按角色分发」点「恢复待发队列」确认。', 'warning');
                return;
            }
            showMessage(refs.notice, targetId ? `已保存 ${role} 的默认帖子。` : `已清除 ${role} 的默认帖子。`, 'success');
        });
    }

    function openTarget(target, { focusWebhook = false, detach = false } = {}) {
        if (state.sending || state.loading || state.checking || !delivery) return;
        state.editing = target?.id ?? '';
        refs.targetForm.reset();
        refs.formTitle.textContent = target ? '编辑帖子' : '添加帖子';
        fields.label.maxLength = state.editing.startsWith('legacy:') ? 60 : 100;
        fields.label.value = target?.label ?? '';
        fields.link.value = target ? threadLink(target) : '';
        const roleOptions = [];
        for (const [name, folders] of galleryRoles(state.images, 'all')) {
            for (const [folder, source] of folders) {
                if (!folder || folder.includes('/')) continue;
                if (state.targets.some(item => item.id !== target?.id && item.folder === folder)) continue;
                const sourceName = imageSourceLabel(source);
                roleOptions.push([folder, folders.size > 1 ? `${name} · ${sourceName}` : name]);
            }
        }
        if (target?.folder && !roleOptions.some(([folder]) => folder === target.folder)) roleOptions.push([target.folder, '保留原绑定']);
        const currentFolders = state.groups.get(refs.folders.value);
        const current = currentFolders?.size === 1 ? currentFolders.keys().next().value : '';
        setOptions(fields.folder, [['', '仅手动选择此帖'], ...roleOptions], target?.folder ?? current);
        targetRolePicker.sync();
        const webhooks = state.webhooks.filter(hook => !target || hook.id.startsWith('legacy:') === target.id.startsWith('legacy:'))
            .map(hook => [hook.id, hookLabel(hook)]);
        if (target?.webhookId || webhooks.length === 1) webhooks.push(['', '添加新的 Webhook']);
        else webhooks.unshift(['', '添加新的 Webhook']);
        if (target && !state.editing.startsWith('legacy:')) webhooks.push([unboundWebhook, '未绑定 Webhook']);
        const selectedHook = detach || (target && !target.webhookId) ? unboundWebhook : target?.webhookId;
        setOptions(fields.webhookId, webhooks, selectedHook);
        syncWebhook();
        actions.delete.hidden = !target;
        actions.delete.textContent = '移除此配置';
        showMessage(refs.formStatus, state.settingsIssue, 'warning');
        dialogs.target.showModal();
        if (focusWebhook) fields.webhookId.parentElement.querySelector('summary').focus();
    }

    async function updateTarget(event) {
        event?.preventDefault();
        const deleting = !event;
        if (deleting && actions.delete.textContent !== '确认移除') {
            actions.delete.textContent = '确认移除';
            showMessage(refs.formStatus, '移除后，此分类不会再使用该帖子。', 'warning');
            return;
        }
        const formData = new FormData(refs.targetForm);
        const fromManager = dialogs['manage-posts'].open;
        const selectedId = refs.targets.value;
        const disabledFields = [...refs.targetForm.querySelectorAll('button, input, select'), actions['close-target']];
        for (const control of disabledFields) control.disabled = true;
        targetRolePicker.setDisabled(true);
        showMessage(refs.formStatus, deleting ? '正在移除配置…' : '正在验证并保存…');
        try {
            const result = deleting
                ? await delivery.deleteTarget(state.editing)
                : await delivery.saveTarget({ id: state.editing, ...Object.fromEntries(formData) });
            applySettings(fromManager && (!deleting || selectedId !== state.editing) ? { ...result, selectedId } : result);
            fields.webhookUrl.value = '';
            dialogs.target.close();
            const message = deleting ? '帖子配置已移除。' : formData.get('webhookId') === unboundWebhook
                ? '帖子已设为未绑定 Webhook。' : '帖子设置已保存。';
            if (fromManager) {
                showMessage(refs.postManagerStatus, message, 'success');
                renderPostManager();
                refs.postSearch.focus();
            } else {
                showMessage(refs.notice, message, 'success');
            }
        } catch (error) {
            showMessage(refs.formStatus, niceError(error), 'warning');
        } finally {
            for (const control of disabledFields) control.disabled = false;
            targetRolePicker.setDisabled(false);
        }
    }

    function applySettings(result) {
        state.targets = result.targets;
        state.webhooks = result.webhooks;
        state.settingsIssue = '';
        syncPostActions();
        renderTargets(result.selectedId);
    }

    function browserHooks() {
        return state.webhooks.filter(hook => !hook.id.startsWith('legacy:'));
    }

    function hasTargetWebhook(target) {
        return target && (delivery?.getNetworkMode() === 'managed' || state.webhooks.some(hook => hook.id === target.webhookId));
    }

    function syncPostActions() {
        const managed = delivery?.getNetworkMode() === 'managed';
        for (const action of ['add', 'edit', 'manage-posts', 'webhooks', 'import', 'new-post']) actions[action].hidden = managed;
        actions.import.disabled = actions['new-post'].disabled = state.sending || Boolean(state.settingsIssue) || !browserHooks().length;
    }

    function renderPostManager() {
        const query = refs.postSearch.value.normalize('NFKC').trim().toLowerCase();
        const hooks = new Map(state.webhooks.map(hook => [hook.id, hook]));
        const rows = state.targets.flatMap(target => {
            const hook = hooks.get(target.webhookId);
            const note = hook ? hookLabel(hook) : '未绑定 Webhook';
            const searchable = `${target.label} ${note} ${hook?.name ?? ''}`.normalize('NFKC').toLowerCase();
            if (query && !searchable.includes(query)) return [];
            const row = make('li');
            const details = make('div', 'bd-managed-post-detail');
            details.append(link(target.label, threadLink(target)), make('span', 'bd-muted', note));
            const controls = make('div', 'bd-managed-post-actions');
            const editLabel = hook ? '更换 Webhook' : '绑定 Webhook';
            const edit = make('button', 'bd-button bd-subtle', editLabel);
            edit.type = 'button';
            edit.setAttribute('aria-label', `${editLabel} · ${target.label}`);
            edit.addEventListener('click', () => openTarget(target, { focusWebhook: true }));
            controls.append(edit);
            if (target.webhookId && !target.id.startsWith('legacy:')) {
                const detach = make('button', 'bd-text', '解除绑定');
                detach.type = 'button';
                detach.setAttribute('aria-label', `解除 Webhook 绑定 · ${target.label}`);
                detach.addEventListener('click', () => openTarget(target, { focusWebhook: true, detach: true }));
                controls.append(detach);
            }
            row.append(details, controls);
            return [row];
        });
        refs.postList.replaceChildren(...rows);
        refs.postListEmpty.hidden = rows.length > 0;
        refs.postListEmpty.textContent = state.targets.length ? '没有匹配的帖子。' : '还没有保存的帖子。';
    }

    function openPostManager() {
        refs.postSearch.value = '';
        showMessage(refs.postManagerStatus);
        renderPostManager();
        dialogs['manage-posts'].showModal();
    }

    function syncWebhookManager() {
        const hook = browserHooks().find(item => item.id === hookFields.id.value);
        hookFields.alias.value = hook?.alias ?? '';
        hookFields.webhookUrl.value = '';
        hookFields.webhookUrl.required = !hook;
        hookFields.webhookUrl.placeholder = hook ? '留空保留已保存的地址' : '粘贴 Discord 复制的 Webhook URL';
        actions['remove-webhook'].hidden = !hook;
        actions['remove-webhook'].textContent = '移除 Webhook';
        refs.webhookForum.hidden = !hook;
        if (hook) refs.webhookForum.href = forumLink(hook);
        showMessage(refs.webhookStatus);
    }

    function openWebhookManager() {
        if (state.loading || state.sending || state.checking || !delivery) return;
        const hooks = browserHooks();
        const selected = hooks.find(hook => hook.id === state.targets.find(target => target.id === refs.targets.value)?.webhookId) ?? hooks[0];
        setOptions(hookFields.id, [['', '添加新的 Webhook'], ...hooks.map(hook => [hook.id, hookLabel(hook)])], selected?.id);
        syncWebhookManager();
        dialogs.webhook.showModal();
    }

    function syncImport() {
        const hook = browserHooks().find(item => item.id === importFields.webhookId.value);
        refs.importForum.hidden = !hook;
        if (hook) refs.importForum.href = forumLink(hook);
    }

    function openImport() {
        if (state.loading || state.sending || state.checking || !delivery || !browserHooks().length) return;
        refs.importForm.reset();
        const preferred = state.targets.find(target => target.id === refs.targets.value)?.webhookId;
        setOptions(importFields.webhookId, browserHooks().map(hook => [hook.id, hookLabel(hook)]), preferred);
        syncImport();
        showMessage(refs.importStatus);
        dialogs.import.showModal();
    }

    function renderSyncEntry() {
        const unlocked = Boolean(delivery?.isFeatureUnlocked());
        refs.markedSync.hidden = actions['reconnect-marked'].hidden = !unlocked;
        actions['reconnect-marked'].disabled = !unlocked || state.queueBusy;
        refs.markedSyncHelp.textContent = unlocked
            ? (availableMarkedTargets().length ? '' : '还没有目标帖也可以连接。')
                + '首次连接、暂停后恢复或掉线重连都点这里。此按钮不会开启自动发送或立即发送图片。'
            : '';
        actions.sync.hidden = !unlocked;
        if (!unlocked && dialogs.sync.open) dialogs.sync.close();
        return unlocked;
    }

    async function openSync() {
        const retry = actions['retry-sync'];
        if (state.loading || state.sending || state.checking || state.queueBusy || retry.disabled || !delivery) return;
        if (!renderSyncEntry()) return;
        retry.disabled = true;
        refs.syncForm.reset();
        refs.syncForm.hidden = true;
        refs.syncPause.hidden = true;
        refs.syncTakeOver.hidden = true;
        refs.syncIntro.textContent = '';
        showMessage(refs.syncStatus, '正在检查酒馆账号的同步配置…');
        if (!dialogs.sync.open) dialogs.sync.showModal();
        try {
            const status = await delivery.syncStatus();
            if (!dialogs.sync.open || !renderSyncEntry()) return;
            refs.syncPause.hidden = !status.paired;
            if (status.issue) {
                state.markedSyncIssue = status.issue;
                if (dialogs.marked.open) renderMarkedForm();
                retry.hidden = false;
                showMessage(refs.syncStatus, status.issue, 'warning');
                return;
            }
            if (!status.connected && !status.paired && state.markedSyncIssue) {
                state.markedSyncIssue = '';
                if (dialogs.marked.open) renderMarkedForm();
            }
            let needsUnlock = false;
            if (status.connected) {
                const result = await delivery.getSettings();
                if (!dialogs.sync.open) return;
                if (!renderSyncEntry()) {
                    renderSelection();
                    if (dialogs.marked.open) renderMarkedForm();
                    return;
                }
                if (result.syncWarning) {
                    state.markedSyncIssue = result.syncWarning;
                    if (dialogs.marked.open) renderMarkedForm();
                    needsUnlock = ['sync-password', 'sync-locked'].includes(result.syncWarningCode);
                    retry.hidden = needsUnlock;
                    showMessage(refs.syncStatus, result.syncWarning, 'warning');
                    if (!needsUnlock) return;
                } else {
                    applySyncedSettings(result);
                    retry.hidden = true;
                    refs.syncTakeOver.hidden = delivery.canRunMarkedQueues();
                    refs.syncIntro.textContent = refs.syncTakeOver.hidden
                        ? '此设备已连接同步。图库设置、待发标记和上传记录会随账号更新。'
                        : '此设备已连接同步。自动发送目前由另一台设备执行。';
                }
            }
            if (!status.connected || needsUnlock) {
                retry.hidden = true;
                const setup = !status.exists;
                refs.syncIntro.textContent = setup
                    ? '在保有原配置的设备上开启同步。图库设置会加密保存到当前酒馆账号。'
                    : '输入首次开启时设置的同步口令，此设备就能读取同一酒馆账号的配置。';
                refs.syncForm.hidden = false;
                refs.syncConfirmField.hidden = !setup;
                syncFields.confirm.required = setup;
                syncFields.password.minLength = setup ? 10 : 1;
                syncFields.password.autocomplete = setup ? 'new-password' : 'current-password';
                refs.syncSubmit.textContent = setup ? '开启同步' : '解锁并同步';
                syncFields.password.focus();
            }
            if (!needsUnlock) showMessage(refs.syncStatus);
        } catch (error) {
            if (dialogs.sync.open) {
                retry.hidden = false;
                showMessage(refs.syncStatus, niceError(error), 'warning');
            }
        } finally {
            retry.disabled = false;
        }
    }

    function applySyncedSettings(result) {
        applyTheme(delivery.getGalleryTheme());
        applySettings({ ...result, selectedId: refs.targets.value });
        state.marked = readMarkedQueues();
        state.markedSyncIssue = '';
        renderSelection();
        if (dialogs.marked.open) {
            setMarkedTargets(markedFields.targetId.value);
            renderMarkedForm('同步已连接。自动发送状态请查看当前队列。');
        }
    }

    function openNetwork() {
        if (state.loading || state.sending || state.checking || !delivery) return;
        const mode = delivery.getNetworkMode();
        refs.networkForm.elements.mode.querySelector('option[value="managed"]').hidden = mode !== 'managed';
        refs.networkForm.elements.mode.value = mode;
        dropdownPickers.get(refs.networkForm.elements.mode)?.sync();
        showMessage(refs.networkStatus);
        dialogs.network.showModal();
    }

    function submitNetwork(event) {
        event.preventDefault();
        const mode = refs.networkForm.elements.mode.value;
        const previous = delivery.getNetworkMode();
        const checking = mode === 'managed' ? '正在读取管理员开放的帖子…'
            : mode === 'vps' ? '正在检查 VPS 能否访问 Discord…' : '正在保存…';
        return handleConfig(refs.networkForm, actions['close-network'], refs.networkStatus, checking, async () => {
            await delivery.setNetworkMode(mode);
            refreshPendingBadges(true);
            dialogs.network.close();
            if ((previous === 'managed') !== (mode === 'managed')) {
                state.results = [];
                renderResults();
                await refresh({ settingsOnly: true });
            }
            if (!state.settingsIssue) {
                const label = refs.networkForm.elements.mode.selectedOptions[0].textContent;
                showMessage(refs.notice, `已切换为${label}。`, 'success');
            }
        });
    }

    let stagedBackup;
    function discardPreview() {
        stagedBackup = undefined;
        actions['apply-backup'].hidden = true;
        showMessage(refs.backupStatus);
    }
    function backupMode(importing) {
        refs.backupForm.reset();
        discardPreview();
        refs.backupOut.hidden = importing;
        refs.backupIn.hidden = !importing;
        actions['backup-in'].setAttribute('aria-pressed', String(importing));
        actions['backup-out'].setAttribute('aria-pressed', String(!importing));
        refs.backupForm.elements.secret.autocomplete = importing ? 'off' : 'new-password';
        const exists = delivery.hasSavedBackup();
        refs.savedStatus.textContent = exists ? '本机已有一份备份。再次保存会替换它；导出文件不会替换。' : '清除浏览器数据也会清除本机备份，建议另外导出一份。';
        actions['load-backup'].hidden = !exists;
    }
    function openBackup() {
        if (!delivery || state.loading || state.sending || state.checking || state.queueBusy) return;
        backupMode(false);
        dialogs.backup.showModal();
    }
    function runBackup(operation) {
        const form = refs.backupForm;
        const password = form.elements.secret.value;
        const file = form.elements.backupFile.files?.[0];
        const preview = stagedBackup;
        discardPreview();
        return handleConfig(form, actions['close-backup'], refs.backupStatus, '正在处理设置备份…', async () => {
            if (operation === 'apply') {
                if (!preview) throw new Error('请先预览备份。');
                await preview.apply();
                dialogs.backup.close();
                state.results = [];
                renderResults();
                await refresh({ settingsOnly: true });
                if (!state.settingsIssue) showMessage(refs.notice, '本机设置已恢复。请核对投递目标后再发送，未开启自动发送。', 'success');
                return;
            }
            if (operation === 'save' || operation === 'export') {
                if (password !== form.elements.repeat.value) throw new Error('两次输入的备份密码不一致。');
                if (operation === 'save') {
                    await delivery.saveSettingsBackup(password);
                    backupMode(false);
                    showMessage(refs.backupStatus, '已将一份加密备份保存到本机。', 'success');
                } else {
                    const text = await delivery.exportSettingsBackup(password);
                    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
                    const anchor = make('a');
                    anchor.download = 'bai-discord-settings-' + new Date().toISOString().slice(0, 10) + '.json';
                    anchor.href = url;
                    document.body.append(anchor);
                    try { anchor.click(); }
                    finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000); }
                    form.reset();
                    showMessage(refs.backupStatus, '已请求下载加密备份，请检查下载列表。', 'success');
                }
                return;
            }
            if (operation === 'file' && (!file || file.size > maxBackupBytes)) throw new Error('请选择不超过 1 MiB 的备份文件。');
            const result = await delivery.previewSettingsBackup(operation === 'file' ? await file.text() : null, password);
            form.elements.secret.value = '';
            stagedBackup = result;
            const summary = '帖子 ' + result.previousTargets + ' → ' + result.targets + '，Webhook ' + result.previousWebhooks + ' → '
                + result.webhooks + '，角色绑定 ' + result.roles + ' 个。确认后将替换这些本机设置和主题，不改发送记录、权限和队列。';
            showMessage(refs.backupStatus, summary, 'warning');
            actions['apply-backup'].hidden = false;
        });
    }

    function renderFeatureAccess(localOnly = false) {
        const unlocked = renderSyncEntry();
        refs.shareUnlockForm.reset();
        refs.shareUnlockForm.hidden = unlocked;
        refs.featureLockHint.hidden = !unlocked;
        actions['lock-qq-share'].hidden = !unlocked;
        actions['pause-locked-sync'].hidden = unlocked || !delivery.isSyncPaired();
        const updated = unlocked ? '跨设备同步和 QQ 分享已解锁。' : '下次使用这两项功能时需重新输入密钥。';
        showMessage(refs.shareUnlockStatus, localOnly ? updated + '当前只在本机生效，恢复同步时将重新核对云端设置。'
            : unlocked ? updated : '', localOnly ? 'warning' : 'success');
        refs.syncCapability.textContent = delivery.isSyncPaired() ? '本机已配对。' : '本机尚未配对。';
    }

    function openFeatureUnlock() {
        if (!dialogs['feature-unlock'].open) dialogs['feature-unlock'].showModal();
        renderFeatureAccess();
        if (!refs.shareUnlockForm.hidden) refs.shareUnlockForm.elements.accessKey.focus();
    }

    function unlockFeatures(event) {
        event.preventDefault();
        const field = refs.shareUnlockForm.elements.accessKey;
        return handleConfig(refs.shareUnlockForm, actions['close-feature-unlock'], refs.shareUnlockStatus, '正在验证密钥…', async () => {
            const value = field.value;
            field.value = '';
            const grant = await delivery.unlockFeatures(value);
            renderSelection();
            renderFeatureAccess(grant.localOnly);
            if (dialogs.marked.open) renderMarkedForm();
            actions.sync.focus();
        });
    }

    async function lockFeatures() {
        actions['lock-qq-share'].disabled = true;
        try {
            const grant = await delivery.lockFeatures();
            renderSelection();
            renderFeatureAccess(grant.localOnly);
            if (dialogs.marked.open) renderMarkedForm();
            refs.shareUnlockForm.elements.accessKey.focus();
        } catch (error) {
            showMessage(refs.shareUnlockStatus, niceError(error), 'warning');
        } finally {
            actions['lock-qq-share'].disabled = false;
        }
    }

    function clearPreparedShare() {
        qqShareHandoff?.abort();
        qqShareFiles = [];
        for (const item of refs.qqShareDownloadList.querySelectorAll('a')) URL.revokeObjectURL(item.href);
        refs.qqShareDownloadList.replaceChildren();
        refs.qqShareDownloads.hidden = true;
        refs.qqShareDownloads.open = false;
        updateShareButtons();
        showMessage(refs.qqShareStatus);
    }

    function canSharePreparedFiles() {
        return qqShareFiles.length > 0 && typeof navigator.share === 'function'
            && navigator.canShare?.({ files: qqShareFiles }) !== false;
    }

    function updateShareButtons() {
        actions['share-with-system'].disabled = qqSharing || !canSharePreparedFiles();
        actions['open-qq-share-page'].disabled = qqSharing || !qqShareFiles.length;
    }

    function closeQQShare() {
        if (actions['close-qq-share'].disabled) return;
        qqShareImages = [];
        clearPreparedShare();
        dialogs['qq-share'].close();
    }

    function openQQShare() {
        if (!delivery?.isFeatureUnlocked() || !state.selected.size || qqSharing) return;
        if (state.selected.size > maxShareImages) {
            showMessage(refs.notice, `一次最多分享 ${maxShareImages} 张，请减少选图数量。`, 'warning');
            return;
        }
        qqShareImages = [...state.selected.values()];
        clearPreparedShare();
        refs.qqShareForm.reset();
        refs.qqShareCount.textContent = `已选 ${qqShareImages.length} 张图片`;
        dialogs['qq-share'].showModal();
    }

    async function prepareQQShare(event) {
        event.preventDefault();
        if (qqSharing || actions['close-qq-share'].disabled) return;
        clearPreparedShare();
        const stripMetadata = refs.qqShareForm.elements.stripMetadata.checked;
        await handleConfig(refs.qqShareForm, actions['close-qq-share'], refs.qqShareStatus, '正在准备图片…', async () => {
            qqShareFiles = await delivery.prepareShareFiles(qqShareImages, stripMetadata);
            for (const file of qqShareFiles) {
                const row = make('li');
                const download = make('a', '', file.name);
                download.href = URL.createObjectURL(file);
                download.download = file.name;
                row.append(download);
                refs.qqShareDownloadList.append(row);
            }
            const canShare = canSharePreparedFiles();
            refs.qqShareDownloads.hidden = false;
            showMessage(refs.qqShareStatus, canShare
                ? '图片已准备好。点「在酒馆内直接分享」，再选择 QQ。'
                : '当前页面无法直接分享这批图片。可以打开 HTTPS 分享页，或下载后在 QQ 发送。', canShare ? 'success' : 'warning');
        });
        updateShareButtons();
    }

    async function shareWithSystem(event) {
        const usePage = event.currentTarget === actions['open-qq-share-page'];
        if (qqSharing || !delivery.isFeatureUnlocked() || !qqShareFiles.length || (!usePage && !canSharePreparedFiles())) return;
        qqSharing = true;
        updateShareButtons();
        try {
            if (usePage) {
                qqShareHandoff = new AbortController();
                await openQQSharePage(qqShareFiles, qqShareHandoff.signal);
                showMessage(refs.qqShareStatus, '图片已交给 HTTPS 分享页。请在新标签页选择 QQ。', 'success');
            } else {
                await navigator.share({ files: qqShareFiles });
                showMessage(refs.qqShareStatus, '已交给系统分享。发送结果请在 QQ 中查看。', 'success');
            }
        } catch (error) {
            if (error.name !== 'AbortError') {
                refs.qqShareDownloads.open = true;
                showMessage(refs.qqShareStatus, usePage ? niceError(error) : '系统分享未完成。可打开 HTTPS 分享页，或下载后在 QQ 发送。', 'warning');
            }
        } finally {
            qqSharing = false;
            qqShareHandoff = undefined;
            updateShareButtons();
        }
    }

    function openLocalReset() {
        if (!delivery || state.sending || state.loading || state.checking || state.queueBusy) return;
        refs.resetLocalForm.reset();
        syncLocalResetConfirmation();
        showMessage(refs.resetLocalStatus);
        dialogs['reset-local'].showModal();
    }

    function syncLocalResetConfirmation() {
        const { acknowledge, phrase } = refs.resetLocalForm.elements;
        const confirmed = acknowledge.checked && phrase.value.trim() === '清除';
        refs.resetLocalSubmit.disabled = !confirmed;
        return confirmed;
    }

    function resetLocalData(event) {
        event.preventDefault();
        if (refs.resetLocalSubmit.disabled || !syncLocalResetConfirmation()) return;
        return handleConfig(refs.resetLocalForm, actions['close-reset-local'], refs.resetLocalStatus, '正在清除本机数据…', async () => {
            const result = await delivery.resetLocalData();
            intake?.forgetLocal();
            updateSourceOptions();
            state.selected.clear();
            state.results = [];
            state.marked = [];
            state.draft = null;
            state.deleteDraft = null;
            state.anchor = '';
            state.limit = pageSize;
            refs.search.value = '';
            refs.source.value = 'all';
            dropdownPickers.get(refs.source)?.sync();
            refs.syncForm.reset();
            applyTheme('dark');
            updateRoleOptions(currentChatRole());
            applySettings(result);
            renderGallery();
            renderSelection();
            renderResults();
            showMessage(refs.galleryNotice);
            dialogs['reset-local'].close();
            dialogs.network.close();
            showMessage(refs.notice, '本机数据已清除，发送方式已设为浏览器直连。', 'success');
        });
    }

    function submitSync(event) {
        event.preventDefault();
        if (!dialogs.sync.open || !renderSyncEntry()) return;
        const password = syncFields.password.value;
        const setup = !refs.syncConfirmField.hidden;
        if (setup && password !== syncFields.confirm.value) {
            showMessage(refs.syncStatus, '两次输入的同步口令不同。', 'warning');
            syncFields.confirm.focus();
            return;
        }
        return handleConfig(refs.syncForm, actions['close-sync'], refs.syncStatus, '正在加密并同步配置…', async () => {
            const result = await delivery.connectSync({ password, setup });
            applySyncedSettings(result);
            dialogs.sync.close();
            if (dialogs['feature-unlock'].open) dialogs['feature-unlock'].close();
            if (dialogs.network.open) dialogs.network.close();
            showMessage(refs.notice, '此设备已开启跨设备同步。', 'success');
        });
    }

    async function takeOverSyncQueue() {
        if (!dialogs.sync.open || !renderSyncEntry() || refs.syncTakeOver.hidden) return;
        refs.syncTakeOver.disabled = true;
        try {
            await delivery.takeOverMarkedQueues();
            refs.syncTakeOver.hidden = true;
            refs.syncIntro.textContent = '此设备已开启同步，并负责自动发送待发队列。';
            showMessage(refs.syncStatus, '已将自动发送切换到此设备。', 'success');
        } catch (error) {
            showMessage(refs.syncStatus, niceError(error), 'warning');
        } finally {
            refs.syncTakeOver.disabled = false;
        }
    }

    async function pauseSync() {
        const fromFeature = !dialogs.sync.open;
        if (!delivery?.isSyncPaired() || (fromFeature && (!dialogs['feature-unlock'].open || actions['pause-locked-sync'].hidden))) return;
        refs.syncPause.disabled = actions['pause-locked-sync'].disabled = true;
        try {
            applySettings(await delivery.disconnectSync());
            state.marked = readMarkedQueues();
            state.markedSyncIssue = '';
            renderSelection();
            if (dialogs.marked.open) renderMarkedForm('已暂停此设备的同步。点「恢复同步连接」可用原同步口令重新配对。');
            if (!fromFeature) dialogs.sync.close();
            if (dialogs['feature-unlock'].open) dialogs['feature-unlock'].close();
            if (dialogs.network.open) dialogs.network.close();
            showMessage(refs.notice, '此设备已暂停同步，仍可使用本机配置。', 'success');
        } catch (error) {
            showMessage(fromFeature ? refs.shareUnlockStatus : refs.syncStatus, niceError(error), 'warning');
        } finally {
            refs.syncPause.disabled = actions['pause-locked-sync'].disabled = false;
        }
    }

    function syncNewPostChannel() {
        const hook = browserHooks().find(item => item.id === newPostFields.webhookId.value);
        if (hook) refs.newPostForum.href = forumLink(hook);
        resetNewPostRetry();
    }

    function resetNewPostRetry() {
        refs.newPostRetry.hidden = true;
        newPostFields.retryPending.checked = false;
    }

    function newPostAttachments() {
        const count = Number(newPostFields.imageCount.value);
        const images = [];
        for (const image of state.selected.values()) {
            if (images.length === count) break;
            images.push(image);
        }
        return images;
    }

    function syncPostTitle() {
        const checkbox = newPostFields.useRoleTitle;
        const images = newPostAttachments();
        const role = attachedRole(images);
        if (!role && checkbox.checked) {
            checkbox.checked = false;
            newPostFields.title.value = manualPostTitle;
            resetNewPostRetry();
        }
        refs.newPostRoleTitle.hidden = !images.length;
        checkbox.disabled = !role;
        refs.newPostRoleTitleHint.textContent = role ? role : '首楼图片需来自同一个角色。';
        newPostFields.title.readOnly = checkbox.checked;
        if (checkbox.checked && newPostFields.title.value !== role) {
            newPostFields.title.value = role;
            resetNewPostRetry();
        }
    }

    function syncNewPostImages() {
        const attachCount = Number(newPostFields.imageCount.value);
        newPostFields.content.required = !attachCount;
        refs.newPostPrivacy.hidden = !attachCount;
        const remaining = state.selected.size - attachCount;
        refs.newPostImagesHelp.textContent = state.selected.size
            ? remaining ? `剩余 ${remaining} 张仍保留在选择中，可以在建帖后发到回复区。` : ''
            : '可先从图库选图，再把图片附在首楼。';
        refs.newPostImagesHelp.hidden = !refs.newPostImagesHelp.textContent;
        syncPostTitle();
    }

    function openNewPost() {
        if (state.loading || state.sending || state.checking || !delivery || !browserHooks().length) return;
        refs.newPostForm.reset();
        manualPostTitle = '';
        const preferred = state.targets.find(target => target.id === refs.targets.value)?.webhookId;
        setOptions(newPostFields.webhookId, browserHooks().map(hook => [hook.id, hookLabel(hook)]), preferred);
        syncNewPostChannel();
        const count = Math.min(state.selected.size, maxAttachments);
        const amounts = Array.from({ length: count }, (_, index) => [String(index + 1), `附上选中的前 ${index + 1} 张`]);
        if (count) amounts[count - 1][1] = count === state.selected.size ? `附上已选的 ${count} 张` : amounts[count - 1][1];
        setOptions(newPostFields.imageCount, [['0', '仅发正文'], ...amounts], String(count));
        refs.newPostImages.hidden = !count;
        syncNewPostImages();
        refs.newPostTags.open = false;
        refs.newPostSubmit.hidden = false;
        showMessage(refs.newPostStatus);
        dialogs['new-post'].showModal();
    }

    function submitNewPost(event) {
        event.preventDefault();
        if (refs.newPostSubmit.hidden || refs.newPostSubmit.disabled) return;
        const images = newPostAttachments();
        const { webhookId, title, content, tags, stripMetadata, retryPending } = newPostFields;
        const data = { webhookId: webhookId.value, title: title.value, content: content.value, tags: tags.value,
            stripMetadata: stripMetadata.checked, retryPending: retryPending.checked,
            images: images.map(({ folder, fileName }) => ({ folder, fileName })) };
        return handleConfig(refs.newPostForm, actions['close-new-post'], refs.newPostStatus, '正在创建 Discord 帖子…', async () => {
            try {
                const result = await delivery.createPost(data);
                applySettings(result);
                for (const image of images) state.selected.delete(image.src);
                renderSelection();
                dialogs['new-post'].close();
                showMessage(refs.notice, '帖子已创建并加入目标。', 'success');
                refs.notice.append(' ', link('打开新帖', result.link));
            } catch (error) {
                showMessage(refs.newPostStatus, niceError(error), 'warning');
                if (error.code === 'post-pending') {
                    refs.newPostRetry.hidden = false;
                    newPostFields.retryPending.checked = false;
                }
                if (error.code === 'post-not-saved') {
                    refs.newPostSubmit.hidden = true;
                    refs.newPostStatus.append(' ', link('打开新帖', error.link));
                }
                if (error.discordCode === 40067) refs.newPostTags.open = true;
            }
        });
    }

    async function handleConfig(form, close, status, text, action) {
        const controls = [...form.querySelectorAll('button, input, select, textarea'), close];
        for (const control of controls) control.disabled = true;
        showMessage(status, text);
        try {
            await action();
        } catch (error) {
            showMessage(status, niceError(error), 'warning');
        } finally {
            for (const control of controls) control.disabled = false;
        }
    }

    function updateWebhook(event) {
        event?.preventDefault();
        const deleting = !event;
        if (deleting && actions['remove-webhook'].textContent !== '确认移除') {
            actions['remove-webhook'].textContent = '确认移除';
            showMessage(refs.webhookStatus, '这会移除当前浏览器保存的 Webhook。', 'warning');
            return;
        }
        const data = Object.fromEntries(new FormData(refs.webhookForm));
        return handleConfig(refs.webhookForm, actions['close-webhook'], refs.webhookStatus, '正在保存…', async () => {
            const result = deleting ? await delivery.deleteWebhook(data.id) : await delivery.saveWebhook(data);
            applySettings(result);
            dialogs.webhook.close();
            showMessage(refs.notice, deleting ? 'Webhook 已移除。' : 'Webhook 已保存，可在添加帖子时复用。', 'success');
        });
    }

    function importPosts(event) {
        event.preventDefault();
        const webhookId = importFields.webhookId.value;
        const entries = importFields.links.value.split(/\r?\n/).flatMap((text, index) => {
            const value = text.trim();
            if (!value) return [];
            const url = value.match(/https:\/\/[^\s<>]+/i);
            return [{ line: index + 1, label: url ? value.slice(0, url.index).trim() : '', link: url?.[0] ?? value }];
        });
        if (!entries.length) return showMessage(refs.importStatus, '请粘贴要添加的帖子链接。', 'warning');
        return handleConfig(refs.importForm, actions['close-import'], refs.importStatus, '正在添加帖子…', async () => {
            const result = await delivery.importTargets({ webhookId, entries });
            applySettings(result);
            const summary = `添加 ${result.added} 个帖子${result.duplicates ? `，跳过 ${result.duplicates} 个重复帖子` : ''}。`;
            if (result.errors.length) {
            const invalid = new Set(result.errors.map(error => error.line));
                importFields.links.value = importFields.links.value.split(/\r?\n/).filter((_, index) => invalid.has(index + 1)).join('\n');
                const examples = result.errors.slice(0, 3).map(error => `原第 ${error.line} 行 ${error.message}`).join(' ');
                return showMessage(refs.importStatus, `${summary} ${invalid.size} 行待修正并保留在输入框内。 ${examples}`, 'warning');
            }
            dialogs.import.close();
            showMessage(refs.notice, summary, 'success');
        });
    }

    function review(items, retry = false, resendUploaded = false) {
        if (state.sending || state.checking || !items.length) return;
        const missing = items.filter(item => !item.target);
        if (missing.length) {
            const names = [...new Set(missing.map(item => item.image.role))];
            return showMessage(refs.notice, `这些角色还没配置唯一的帖子：${names.join('、')}。请添加对应帖子，或为本次上传手动选择一个帖子。`, 'warning');
        }
        const unbound = items.find(({ target }) => !hasTargetWebhook(state.targets.find(item => item.id === target.id)));
        if (unbound) return showMessage(refs.notice, `「${unbound.target.label}」未绑定 Webhook，请先在「管理帖子」里绑定。`, 'warning');
        refs.confirmList.replaceChildren(...[...groupItems(items, item => item.target.threadId).values()].map(threadItems => {
            const { target } = threadItems[0];
            const item = make('li');
            item.append(link(target.label, threadLink(target)), make('span', '', `${threadItems.length} 张`));
            return item;
        }));
        refs.confirmText.textContent = retry
            ? '请先打开下方的 Discord 帖子核对，确认上一次没有发出，再重试。只想重试其中一张时，可返回发送记录单张操作。'
            : resendUploaded ? '发送本次选中的全部图片。同一个帖子里已上传过的图片也会再发一次。'
                : '按目标帖子核对本次选中的图片，跳过已确认上传的图片。';
        if (!retry && refs.targets.value !== autoTarget && refs.folders.value) {
            const other = items.filter(item => item.image.role !== refs.folders.value).length;
            if (other) refs.confirmText.textContent += ` 已选图里有 ${other} 张来自其他角色，也会发到同一个帖子。`;
        }
        refs.confirmButton.textContent = retry ? `确认没发出，重试 ${items.length} 张` : resendUploaded ? '确认上传全部' : '核对并上传';
        refs.deliveryMode.hidden = items.length < 2;
        refs.batchHint.hidden = !usesBatchMode();
        refs.metadataOption.hidden = retry;
        refs.stripMetadata.checked = true;
        state.draft = { items: resendUploaded ? items.map(item => ({ ...item, resendUploaded: true })) : items, retry };
        dialogs.confirm.returnValue = '';
        dialogs.confirm.showModal();
    }

    function usesBatchMode() {
        return !refs.deliveryMode.hidden && refs.confirmForm.elements.deliveryMode.value === 'batch';
    }

    function planned(images = [...state.selected.values()]) {
        const chosen = refs.targets.value;
        const target = state.targets.find(item => item.id === chosen);
        return images.map(image => {
            return { image, target: chosen === autoTarget ? matchingTarget(state.targets, image.folder, image.source, image.role) : target };
        });
    }

    function renderResults(recent = state.results) {
        refs.resultsSection.hidden = !state.results.length;
        const pendingCount = state.results.filter(result => result.pending).length;
        actions['retry-pending'].hidden = pendingCount === 0;
        actions['retry-pending'].disabled = state.sending;
        actions['retry-pending'].textContent = `核对后重试 ${pendingCount} 张`;
        const rows = [...recent].reverse().map(result => {
            const row = make('li');
            const title = make('span', 'bd-result-name', `${result.image.role} · ${result.target.label}`);
            title.title = result.image.fileName;
            row.append(title);
            if (result.link) row.append(link(result.status === 'duplicate' ? '已发过 · 查看' : '已发送 · 查看', result.link));
            if (result.error) row.append(make('span', 'bd-result-error', result.error));
            if (result.pending) {
                const retry = make('button', 'bd-text', '核对后重试');
                retry.type = 'button';
                retry.disabled = state.sending;
                retry.addEventListener('click', () => review([result], true));
                row.append(link('打开帖子核对', threadLink(result.target)), retry);
            }
            return row;
        });
        if (recent === state.results) refs.results.replaceChildren(...rows);
        else refs.results.prepend(...rows);
    }

    function setSending(sending, automatic = false) {
        state.sending = sending;
        state.automaticSend = sending && automatic;
        for (const action of ['add', 'edit', 'refresh', 'webhooks', 'sync', 'backup', 'network']) actions[action].disabled = sending;
        syncPostActions();
        refs.targets.disabled = sending || !state.targets.length;
        renderSelection();
        renderResults();
    }

    async function upload({ items, retry, stripMetadata, together, automatic = false, scheduled = false, archiveCurrent }) {
        if (state.sending || state.checking) return;
        if (!retry && !automatic) state.results = [];
        setSending(true, automatic);
        let successful = 0;
        let duplicates = 0;
        let completed = 0;
        let stopped = false;
        let syncDeferred = false;
        let receiptWarning = false;
        let syncIssue = '';
        let skippedPending = 0;
        let summary;
        const completedResults = [];
        const replies = new Set();
        const batches = makeBatches(items, together, retry, stripMetadata);
        try {
            for (let index = 0; index < batches.length && !stopped; index++) {
                const batch = batches[index];
                const { target } = batch[0];
                const range = batch.length === 1 ? `${completed + 1}` : `${completed + 1}–${completed + batch.length}`;
                showMessage(refs.notice, `正在处理 ${range} / ${items.length} · ${target.label}`);
                const images = batch.map(({ image }) => ({ folder: image.folder, fileName: image.fileName,
                    ...(image.archiveMark && { expectedRawHash: image.archiveMark.rawHash,
                        ...(image.archiveMark.priorThreads && { priorThreads: image.archiveMark.priorThreads }) }) }));
                const destination = { targetId: target.id, threadId: target.threadId, retryPending: retry,
                    stripMetadata: retry ? (batch[0].stripMetadata ?? stripMetadata) : stripMetadata,
                    resendUploaded: batch[0].resendUploaded === true, scheduled,
                    ...(archiveCurrent && images.some(image => image.expectedRawHash)
                        && delivery.getNetworkMode() === 'browser' && { archiveCurrent }) };
                let results;
                try {
                    if (batch.length === 1) {
                        results = [await delivery.send({ ...destination, ...images[0] })];
                    } else {
                        ({ results } = await delivery.sendBatch({ ...destination, images }));
                    }
                    if (!Array.isArray(results) || results.length !== batch.length) throw new Error('酒馆返回的上传结果不完整，请打开帖子核对。');
                } catch (error) {
                    if (error.code === 'split-batch' && batch.length > 1) {
                        const middle = Math.ceil(batch.length / 2);
                        batches.splice(index, 1, batch.slice(0, middle), batch.slice(middle));
                        index--;
                        continue;
                    }
                    if (isSyncError(error)) {
                        stopped = true;
                        syncIssue = niceError(error);
                        break;
                    }
                    results = batch.map(() => ({ error: niceError(error), code: error.code, httpStatus: error.status }));
                    stopped = error.code === 'archive-changed' || error.name === 'TimeoutError' || error instanceof TypeError || error.code === 'relay-inspection-failed';
                }
                const recent = results.map((result, position) => {
                    const item = batch[position];
                    if (result.syncDeferred) syncDeferred = true;
                    if (result.receiptWarning) {
                        receiptWarning = true;
                        stopped = true;
                    }
                    if (result.status === 'duplicate') duplicates++;
                    if (result.status === 'sent') {
                        successful++;
                        replies.add(result.link);
                    }
                    if (result.status && !automatic) state.selected.delete(item.image.src);
                    if (result.httpStatus === 429 || result.code === 'pending') stopped = true;
                    if (result.code === 'pending-existing') skippedPending++;
                    return { ...item, ...result, stripMetadata: item.stripMetadata ?? stripMetadata,
                        pending: result.code === 'pending' || result.code === 'pending-existing' };
                });
                if (retry) {
                    const attempted = new Set(batch);
                    state.results = state.results.filter(result => !attempted.has(result));
                }
                state.results.push(...recent);
                completedResults.push(...recent);
                completed += batch.length;
                renderSelection();
                if (retry) renderResults();
                else renderResults(recent);
            }
        } finally {
            setSending(false);
            refreshPendingBadges(true);
            const failed = items.length - successful - duplicates;
            summary = [successful && `已发送 ${successful} 张，${replies.size} 条评论`, duplicates && `已发过 ${duplicates} 张`,
                skippedPending && `${skippedPending} 张有待确认记录，可在发送记录里核对后重试`,
                failed > skippedPending && `${failed - skippedPending} 张未完成${stopped ? (automatic ? '，其余图片仍保留在待发标记' : '，其余图片仍保留在选择列表') : ''}`, syncIssue,
                syncDeferred && successful && '发送记录留在本机，同步恢复后会补传。',
                receiptWarning && 'Discord 已确认收到，但发送记录保存失败。可在发送记录中打开对应回复。'].filter(Boolean).join(' · ');
            showMessage(refs.notice, summary, failed || syncDeferred || receiptWarning ? 'warning' : 'success');
        }
        return { results: completedResults, summary, syncIssue, failed: completedResults.length !== items.length || completedResults.some(result => !result.status || result.receiptWarning) };
    }

    function availableMarkedTargets(targets = state.targets) {
        return targets.filter(target => !target.id.startsWith('legacy:'));
    }

    function readMarkedQueues() {
        try { return delivery?.readMarkedQueues() ?? []; }
        catch { return []; }
    }

    function markedTarget() {
        return markedFields.targetId.value === autoTarget ? roleDistributionTarget : availableMarkedTargets().find(target => target.id === markedFields.targetId.value);
    }

    function markedQueue(queues, target) {
        return target && queues.find(queue => queue.targetId === target.id && queue.threadId === target.threadId);
    }

    function renderMarkedForm(message) {
        const target = markedTarget();
        const queue = markedQueue(state.marked, target);
        const role = markedFields.role.value;
        const count = queue?.images.length ?? 0;
        const byRole = target?.id === autoTarget;
        const visibleTargets = availableMarkedTargets();
        const routes = byRole ? groupMarkedDestinations(visibleTargets, queue?.images ?? []) : null;
        const rules = (queue?.rules ?? []).map(rule => {
            const labelText = rule.source === 'all' ? '全部来源' : imageSourceLabel(rule.source,
                state.images.find(image => image.source === rule.source)?.sourceLabel);
            const title = (rule.role || '全部角色') + ' · ' + labelText;
            const row = make('li');
            const controls = make('div', 'bd-marked-rule-controls');
            const label = make('label', 'bd-muted');
            const cleanup = make('input', 'bd-checkbox');
            cleanup.type = 'checkbox';
            cleanup.checked = rule.deleteAfterSend === true;
            cleanup.disabled = state.queueBusy;
            cleanup.setAttribute('aria-label', `${title}，发送成功后删除酒馆原图`);
            const checkmark = make('span', 'bd-checkmark');
            checkmark.setAttribute('aria-hidden', 'true');
            label.append(cleanup, checkmark, make('span', '', '发送后删除原图'));
            cleanup.addEventListener('change', () => void changeMarkedQueue('rule-delete', { ...rule, deleteAfterSend: cleanup.checked }));
            const history = make('label', 'bd-muted');
            const clearHistory = make('input', 'bd-checkbox');
            clearHistory.type = 'checkbox';
            clearHistory.checked = cleanup.checked && rule.clearReceiptAfterDelete === true;
            clearHistory.disabled = state.queueBusy || !cleanup.checked;
            clearHistory.setAttribute('aria-label', `${title}，删图后清理上传记录`);
            const historyMark = make('span', 'bd-checkmark');
            historyMark.setAttribute('aria-hidden', 'true');
            history.append(clearHistory, historyMark, make('span', '', '删图后清理上传记录'));
            clearHistory.addEventListener('change', () => void changeMarkedQueue('rule-receipts', { ...rule, clearReceiptAfterDelete: clearHistory.checked }));
            const remove = make('button', 'bd-text', '移除');
            remove.type = 'button';
            remove.disabled = state.queueBusy;
            remove.setAttribute('aria-label', `移除追踪规则 ${title}`);
            remove.addEventListener('click', () => void changeMarkedQueue('remove-rule', rule));
            controls.append(label, history, remove);
            row.append(make('span', '', title), controls);
            return row;
        });
        refs.markedRules.replaceChildren(...rules);
        refs.markedRules.hidden = !rules.length;
        refs.markedDeleteHelp.hidden = !queue?.rules.some(rule => rule.deleteAfterSend);
        const rows = [roleDistributionTarget, ...visibleTargets].flatMap(item => {
            const listed = markedQueue(state.marked, item);
            if (!listed) return [];
            const row = make('li');
            const open = make('button', 'bd-text', item.label);
            open.type = 'button';
            open.disabled = state.queueBusy;
            open.setAttribute('aria-pressed', String(item.id === target?.id));
            open.addEventListener('click', () => {
                markedFields.targetId.value = item.id;
                renderMarkedForm();
                markedFields.targetId.parentElement.querySelector('summary').focus();
            });
            row.append(open, make('span', 'bd-muted', `${listed.images.length} 张 · ${listed.enabled ? '自动发送已开启' : '自动发送已暂停'}`));
            return [row];
        });
        refs.markedOverview.replaceChildren(...rows);
        refs.markedOverview.hidden = !rows.length;
        const awaitingCleanup = queue?.cleanup?.length ?? 0;
        const progress = routes?.size
            ? [...routes].map(([post, images]) => post ? `${post.label} ${images.length} / ${maxAttachments} 张${hasTargetWebhook(post) ? '' : ' · 待绑定 Webhook'}` : `${images.length} 张待分配帖子`).join(' · ')
            : byRole ? '0 张待发' : `${count} / ${maxAttachments} 张待发${target && !hasTargetWebhook(target) ? ' · 待绑定 Webhook' : ''}`;
        const otherDevice = !delivery.canRunMarkedQueues();
        const unlocked = renderSyncEntry();
        const mode = !queue ? (rows.length ? '请选择上方已有队列，或先标记图片' : '先标记图片或添加追踪规则') : queue.enabled ? '自动发送已开启' : '自动发送已暂停';
        refs.markedTracking.textContent = progress + ' · ' + mode + (awaitingCleanup ? ` · ${awaitingCleanup} 张待清理` : '')
            + (otherDevice ? (unlocked ? ' · 由另一台设备自动发送，可在「跨设备同步」中切换' : ' · 非本机执行') : '');
        refs.markedRoutingHelp.hidden = !byRole;
        refs.markedNetworkHelp.textContent = delivery.serverRunsMarked()
            ? '由 VPS 检查队列，关闭页面后也会继续。'
            : '关闭图库窗口后，保持酒馆页面在前台，浏览器才会检查队列。';
        const changed = changedArchiveRoutes(queue, visibleTargets).length;
        if (changed) {
            refs.markedTracking.textContent += ' · ' + changed + ' 张星绘图的目标帖已变更，未自动改投。请回原存档点「恢复待发队列」确认。';
        }
        actions['resume-marked'].disabled = state.queueBusy || !queue || (queue.enabled === true && !changed);
        actions['pause-marked'].disabled = state.queueBusy || !queue?.enabled;
        for (const field of [markedFields.targetId, markedFields.source]) field.disabled = state.queueBusy;
        dropdownPickers.get(markedFields.targetId)?.sync();
        dropdownPickers.get(markedFields.source)?.sync();
        markedRolePicker.setDisabled(state.queueBusy);
        actions['mark-selected'].disabled = state.queueBusy || !target || !marksFor([...state.selected.values()], markedFields.source.value).length;
        actions['mark-role'].disabled = state.queueBusy || !target || !role;
        actions['send-marked'].textContent = byRole ? '现在发送（每帖最多 10 张）' : '现在发送（最多 10 张）';
        const canSend = byRole ? [...routes].some(([post, images]) => images.length && hasTargetWebhook(post)) : hasTargetWebhook(target);
        actions['send-marked'].disabled = state.queueBusy || otherDevice || !count || !canSend;
        actions['clear-marked'].disabled = state.queueBusy || !count;
        actions['remove-marked-queue'].disabled = state.queueBusy || !queue;
        // New devices can have no local posts yet. Keep the sync action
        // outside the form so that reconnecting never submits a queue action.
        refs.markedForm.hidden = !visibleTargets.length;
        const issue = state.markedSyncIssue ? (unlocked ? state.markedSyncIssue : '队列连接暂不可用，请稍后重试。') : '';
        showMessage(refs.markedNotice, message ?? (issue || queue?.issue || delivery.markedRuntimeIssue()), message ? '' : 'warning');
    }

    function setMarkedTargets(preferred) {
        setOptions(markedFields.targetId, [roleDistributionTarget, ...availableMarkedTargets()].map(target => [target.id, target.label]), preferred);
    }

    function openMarkedQueues() {
        state.marked = readMarkedQueues();
        const targets = availableMarkedTargets();
        const preferred = targets.some(target => target.id === refs.targets.value) ? refs.targets.value : autoTarget;
        setMarkedTargets(preferred);
        markedFields.source.value = refs.source.value;
        const roles = [...galleryRoles(state.images, 'all').keys()].map(name => [`role:${name}`, name]);
        const current = refs.folders.value ? `role:${refs.folders.value}` : '';
        setOptions(markedFields.role, [['', '请选择角色'], [allTrackedRoles, '全部角色'], ...roles], current);
        markedRolePicker.sync();
        renderMarkedForm();
        dialogs.marked.returnValue = '';
        dialogs.marked.showModal();
        if (delivery.getNetworkMode() !== 'browser') {
            void delivery.refreshRuntime().then(() => {
                if (!dialogs.marked.open || state.queueBusy) return;
                state.marked = readMarkedQueues();
                renderMarkedForm();
            }).catch(error => {
                if (dialogs.marked.open) showMessage(refs.markedNotice, niceError(error), 'warning');
            });
        }
    }

    async function changeMarkedQueue(action, changedRule) {
        const target = markedTarget();
        if (state.queueBusy || !target) return;
        const roleOption = markedFields.role.value;
        const role = roleOption === allTrackedRoles ? '' : roleOption.slice('role:'.length);
        const source = markedFields.source.value;
        state.queueBusy = true;
        renderMarkedForm();
        let message;
        let failed = false;
        try {
            // Opening the gallery aborts the same tab's receipt scan. Let its
            // queue lock go before applying a pause, even if reads are slow.
            if (backgroundQueue?.signal.aborted) await backgroundDone;
            await delivery.withMarkedQueues(async (queues, save, excluded) => {
                let queue = markedQueue(queues, target);
                if (action === 'pause' || action === 'resume') {
                    // Use the locked, freshly read queue, not a possibly stale dialog.
                    state.marked = queues;
                    if (!queue) throw new Error('这条待发队列已移除，请重新选择。');
                    const resume = action === 'resume';
                    const targets = availableMarkedTargets();
                    const changed = resume && changedArchiveRoutes(queue, targets).length;
                    if (changed) {
                        const archive = currentArchive();
                        const candidates = visibleRouteChanges(queue, targets, archive, excluded);
                        if (candidates.length) {
                            if (!delivery.canRunMarkedQueues()) throw new Error('请在负责自动发送的设备上确认改投。');
                            // Do not add a permanent control: the existing Resume
                            // button offers a scoped confirmation only on demand.
                            const groups = new Map();
                            for (const {image, from, to} of candidates) {
                                const prior = targets.find(item => item.threadId === from);
                                const route = image.role + '：' + (prior?.label || '原帖') + ' (' + from + ') → ' + to.label + ' (' + to.threadId + ')';
                                groups.set(route, (groups.get(route) ?? 0) + 1);
                            }
                            const details = [...groups].map(([route, count]) => route + '，' + count + ' 张').join('\n');
                            const consent = routeConsent(queue, candidates);
                            const cleanup = queue.cleanup?.length || queue.rules.some(rule => rule.deleteAfterSend);
                            const question = '目标帖已变更。确认将「按角色分发」中当前存档的以下星绘图改投新帖' + (queue.enabled ? '？' : '并恢复待发队列？')
                                + '\n' + details + '\n只改投核实原图未变、原帖及新帖都没有已发或待核对记录的图片。其余标记不改投。'
                                + '\n同帖满 ' + maxAttachments + ' 张可发图片后可能立即发送。' + (cleanup ? '已开启的自动删图规则也会继续执行。' : '')
                                + (queue.issue ? '\n上次提示：' + queue.issue : '');
                            if (!window.confirm(question)) return;
                            const result = await save(queues, { archive, consent });
                            state.marked = queues;
                            state.markedSyncIssue = '';
                            message = [result.moved ? '已改投 ' + result.moved + ' 张，待发队列已开启' : '未改投，队列状态不变',
                                result.receipts && result.receipts + ' 张在原帖或新帖有已发或待确认记录，请先核对',
                                result.unavailable && result.unavailable + ' 张原图已变化、不可读或未绑定 Webhook',
                                changed > candidates.length && (changed - candidates.length) + ' 张需回原存档核对'].filter(Boolean).join(' · ');
                            if (result.moved) { kickQueue(); return; }
                            // A failed retarget is not permission to resume. Re-read the
                            // queue (the relay returns new objects) and separately offer
                            // normal resume for unaffected pictures or active tracking.
                            queue = markedQueue(queues, target);
                            if (!queue || queue.enabled || (queue.images.length <= candidates.length
                                && !queue.rules.length && !queue.cleanup?.length)) return;
                        }
                        if (queue.enabled) {
                            message = '目标帖已变更。请回到对应的原存档，确认原图可见后再点「恢复待发队列」。';
                            return;
                        }
                    }
                    if (Boolean(queue.enabled) === resume) return;
                    if (resume && (changed || queue.images.length >= maxAttachments || queue.rules.length || queue.cleanup?.length)) {
                        const cleanup = queue.cleanup?.length || queue.rules.some(rule => rule.deleteAfterSend);
                        const note = cleanup ? '已开启的自动删图规则也会继续执行。' : '';
                        const issue = queue.issue ? '上次提示：' + queue.issue + '\n' : '';
                        const question = `恢复「${target.label}」的待发队列？当前有 ${queue.images.length} 张待发。\n${issue}恢复后会继续追踪，同一帖子满 ${maxAttachments} 张可发图片时可能立即分批发送。${note}`;
                        const reason = message ? message + '。\n仅恢复其他可发送的图片和规则。\n' : '';
                        if (!window.confirm(reason + question + (changed ? '\n目标帖已变更的图片本次不改投，请回原存档另行确认。' : ''))) return;
                    }
                    queue.enabled = resume;
                    if (resume) queue.issue = '';
                    message = resume ? (message ? '已恢复待发队列，未改投受阻图片。' : '已恢复待发队列。') : '已暂停待发队列，图片和追踪规则均已保留。';
                } else if (action === 'remove-queue') {
                    if (queue) queues.splice(queues.indexOf(queue), 1);
                    message = '已清空当前队列的待发标记并停止追踪。';
                } else if (action === 'clear') {
                    if (queue) clearMarks(queue);
                    message = '已清空当前队列的待发标记。追踪规则和自动发送设置已保留。';
                } else {
                    if (!queue) {
                        queue = { targetId: target.id, threadId: target.threadId, enabled: false, images: [], rules: [] };
                        queues.push(queue);
                    }
                    if (action === 'selected') {
                        const selected = marksFor([...state.selected.values()], source);
                        const permitted = selected.filter(image => !excluded.has(image.src));
                        const targets = availableMarkedTargets();
                        const items = permitted.map(image => ({ image, target: target.id === autoTarget ? markedDestination(targets, image) : target }));
                        const { uploaded, unverified } = await delivery.findUploaded(items.filter(item => item.target));
                        const added = addMarks(queue, permitted.filter(image => !uploaded.has(image.src) && !unverified.has(image.src)));
                        const skipped = permitted.length - added;
                        const exempt = selected.length - permitted.length;
                        message = `已标记 ${added} 张${skipped ? `，跳过 ${skipped} 张重复或待核对的图片` : ''}${exempt ? `，另有 ${exempt} 张已设置跳过自动发送` : ''}。`;
                    } else if (action === 'role') {
                        if (!roleOption) throw new Error('请选择追踪角色。');
                        const { images, failed } = await fetchGallery(role ? new Set([role]) : undefined);
                        if (failed) throw new Error('角色图库尚未完整读取，请稍后重新开启追踪。');
                        message = trackRole(queue, role, source, [...images, ...archiveImages]) ? `已开始追踪${role || '全部角色'}的新图。` : '这个角色范围和图片来源已在追踪。';
                        baselineArchive([queue], currentArchive());
                    } else if (action === 'remove-rule') {
                        removeTrackedRule(queue, changedRule);
                        message = '已移除追踪规则，已经标记的图片仍在队列里。';
                    } else if (action === 'rule-delete' || action === 'rule-receipts') {
                        const rule = queue.rules.find(item => item.role === changedRule.role && item.source === changedRule.source);
                        if (!rule) throw new Error('这条追踪规则已移除。');
                        if (action === 'rule-delete') {
                            rule.deleteAfterSend = changedRule.deleteAfterSend;
                            if (!rule.deleteAfterSend) delete rule.clearReceiptAfterDelete;
                            cancelDisabledCleanup(queue);
                            message = rule.deleteAfterSend ? '已开启发送后删除酒馆原图。' : '已关闭这条规则的自动删除。';
                        } else {
                            rule.clearReceiptAfterDelete = rule.deleteAfterSend && changedRule.clearReceiptAfterDelete;
                            message = rule.clearReceiptAfterDelete ? '这条规则会在自动删图后清理上传记录。' : '已关闭这条规则的上传记录清理。';
                        }
                    } else throw new Error('未知的队列操作。');
                }
                if (queue && ['selected', 'resume'].includes(action) && delivery.getNetworkMode() === 'browser') {
                    await flushArchiveVisibility(queues, save);
                    await bindArchiveMarks([queue], currentArchive(), availableMarkedTargets(), excluded, delivery.hashArchiveOriginal);
                }
                await save(queues);
                state.marked = queues;
                state.markedSyncIssue = '';
                if (queue?.enabled) kickQueue();
            });
        } catch (error) {
            failed = true;
            state.marked = readMarkedQueues();
            message = niceError(error);
            if (isSyncError(error)) state.markedSyncIssue = message;
        } finally {
            state.queueBusy = false;
            renderSelection();
            renderMarkedForm(message);
            if (failed) showMessage(refs.markedNotice, message, 'warning');
        }
    }

    async function completeMarkedCleanup(active, queues, save, interrupted, currentStarMap) {
        const removed = new Set();
        const plans = [];
        const ledger = delivery.getNetworkMode() === 'managed' ? 'managed' : 'personal';
        let issue = '';
        let deleteMediaFromServer;
        for (const { target, queue } of active) {
            if (interrupted()) break;
            const candidates = readyForCleanup(queue, queues, target).filter(image => inCurrentArchive(image, currentStarMap));
            if (!candidates.length) continue;
            const includeKeys = candidates.some(image => clearsReceiptAfterDelete(queue, image));
            const checked = await delivery.findUploaded(candidates.map(image => ({ image, target })), includeKeys);
            plans.push({ queue, candidates, ...checked });
        }
        for (const { queue, candidates, uploaded, unverified } of plans) {
            if (interrupted()) break;
            try {
                for (const image of candidates) {
                    if (interrupted()) break;
                    if (removed.has(image.src) || unverified.has(image.src) || (image.archiveMark && !currentStarMap.isCurrent())) continue;
                    if (uploaded.has(image.src)) {
                        deleteMediaFromServer ??= (await import('/scripts/chats.js')).deleteMediaFromServer;
                        if (interrupted()) break;
                        if (!await delivery.mayDeleteMarkedImage(image.src)) continue;
                        if (interrupted()) break;
                        const keys = [];
                        for (const plan of plans) {
                            const sent = plan.candidates.find(candidate => candidate.src === image.src);
                            if (!sent || !plan.uploaded.has(image.src) || !clearsReceiptAfterDelete(plan.queue, sent)) continue;
                            const confirmed = plan.receiptKeys.get(image.src);
                            if (!confirmed?.length) throw new Error('无法核对要清理的上传记录，已保留原图。');
                            keys.push(...confirmed);
                        }
                        if (keys.length) {
                            queue.receiptCleanup ??= {};
                            queue.receiptCleanup[ledger] = [...new Set([...(queue.receiptCleanup[ledger] ?? []), ...keys])];
                            await save(queues);
                            if (interrupted() || !await delivery.mayDeleteMarkedImage(image.src)) break;
                        }
                        if (image.archiveMark && !currentStarMap.isCurrent()) break;
                        const path = galleryImagePath(image.folder, image.fileName, false);
                        if (!await deleteMediaFromServer(path, true)) throw new Error('已发送到 Discord，删除原图失败。请核对图库后恢复队列。');
                        removed.add(image.src);
                        forgetCleanup(queues, new Set([image.src]));
                    } else {
                        // The current file no longer matches the receipt for this destination.
                        forgetCleanup([queue], new Set([image.src]));
                    }
                    await save(queues);
                }
            } catch (error) {
                if (isSyncError(error)) {
                    issue = state.markedSyncIssue = niceError(error);
                    break;
                }
                queue.enabled = false;
                queue.issue = niceError(error);
                issue = queue.issue;
                await save(queues);
            }
        }
        const enabledQueues = queues.filter(queue => queue.enabled);
        const ids = [...new Set(enabledQueues.flatMap(queue => queue.receiptCleanup?.[ledger] ?? []))];
        if (ids.length && !interrupted()) {
            try {
                for (let offset = 0; offset < ids.length; offset += 5_000) await delivery.pruneMissingReceipts(ids.slice(offset, offset + 5_000));
                for (const queue of enabledQueues) {
                    if (queue.receiptCleanup) delete queue.receiptCleanup[ledger];
                }
                await save(queues);
            } catch (error) {
                issue ||= niceError(error);
            }
        }
        if (removed.size) {
            legacyImages = legacyImages.filter(image => !removed.has(image.src));
            archiveImages = archiveImages.filter(image => !removed.has(image.src));
            try { await intake?.removeMissing([...removed]); }
            catch (error) { issue ||= niceError(error); }
            state.images = state.images.filter(image => !removed.has(image.src));
            for (const src of removed) state.selected.delete(src);
            updateRoleOptions();
            renderTargets();
            renderGallery();
        }
        if (issue || removed.size) showMessage(refs.notice, issue || `发送已确认，已删除 ${removed.size} 张酒馆原图。`, issue ? 'warning' : 'success');
    }

    async function processMarkedQueues(manualTarget, scanBai = false) {
        if (!manualTarget && backgroundQueue) return;
        const controller = manualTarget ? null : new AbortController();
        const startedWithArchive = archiveEpoch;
        const interrupted = () => controller?.signal.aborted || archiveEpoch !== startedWithArchive || Object.values(dialogs).some(dialog => dialog.open)
            || (!manualTarget && (main.open || document.hidden || (!navigator.locks && !document.hasFocus())));
        const occupied = () => state.queueBusy || state.loading || state.sending || state.checking;
        if (occupied() || interrupted()) return;
        let release;
        if (controller) {
            backgroundQueue = controller;
            backgroundDone = new Promise(resolve => { release = resolve; });
        }
        try {
            if (!delivery) {
                try { await connectedDelivery(); } catch { return; }
            }
            if (occupied() || interrupted()) return;
            if (!manualTarget && delivery.serverRunsMarked()) return;
            const needsCheck = queue => queue.enabled && (queue.rules.length || queue.images.length >= maxAttachments
                || (archiveChatId && queue.images.some(image => image.source === 'starmap' && !image.archiveMark && image.chatId === archiveChatId))
                || queue.cleanup?.length || queue.receiptCleanup?.[delivery.getNetworkMode() === 'managed' ? 'managed' : 'personal']?.length);
            // On the periodic pass, a paired sender must see queues resumed on
            // another device even if its last local snapshot showed no work.
            if (!manualTarget && !(scanBai && delivery.isSyncPaired()) && !readMarkedQueues().some(needsCheck)) return;
            const settings = await getSettings();
            if (occupied() || interrupted() || (!manualTarget && delivery.serverRunsMarked())) return;
            if (settings?.syncWarning) {
                state.markedSyncIssue = settings.syncWarning;
                showMessage(refs.notice, state.markedSyncIssue, 'warning');
                return;
            }
            const snapshot = readMarkedQueues();
            if (!manualTarget && !snapshot.some(needsCheck)) return;
            const targets = availableMarkedTargets(settings?.targets);
            const activeQueues = queues => [roleDistributionTarget, ...targets].map(target => markedQueue(queues, target)).filter(Boolean);

            let scanFailed = Boolean(state.galleryIssue);
            if (scanBai && snapshot.some(queue => queue.enabled && queue.rules.some(rule => ['all', 'bai'].includes(rule.source)))) {
                const scanned = await fetchGallery(undefined, controller?.signal).catch(() => null);
                scanFailed = !scanned || Boolean(scanned.failed);
                if (!scanFailed && !interrupted()) {
                    legacyImages = scanned.images;
                    loadedLegacy = true;
                    updateSourceOptions();
                }
            }
            const gallery = { images: state.images };
            if (occupied() || interrupted()) return;
            if (settings) {
                state.targets = settings.targets;
                state.webhooks = settings.webhooks;
            }
            if (manualTarget) {
                state.queueBusy = true;
                renderSelection();
            }
            await delivery.withMarkedQueues(async (queues, save, excluded) => {
                if (interrupted()) return;
                state.markedSyncIssue = '';
                const active = activeQueues(queues);
                const currentStarMap = currentArchive();
                if (delivery.getNetworkMode() === 'browser') await flushArchiveVisibility(queues, save);
                for (const queue of active) {
                    if (!manualTarget && queue.enabled && collectTrackedMarks(queue, gallery.images.filter(image => image.source === 'starmap'
                        ? inCurrentArchive(image, currentStarMap) : ['generated', 'folder'].includes(image.kind) || image.source === 'bai'), excluded)) await save(queues);
                }
                if (delivery.getNetworkMode() === 'browser') {
                    const eligible = active.filter(queue => manualTarget ? queue.targetId === manualTarget.id : queue.enabled);
                    if (await bindArchiveMarks(eligible, currentStarMap, targets, excluded, delivery.hashArchiveOriginal, controller?.signal)) {
                        await save(queues);
                    }
                }
                const dispatches = markedDispatches(active, targets).filter(({ target }) => hasTargetWebhook(target));
                const waiting = new Map();
                const waitFor = (queue, detail) => {
                    if (!waiting.has(queue)) waiting.set(queue, []);
                    waiting.get(queue).push(detail);
                };
                for (const { target, queue, routePaths } of dispatches) {
                    if (interrupted()) break;
                    if (manualTarget && queue.targetId !== manualTarget.id) continue;
                    if (!manualTarget && !queue.enabled) continue;
                    try {
                        do {
                            const route = queue.images.filter(image => !routePaths || routePaths.has(image.src));
                            const allowed = new Set(route.filter(image => !excluded.has(image.src)
                                && archiveEligible(image, currentStarMap, target, delivery.supportsArchiveChecks())));
                            const before = queue.images.length;
                            let plan;
                            try {
                                plan = await planMarkedBatch(queue, target, delivery, maxAttachments, Boolean(manualTarget), image => allowed.has(image), controller?.signal);
                            } catch (error) {
                                // No upload was attempted. A temporary read timeout is not
                                // an ambiguous send; keep other destinations independent.
                                if (manualTarget || error.name !== 'TimeoutError') throw error;
                                waitFor(queue, target.label + '：核对超时，稍后再查');
                                break;
                            }
                            if (interrupted()) break;
                            const { items, blocked } = plan;
                            if (!items.length) {
                                const changed = routePaths ? changedArchiveRoutes({ ...queue, images:route }, targets).length : 0;
                                const unavailable = route.length - allowed.size - changed;
                                if (blocked || unavailable || changed) {
                                    const held = [changed && (changed + ' 张目标帖已变更，回原存档点「恢复待发队列」确认'), blocked && `${blocked} 张待核对或无法读取`, unavailable && `${unavailable} 张已跳过或需回原存档核对`].filter(Boolean);
                                    const detail = target.label + '：' + held.join('，');
                                    if (!manualTarget) waitFor(queue, detail);
                                    showMessage(refs.notice, detail, 'warning');
                                }
                                if (queue.images.length !== before) await save(queues);
                                break;
                            }
                            if (routePaths) pinMarkedRoutes(items);
                            await save(queues);
                            if (interrupted() || (!manualTarget && occupied())) break;
                            const outcome = await upload({ items, retry: false, stripMetadata: true, together: true, automatic: true, scheduled: true, archiveCurrent: currentStarMap.isCurrent });
                            if (outcome.syncIssue) {
                                state.markedSyncIssue = outcome.syncIssue;
                                return;
                            }
                            if (!manualTarget) rememberSentForCleanup(queue, outcome.results);
                            const finished = new Set(outcome.results.filter(result => result.status).map(result => result.image.src));
                            queue.images = queue.images.filter(image => !finished.has(image.src));
                            if (outcome.failed && outcome.results.length && outcome.results.every(result => result.code === 'archive-changed')) {
                                waitFor(queue, target.label + '：原图已变化，待重新核对');
                                await save(queues);
                                break; // Wait for a real event or the periodic pass; do not spin on flapping originals.
                            }
                            queue.issue = outcome.failed ? outcome.summary || '队列有图片未完成，请核对发送记录。' : '';
                            if (outcome.failed) queue.enabled = false;
                            await save(queues);
                            if (outcome.failed) break;
                        } while (!manualTarget && !interrupted() && queue.images.length >= maxAttachments);
                    } catch (error) {
                        if (interrupted()) break;
                        if (isSyncError(error)) throw error;
                        queue.enabled = false;
                        queue.issue = niceError(error);
                        showMessage(refs.notice, queue.issue, 'warning');
                        await save(queues);
                    }
                }
                if (!manualTarget && !interrupted()) {
                    // A held image is not a delivery failure. Keep it marked and
                    // let other ready posts run; never auto-resume a failed queue.
                    let changed = false;
                    for (const queue of active) {
                        if (!queue.enabled) continue;
                        const held = waiting.get(queue);
                        const issue = held ? '等待补齐可发图片：' + held.join(' · ') : '';
                        if (queue.issue !== issue && (held || queue.issue?.startsWith('等待补齐可发图片：'))) {
                            queue.issue = issue;
                            changed = true;
                        }
                    }
                    if (changed) await save(queues);
                }
                if (!manualTarget && !interrupted() && !scanFailed) {
                    const cleanup = markedDispatches(active, targets).filter(({ target }) => hasTargetWebhook(target));
                    await completeMarkedCleanup(cleanup, queues, save, interrupted, currentStarMap);
                }
            }, { automatic: true });
        } catch (error) {
            if (!interrupted()) {
                if (isSyncError(error)) state.markedSyncIssue = niceError(error);
                showMessage(refs.notice, niceError(error), 'warning');
            }
        } finally {
            if (manualTarget) state.queueBusy = false;
            if (controller) {
                backgroundQueue = null;
                release();
                if (queueWakePending) {
                    queueWakePending = false;
                    kickQueue();
                }
            }
            state.marked = readMarkedQueues();
            renderSelection();
            if (refreshAfterQueue && !state.queueBusy && !state.sending) {
                refreshAfterQueue = false;
                if (main.open) void refresh({ followChat: true });
            }
        }
    }

    actions.refresh.addEventListener('click', () => {
        void prepareIntake().then(source => source.read({ reconnect: true })).catch(intakeError);
        void refresh({ forceScan: true });
    });
    actions['marked-queues'].addEventListener('click', openMarkedQueues);
    refs.markedForm.addEventListener('submit', event => event.preventDefault());
    markedFields.targetId.addEventListener('change', () => renderMarkedForm());
    markedFields.source.addEventListener('change', () => renderMarkedForm());
    markedFields.role.addEventListener('change', () => renderMarkedForm());
    actions['resume-marked'].addEventListener('click', () => void changeMarkedQueue('resume'));
    actions['pause-marked'].addEventListener('click', () => void changeMarkedQueue('pause'));
    actions['mark-selected'].addEventListener('click', () => void changeMarkedQueue('selected'));
    actions['mark-role'].addEventListener('click', () => void changeMarkedQueue('role'));
    actions['clear-marked'].addEventListener('click', () => void changeMarkedQueue('clear'));
    actions['remove-marked-queue'].addEventListener('click', () => void changeMarkedQueue('remove-queue'));
    actions['send-marked'].addEventListener('click', () => {
        const target = markedTarget();
        if (!target) return;
        dialogs.marked.close('send');
        void processMarkedQueues(target);
    });

    actions['open-intake'].addEventListener('click', () => {
        dialogs.intake.showModal();
        renderIntake();
        void prepareIntake().then(source => source.read()).then(renderIntake).catch(intakeError);
    });
    actions['close-intake'].addEventListener('click', () => dialogs.intake.close());
    submitIntake(refs.watchForm, async (source, form) => {
        const label = form.label.value.trim();
        const key = Array.from(new TextEncoder().encode(label)).reduce((hash, byte) => Math.imul(hash ^ byte, 16777619), 2166136261);
        const folder = form.folder.value.trim();
        const id = isBaiFolder(folder) ? 'bai' : 'dir-' + (key >>> 0).toString(16);
        await source.folder('add', { folder, sourceLabel: id === 'bai' ? '柏宝绘' : label, source: id, role: form.role.value });
        return '已开始监听新生成的图片。';
    });
    submitIntake(refs.manualIntakeForm, async (source, form) => {
        const url = form.image.value.trim();
        const files = [...form.files.files];
        if (!url && !files.length) throw new Error('请填写原图地址或选择图片文件。');
        let count = url ? await source.manual(url) : 0;
        for (const file of files) count += await source.upload(file);
        return count ? '已收录 ' + count + ' 张图片。' : '选中的图片已在图库中。';
    });
    const context = globalThis.SillyTavern.getContext();
    // Snapshot immediately: a swipe followed by a quick chat switch must
    // invalidate outstanding reads and retain the old chat's hidden marks.
    // kickQueue still coalesces the (potentially expensive) upload pass.
    const archiveChanged = () => { void updateArchive().catch(intakeError); };
    for (const name of ['APP_READY', 'EXTENSION_SETTINGS_LOADED', 'CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'IMAGE_SWIPED', 'CHARACTER_MESSAGE_RENDERED']) {
        if (context.eventTypes?.[name]) context.eventSource?.on(context.eventTypes[name], archiveChanged);
    }
    window.addEventListener(starMapImageEvent, event => { if (isStarPortNotice(event.detail)) archiveChanged(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { archiveChanged(); kickQueue(); } });
    main.addEventListener('close', kickQueue);
    for (const dialog of Object.values(dialogs)) dialog.addEventListener('close', () => {
        if (!main.open) kickQueue();
    });
    window.addEventListener('focus', kickQueue);
    // Older 柏宝绘 builds do not emit a saved-image event.
    setInterval(() => void processMarkedQueues(undefined, true), 30_000);
    void updateArchive().catch(intakeError);

    refs.source.addEventListener('change', () => {
        showMessage(refs.galleryNotice);
        state.limit = pageSize;
        state.anchor = '';
        updateRoleOptions();
        renderTargets(refs.folders.value ? matchingRoleTarget(state.targets, state.groups.get(refs.folders.value), refs.folders.value)?.id ?? '' : refs.targets.value);
        renderGallery();
        renderSelection();
    });
    actions.webhooks.addEventListener('click', openWebhookManager);
    actions['manage-posts'].addEventListener('click', openPostManager);
    actions['close-manage-posts'].addEventListener('click', () => dialogs['manage-posts'].close());
    refs.postSearch.addEventListener('input', renderPostManager);
    actions.import.addEventListener('click', openImport);
    actions['new-post'].addEventListener('click', openNewPost);
    actions.backup.addEventListener('click', openBackup);
    actions['backup-out'].addEventListener('click', () => backupMode(false));
    actions['backup-in'].addEventListener('click', () => backupMode(true));
    for (const [button, operation] of [['save', 'save'], ['export', 'export'], ['preview', 'file'], ['load', 'local'], ['apply', 'apply']]) {
        actions[button + '-backup'].addEventListener('click', () => runBackup(operation));
    }
    refs.backupForm.addEventListener('submit', event => event.preventDefault());
    refs.backupForm.addEventListener('input', discardPreview);
    refs.backupForm.elements.backupFile.addEventListener('change', discardPreview);
    dialogs.backup.addEventListener('close', () => { refs.backupForm.reset(); discardPreview(); });
    window.addEventListener('storage', event => {
        if (!delivery || (event.key && !event.key.endsWith('/qq-share'))) return;
        renderSelection();
        if (dialogs.marked.open) renderMarkedForm();
        if (dialogs['feature-unlock'].open) renderFeatureAccess();
    });
    actions.sync.addEventListener('click', openSync);
    actions['reconnect-marked'].addEventListener('click', openSync);
    actions['retry-sync'].addEventListener('click', openSync);
    actions.network.addEventListener('click', openNetwork);
    actions['open-feature-unlock'].addEventListener('click', openFeatureUnlock);
    actions['lock-qq-share'].addEventListener('click', lockFeatures);
    actions['pause-locked-sync'].addEventListener('click', pauseSync);
    refs.shareUnlockForm.addEventListener('submit', unlockFeatures);
    dialogs['feature-unlock'].addEventListener('close', () => {
        refs.shareUnlockForm.reset();
        if (dialogs.marked.open && !dialogs.sync.open && renderSyncEntry()) actions['reconnect-marked'].focus();
    });
    actions['open-qq-share'].addEventListener('click', openQQShare);
    actions['share-with-system'].addEventListener('click', shareWithSystem);
    actions['open-qq-share-page'].addEventListener('click', shareWithSystem);
    refs.qqShareForm.addEventListener('submit', prepareQQShare);
    refs.qqShareForm.elements.stripMetadata.addEventListener('change', clearPreparedShare);
    actions['close-qq-share'].addEventListener('click', closeQQShare);
    dialogs['qq-share'].addEventListener('cancel', event => {
        event.preventDefault();
        closeQQShare();
    });
    actions['reset-local'].addEventListener('click', openLocalReset);
    actions['cancel-reset-local'].addEventListener('click', () => dialogs['reset-local'].close());
    refs.resetLocalForm.addEventListener('input', syncLocalResetConfirmation);
    refs.resetLocalForm.addEventListener('submit', resetLocalData);
    actions['role-default'].addEventListener('click', openRoleDefault);
    actions['close-role-default'].addEventListener('click', () => dialogs['role-default'].close());
    dialogs['role-default'].addEventListener('cancel', event => { if (actions['close-role-default'].disabled) event.preventDefault(); });
    roleDefaultFields.role.addEventListener('change', syncRoleDefault);
    refs.roleDefaultForm.addEventListener('submit', saveRoleDefault);
    actions.add.addEventListener('click', () => openTarget());
    actions.edit.addEventListener('click', () => openTarget(state.targets.find(target => target.id === refs.targets.value)));
    actions.delete.addEventListener('click', () => updateTarget());
    actions['close-target'].addEventListener('click', () => dialogs.target.close());
    dialogs.target.addEventListener('cancel', event => { if (actions['close-target'].disabled) event.preventDefault(); });
    dialogs.target.addEventListener('close', () => { fields.webhookUrl.value = ''; });
    refs.targetForm.addEventListener('submit', updateTarget);
    fields.webhookId.addEventListener('change', syncWebhook);
    for (const name of ['webhook', 'import', 'new-post', 'sync', 'network', 'feature-unlock', 'reset-local', 'backup']) {
        const close = actions[`close-${name}`];
        close.addEventListener('click', () => dialogs[name].close());
        dialogs[name].addEventListener('cancel', event => { if (close.disabled) event.preventDefault(); });
    }
    dialogs.webhook.addEventListener('close', () => { hookFields.webhookUrl.value = ''; });
    refs.webhookForm.addEventListener('submit', updateWebhook);
    hookFields.id.addEventListener('change', syncWebhookManager);
    actions['remove-webhook'].addEventListener('click', () => updateWebhook());
    refs.importForm.addEventListener('submit', importPosts);
    importFields.webhookId.addEventListener('change', syncImport);
    refs.syncForm.addEventListener('submit', submitSync);
    refs.networkForm.addEventListener('submit', submitNetwork);
    refs.syncPause.addEventListener('click', pauseSync);
    refs.syncTakeOver.addEventListener('click', takeOverSyncQueue);
    dialogs.sync.addEventListener('close', () => {
        refs.syncForm.reset();
        if (dialogs['feature-unlock'].open) renderFeatureAccess();
        else if (dialogs.marked.open && renderSyncEntry()) actions['reconnect-marked'].focus();
    });
    refs.newPostForm.addEventListener('submit', submitNewPost);
    newPostFields.webhookId.addEventListener('change', syncNewPostChannel);
    newPostFields.imageCount.addEventListener('change', syncNewPostImages);
    newPostFields.useRoleTitle.addEventListener('change', () => {
        if (newPostFields.useRoleTitle.checked) manualPostTitle = newPostFields.title.value;
        else newPostFields.title.value = manualPostTitle;
        resetNewPostRetry();
        syncPostTitle();
    });
    newPostFields.title.addEventListener('input', resetNewPostRetry);
    refs.targets.addEventListener('change', syncTarget);
    for (const [element, event] of [[refs.search, 'input'], [refs.folders, 'change']]) {
        element.addEventListener(event, () => { state.anchor = ''; state.limit = pageSize; renderGallery(); renderSelection(); });
    }
    refs.folders.addEventListener('change', () => {
        if (refs.folders.value) renderTargets(matchingRoleTarget(state.targets, state.groups.get(refs.folders.value), refs.folders.value)?.id ?? '');
    });
    actions.clear.addEventListener('click', () => { state.anchor = ''; state.selected.clear(); renderSelection(); });
    actions.more.addEventListener('click', () => { state.limit += pageSize; renderGallery(); renderSelection(); });
    actions['select-all'].addEventListener('click', () => selectAll('all'));
    actions['select-uploaded'].addEventListener('click', () => selectAll('uploaded'));
    actions['select-new'].addEventListener('click', () => selectAll('new'));
    actions['review-pending-gallery'].addEventListener('click', () => void openPendingGallery());
    actions['select-pending-all'].addEventListener('click', () => {
        const allSelected = pendingRows.every(row => row.checkbox.checked);
        for (const { checkbox } of pendingRows) checkbox.checked = !allSelected;
        syncPendingControls();
    });
    actions['pending-uploaded'].addEventListener('click', () => void updatePendingGallery('uploaded'));
    actions['pending-not-uploaded'].addEventListener('click', () => void updatePendingGallery('new'));
    actions['delete-selected'].addEventListener('click', () => reviewDeletion('selected'));
    actions['delete-uploaded'].addEventListener('click', () => reviewDeletion('uploaded'));
    actions['prune-receipts'].addEventListener('click', () => {
        refs.deleteMenu.open = false;
        dialogs['prune-receipts'].returnValue = '';
        dialogs['prune-receipts'].showModal();
    });
    dialogs['prune-receipts'].addEventListener('close', () => {
        if (dialogs['prune-receipts'].returnValue === 'prune') void pruneReceipts();
    });
    actions['delete-all'].addEventListener('click', () => reviewDeletion('all'));
    dialogs['delete-images'].addEventListener('close', () => {
        const draft = state.deleteDraft;
        state.deleteDraft = null;
        if (dialogs['delete-images'].returnValue === 'delete' && draft) void deleteImages(draft);
    });
    actions['preview-prev'].addEventListener('click', () => movePreview(-1));
    actions['preview-next'].addEventListener('click', () => movePreview(1));
    actions['preview-auto-send'].addEventListener('click', () => void togglePreviewAutoSend());
    refs.previewDeleteProtection.addEventListener('change', () => void togglePreviewProtection());
    refs.previewSelected.addEventListener('change', () => {
        const image = previewImages[previewIndex];
        if (image) toggleImage(image);
    });
    dialogs.preview.addEventListener('keydown', event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        movePreview(event.key === 'ArrowLeft' ? -1 : 1);
    });
    refs.previewImage.addEventListener('touchstart', event => {
        const touch = event.touches.length === 1 ? event.touches[0] : null;
        swipeStart = touch ? { id: touch.identifier, x: touch.clientX, y: touch.clientY } : undefined;
    }, { passive: true });
    refs.previewImage.addEventListener('touchcancel', () => { swipeStart = undefined; });
    refs.previewImage.addEventListener('touchend', event => {
        const touch = Array.from(event.changedTouches).find(item => item.identifier === swipeStart?.id);
        if (!touch) return;
        const dx = touch.clientX - swipeStart.x;
        const dy = touch.clientY - swipeStart.y;
        swipeStart = undefined;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) movePreview(dx < 0 ? 1 : -1);
    }, { passive: true });
    dialogs.preview.addEventListener('close', () => {
        if (dialogs.preview.open) return;
        previewImages = [];
        previewIndex = -1;
        swipeStart = undefined;
    });
    actions.review.addEventListener('click', () => review(planned()));
    actions['review-all'].addEventListener('click', () => review(planned(), false, true));
    actions['retry-pending'].addEventListener('click', () => review(state.results.filter(result => result.pending), true));
    refs.deliveryMode.addEventListener('change', () => { refs.batchHint.hidden = !usesBatchMode(); });
    dialogs.confirm.addEventListener('close', () => {
        if (dialogs.confirm.returnValue === 'send' && state.draft) void upload({ ...state.draft, stripMetadata: refs.stripMetadata.checked, together: usesBatchMode() });
        state.draft = null;
    });

    function attachLauncher() {
        const menu = document.querySelector('#extensionsMenu');
        if (!menu) return false;
        const launch = make('div', 'bd-launch flex-container flexGap5');
        launch.setAttribute('role', 'button');
        launch.tabIndex = 0;
        const plane = icon('paper-plane');
        plane.classList.add('extensionsMenuExtensionButton');
        launch.append(plane, make('span', '', '图库投递'));
        launch.addEventListener('click', () => {
            if (main.open) return;
            main.showModal();
            backgroundQueue?.abort();
            main.querySelector('h1').focus();
            if (state.queueBusy || (backgroundQueue && state.sending)) refreshAfterQueue = true;
            else if (!state.sending) void refresh({ followChat: true });
        });
        launch.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            if (!event.repeat) launch.click();
        });
        menu.append(launch);
        return true;
    }
    if (!attachLauncher()) {
        const observer = new MutationObserver(() => { if (attachLauncher()) observer.disconnect(); });
        observer.observe(document.body, { childList: true, subtree: true });
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void mount().catch(error => console.error('[图库投递]', error.message)); }, { once: true });
} else void mount().catch(error => console.error('[图库投递]', error.message));
