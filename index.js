import { connectBrowserDelivery, galleryImagePath } from './browser-delivery.js';
import { attachedRole, gallerySource, isBaiFolder, matchingFolder, matchingTarget, previewFolder, roleName } from './role-routing.js';
import { importStarmapChatImages, importStarmapFiles } from './starmap-gallery.js';

const legacyApi = '/api/plugins/bai-discord';
const pageSize = 36;
const maxAttachments = 10;
const autoTarget = '@auto';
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

async function request(path, { method = 'GET', data, signal, redirect = 'follow' } = {}) {
    const headers = globalThis.SillyTavern.getContext().getRequestHeaders();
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
        async deleteWebhook(id) { return combined(await browser.deleteWebhook(id)); },
        async importTargets(data) { return combined(await browser.importTargets(data)); },
        async createPost(data) { return combined(await browser.createPost(data)); },
        async connectSync(data) { return combined(await browser.connectSync(data)); },
        async disconnectSync() { return combined(await browser.disconnectSync()); },
        async findUploaded(items) {
            const eligible = items.filter(item => !isLegacy(item.target?.id));
            return { ...await browser.findUploaded(eligible), unavailable: items.length - eligible.length };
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

function createRolePicker(container) {
    const select = container.querySelector('select');
    const details = container.querySelector('details');
    const summary = details.querySelector('summary');
    const choice = summary.querySelector('[data-role-choice]');
    const search = details.querySelector('input');
    const list = details.querySelector('.bd-role-list');
    let disabled = false;
    function render() {
        const query = search.value.trim().toLowerCase();
        const fragment = document.createDocumentFragment();
        const matches = [...select.options].filter(option => !option.value || option.text.toLowerCase().includes(query));
        for (const option of matches) {
            const button = make('button', 'bd-button bd-subtle', option.text);
            button.type = 'button';
            button.setAttribute('aria-pressed', String(option.selected));
            button.addEventListener('click', () => {
                select.value = option.value;
                select.dispatchEvent(new Event('change', { bubbles: true }));
                details.open = false;
                summary.focus();
            });
            fragment.append(button);
        }
        if (query && !matches.some(option => option.value)) fragment.append(make('p', 'bd-muted', '没有匹配的角色'));
        list.replaceChildren(fragment);
    }
    function sync() {
        choice.textContent = select.selectedOptions[0]?.textContent ?? '';
        if (details.open) render();
    }
    summary.addEventListener('click', event => { if (disabled) event.preventDefault(); });
    summary.addEventListener('keydown', event => {
        if (event.key !== 'ArrowDown' || disabled) return;
        event.preventDefault();
        details.open = true;
        search.focus();
    });
    details.addEventListener('toggle', () => {
        if (details.open) {
            search.value = '';
            render();
        }
    });
    details.addEventListener('keydown', event => {
        if (event.key === 'Escape' && details.open) {
            event.preventDefault();
            event.stopPropagation();
            details.open = false;
            summary.focus();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const buttons = [...list.querySelectorAll('button')];
            const index = buttons.indexOf(event.target);
            const next = index + (event.key === 'ArrowDown' ? 1 : -1);
            if (event.target === search || index >= 0) {
                event.preventDefault();
                (next < 0 ? search : buttons[Math.min(next, buttons.length - 1)])?.focus();
            }
        }
    });
    search.addEventListener('input', render);
    search.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        const buttons = [...list.querySelectorAll('button')];
        (search.value.trim() ? buttons[1] : buttons[0])?.click();
    });
    container.addEventListener('focusout', event => {
        if (!container.contains(event.relatedTarget)) details.open = false;
    });
    select.addEventListener('change', sync);
    return {
        sync,
        setDisabled(value) {
            disabled = value;
            summary.setAttribute('aria-disabled', String(disabled));
            if (disabled) details.open = false;
        },
    };
}

function showMessage(element, message = '', tone = '') {
    element.textContent = message;
    element.dataset.tone = tone;
    element.hidden = !message;
}

function niceError(error) {
    if (error.name === 'TimeoutError' || error instanceof TypeError) return '网络请求未完成，请检查酒馆连接后重试。';
    return error.message;
}

async function fetchGallery(source) {
    // TavernHelper exposes chat data but has no user-image listing interface.
    const folders = await request('/api/images/folders', { method: 'POST', data: {} });
    if (!Array.isArray(folders)) throw new Error('酒馆返回了无法读取的图库目录。');
    const roleFolders = folders.filter(folder => typeof folder === 'string' && folder !== previewFolder
        && (source === 'starmap' || isBaiFolder(folder)))
        .sort((first, second) => first.localeCompare(second, 'zh-CN'));
    const images = [];
    let failed = 0;
    for (let offset = 0; offset < roleFolders.length; offset += 5) {
        const batch = roleFolders.slice(offset, offset + 5);
        const entries = await Promise.allSettled(batch.map(folder => request('/api/images/list', {
            method: 'POST', data: { folder, sortField: 'date', sortOrder: 'desc' },
        })));
        entries.forEach((entry, index) => {
            if (entry.status !== 'fulfilled' || !Array.isArray(entry.value)) {
                failed++;
                return;
            }
            const folder = batch[index];
            for (const fileName of entry.value) {
                if (typeof fileName !== 'string' || !/\.(png|jpe?g|webp|gif)$/i.test(fileName)) continue;
                if (gallerySource(folder, fileName) !== source) continue;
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
    const groups = [...new Set(images.map(image => image.folder))];
    return { groups, images, failed };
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
    const template = await fetch(new URL('./panel.html', import.meta.url));
    if (!template.ok) throw new Error('无法加载图库投递界面。');
    const container = make('div', 'bd-container');
    container.innerHTML = await template.text();
    document.body.append(container);

    const main = container.querySelector('.bd-main');
    const dialogs = Object.fromEntries([...container.querySelectorAll('[data-dialog]')].map(node => [node.dataset.dialog, node]));
    const refs = Object.fromEntries([...container.querySelectorAll('[data-ref]')].map(node => [node.dataset.ref, node]));
    const actions = Object.fromEntries([...container.querySelectorAll('[data-action]')].map(node => [node.dataset.action, node]));
    const state = {
        groups: [], images: [], targets: [], webhooks: [], selected: new Map(), limit: pageSize, loading: false,
        sending: false, checking: false, anchor: '', editing: '', results: [], galleryIssue: '', settingsIssue: '', draft: null, deleteDraft: null,
    };
    const fields = refs.targetForm.elements;
    const hookFields = refs.webhookForm.elements;
    const importFields = refs.importForm.elements;
    const newPostFields = refs.newPostForm.elements;
    const syncFields = refs.syncForm.elements;
    const galleryRolePicker = createRolePicker(refs.galleryRolePicker);
    const targetRolePicker = createRolePicker(refs.targetRolePicker);
    let delivery;
    let previewImages = [];
    let previewIndex = -1;
    let swipeStart;
    let manualPostTitle = '';

    function visibleImages() {
        const folder = refs.folders.value;
        const query = refs.search.value.trim().toLowerCase();
        return state.images.filter(image => (!folder || image.folder === folder)
            && (!query || `${image.role} ${image.fileName}`.toLowerCase().includes(query)));
    }

    function renderGallery() {
        const filtered = visibleImages();
        const fragment = document.createDocumentFragment();
        for (const image of filtered.slice(0, state.limit)) {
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
            choose.append(thumbnail, check);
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
        refs.galleryInfo.textContent = state.loading ? '正在读取图库…' : `${total} 张图片 · ${state.groups.length} 个角色${state.galleryIssue ? ` · ${state.galleryIssue}` : ''}`;
        let empty = '';
        if (!total) {
            const sourceName = refs.source.selectedOptions[0].textContent;
            empty = state.loading ? `正在读取${sourceName}图库…` : state.galleryIssue
                || (state.images.length ? '没有匹配的图片，试试其他角色或搜索词。' : `${sourceName}还没有已保存到酒馆的图片。`);
        }
        refs.empty.textContent = empty;
        refs.empty.hidden = !empty;
        actions.more.hidden = total <= state.limit;
    }

    function renderTargets(preferred = refs.targets.value) {
        const targetOptions = state.targets.map(target => [target.id, target.label]);
        if (state.groups.some(folder => matchingTarget(state.targets, folder, refs.source.value))) targetOptions.unshift([autoTarget, '按角色分发']);
        if (!targetOptions.length) targetOptions.push(['', delivery?.getNetworkMode() === 'managed' ? '没有开放的目标帖子' : '请先添加帖子']);
        else if (preferred === '') targetOptions.unshift(['', '请选择目标帖子']);
        setOptions(refs.targets, targetOptions, preferred);
        refs.targets.disabled = state.sending || !state.targets.length;
        refs.targetField.hidden = !state.targets.length;
        syncTarget();
    }

    function syncTarget() {
        const target = state.targets.find(item => item.id === refs.targets.value);
        refs.targetLinks.hidden = !target;
        if (target) refs.targetLink.href = threadLink(target);
        refs.targetHint.textContent = target ? (target.folder ? `自动分发角色 · ${roleName(target.folder)}` : '已选图片会发到这个帖子的回复区。')
            : refs.targets.value === autoTarget ? '按角色绑定或同名备注选择对应帖子。'
                : refs.folders.value && state.targets.length ? '给当前角色手动选一个目标帖子。'
                : delivery?.getNetworkMode() === 'managed' ? '从管理员开放的帖子中选择。'
                    : browserHooks().length ? '新建帖子，或添加一个已有的 Discord 帖子。' : '先保存论坛频道的 Webhook，再新建或添加帖子。';
        actions.review.disabled = actions['review-all'].disabled = !state.selected.size || !refs.targets.value || state.sending || state.loading || state.checking;
    }

    function renderSelection() {
        const inactive = state.sending || state.loading || state.checking;
        refs.source.disabled = inactive;
        actions['import-chat-images'].hidden = refs.source.value !== 'starmap';
        actions['import-chat-images'].disabled = inactive;
        actions['import-image-files'].disabled = inactive;
        for (const button of refs.grid.querySelectorAll('.bd-choose')) {
            button.disabled = inactive;
            button.setAttribute('aria-pressed', String(state.selected.has(button.dataset.src)));
        }
        refs.count.textContent = `已选 ${state.selected.size} 张`;
        actions.clear.disabled = !state.selected.size || inactive;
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
        const canSelect = Boolean(visibleImages().length) && !inactive;
        actions['select-all'].disabled = !canSelect;
        actions['select-new'].disabled = !canSelect;
        actions['delete-selected'].disabled = inactive || !state.selected.size;
        actions['delete-uploaded'].disabled = !canSelect;
        actions['delete-all'].disabled = !canSelect;
        if (dialogs.preview.open) syncPreviewSelection();
        syncTarget();
    }

    function toggleImage(image, useRange = false) {
        if (state.sending || state.checking || state.loading) return;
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

    async function selectAll(onlyNew) {
        refs.selectMenu.open = false;
        const images = visibleImages();
        if (state.sending || state.loading || state.checking || !images.length) return;
        if (!onlyNew) {
            for (const image of images) state.selected.set(image.src, image);
            showMessage(refs.notice);
            renderSelection();
            return;
        }
        if (!delivery || !refs.targets.value) return showMessage(refs.notice, '先选目标帖子，再核对哪些图片已上传。', 'warning');
        setGalleryChecking(true);
        showMessage(refs.notice, `正在核对 ${images.length} 张图的发送记录…`);
        try {
            const { uploaded, unreadable, unavailable } = await delivery.findUploaded(planned(images));
            for (const image of images) {
                if (uploaded.has(image.src)) state.selected.delete(image.src);
                else state.selected.set(image.src, image);
            }
            const unknown = unreadable + (unavailable ?? 0);
            showMessage(refs.notice, `已选 ${images.length - uploaded.size} 张，剔除已上传 ${uploaded.size} 张${unknown ? `，${unknown} 张记录无法核对，仍保留在选择中` : ''}。`, unknown ? 'warning' : 'success');
        } catch (error) {
            showMessage(refs.notice, niceError(error), 'warning');
        } finally {
            setGalleryChecking(false);
        }
    }

    function setGalleryChecking(checking) {
        state.checking = checking;
        actions.refresh.disabled = checking;
        refs.targets.disabled = checking || !state.targets.length;
        refs.folders.disabled = checking;
        galleryRolePicker.setDisabled(checking);
        refs.search.disabled = checking;
        renderSelection();
    }

    async function importChatImages(files) {
        if (state.sending || state.loading || state.checking) return;
        const context = globalThis.SillyTavern.getContext();
        const folder = context.groupId ? String(context.groupId) : currentChatRole();
        if (!folder) return showMessage(refs.galleryNotice, '先打开有星航仪插图的聊天，再补收图片。', 'warning');
        setGalleryChecking(true);
        showMessage(refs.galleryNotice, files ? '正在存入选中的图片…' : '正在查找当前聊天里未存入图库的星航仪图片…');
        let result;
        try {
            const options = {
                folder, request,
                knownFiles: new Set(state.images.filter(image => image.folder === folder).map(image => image.fileName)),
            };
            result = files ? await importStarmapFiles(files, options)
                : await importStarmapChatImages({ ...options, context, helper: globalThis.TavernHelper });
        } catch (error) {
            return showMessage(refs.galleryNotice, niceError(error), 'warning');
        } finally {
            setGalleryChecking(false);
        }
        const { added, skipped, failed } = result;
        if (added) {
            refs.search.value = '';
            await refresh({ followChat: true });
            if (state.groups.includes(folder)) {
                refs.folders.value = folder;
                refs.folders.dispatchEvent(new Event('change'));
            }
        }
        const counts = [added && `已补收 ${added} 张`, skipped && `${skipped} 张已在图库`, failed && `${failed} 张无法读取或保存`].filter(Boolean);
        actions['import-image-files'].hidden = !failed && !!counts.length;
        showMessage(refs.galleryNotice, counts.join(' · ') || '当前聊天没有可补收的星航仪图片。', failed || !counts.length ? 'warning' : 'success');
    }

    async function reviewDeletion(mode) {
        refs.deleteMenu.open = false;
        const selectedOnly = mode === 'selected';
        const onlyUploaded = mode === 'uploaded';
        const visible = visibleImages();
        let images = selectedOnly ? [...state.selected.values()] : visible;
        if (state.sending || state.checking || state.loading || !images.length) return;
        let items = [];
        let scope = selectedOnly ? '已勾选的图片' : '当前筛选结果里的全部图片';
        const visiblePaths = selectedOnly ? new Set(visible.map(image => image.src)) : null;
        const outsideFilter = selectedOnly ? images.filter(image => !visiblePaths.has(image.src)).length : 0;
        let unchecked = 0;
        if (onlyUploaded) {
            if (!delivery || !refs.targets.value) return showMessage(refs.notice, '先选目标帖子，再核对哪些图片已上传。', 'warning');
            setGalleryChecking(true);
            items = planned(images);
            showMessage(refs.notice, `正在核对 ${images.length} 张图的发送记录…`);
            try {
                const { uploaded, unreadable, unavailable } = await delivery.findUploaded(items);
                unchecked = unreadable + (unavailable ?? 0);
                images = images.filter(image => uploaded.has(image.src));
                items = items.filter(item => uploaded.has(item.image.src));
            } catch (error) {
                showMessage(refs.notice, niceError(error), 'warning');
                return;
            } finally {
                setGalleryChecking(false);
            }
            const target = refs.targets.selectedOptions[0]?.textContent ?? '';
            scope = `当前筛选结果里已有「${target}」成功发送记录的图片`;
        }
        if (!images.length) {
            const message = unchecked ? `没有核对到可删除的已上传图。另有 ${unchecked} 张记录无法核对，已保留。` : '当前筛选结果里没有可删除的已上传图。';
            return showMessage(refs.notice, message, 'warning');
        }
        showMessage(refs.notice);
        refs.deleteTitle.textContent = selectedOnly ? '删除已选图片' : onlyUploaded ? '删除已上传图片' : '删除全部图片';
        refs.deleteSummary.textContent = `${scope}，共 ${images.length} 张。${outsideFilter ? `其中 ${outsideFilter} 张不在当前筛选结果里。` : ''}${unchecked ? `另有 ${unchecked} 张记录无法核对，会保留。` : ''}`;
        refs.deleteButton.textContent = `删除 ${images.length} 张原图`;
        state.deleteDraft = { images, items };
        dialogs['delete-images'].returnValue = '';
        dialogs['delete-images'].showModal();
    }

    async function deleteImages(draft) {
        if (state.sending || state.checking || state.loading) return;
        setGalleryChecking(true);
        let removed = 0;
        let failed = 0;
        let skipped = 0;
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
                if (await deleteMediaFromServer(path, true)) {
                    removed++;
                    state.selected.delete(image.src);
                } else failed++;
            }
        } catch (error) {
            showMessage(refs.notice, niceError(error), 'warning');
            return;
        } finally {
            setGalleryChecking(false);
        }
        await refresh();
        const summary = [`已删除 ${removed} 张原图`, failed && `${failed} 张删除失败`, skipped && `${skipped} 张复核未通过，已保留`].filter(Boolean).join(' · ');
        showMessage(refs.notice, summary, failed || skipped ? 'warning' : 'success');
    }

    function openPreview(image) {
        previewImages = visibleImages();
        previewIndex = previewImages.findIndex(item => item.src === image.src);
        if (previewIndex < 0) return;
        showPreviewImage();
        dialogs.preview.showModal();
    }

    function showPreviewImage() {
        const image = previewImages[previewIndex];
        refs.previewImage.src = image.src;
        refs.previewImage.alt = image.fileName;
        refs.previewLabel.textContent = `${image.role} · ${image.fileName}`;
        refs.previewCount.textContent = `${previewIndex + 1} / ${previewImages.length}`;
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
        refs.previewSelected.disabled = !image || state.sending || state.loading || state.checking;
    }

    function movePreview(direction) {
        const next = previewIndex + direction;
        if (next < 0 || next >= previewImages.length) return;
        previewIndex = next;
        showPreviewImage();
    }

    async function refresh({ followChat = false, settingsOnly = false } = {}) {
        if (state.loading || state.sending || state.checking) return;
        state.loading = true;
        for (const action of ['refresh', 'add', 'edit', 'webhooks', 'import', 'new-post', 'sync', 'network']) actions[action].disabled = true;
        renderGallery();
        renderSelection();
        const getSettings = async () => {
            delivery ??= await openDelivery();
            return delivery.getSettings();
        };
        const source = refs.source.value;
        const [gallery, settings] = await Promise.allSettled([settingsOnly ? null : fetchGallery(source), getSettings()]);
        let preferred = settingsOnly ? (refs.folders.value ? null : undefined) : refs.targets.value || (refs.folders.value ? '' : undefined);
        state.loading = false;
        actions.refresh.disabled = false;
        for (const action of ['add', 'edit', 'webhooks', 'sync']) actions[action].disabled = settings.status === 'rejected';
        actions.network.disabled = !delivery;
        if (gallery.status === 'fulfilled' && gallery.value) {
            const { images, groups, failed } = gallery.value;
            state.images = images;
            state.groups = groups;
            state.galleryIssue = failed ? `${failed} 个目录读取失败` : '';
            const chatRole = followChat ? currentChatRole() : '';
            const previousFolder = refs.folders.value;
            const currentFolder = chatRole ? matchingFolder(groups, chatRole, source) : groups.includes(previousFolder) ? previousFolder : '';
            if (currentFolder !== previousFolder) {
                refs.search.value = '';
                state.limit = pageSize;
                state.anchor = '';
            }
            setOptions(refs.folders, [['', '全部角色'], ...groups.map(folder => [folder, roleName(folder, source)])], currentFolder);
            if (chatRole) preferred = currentFolder ? null : '';
            galleryRolePicker.sync();
            if (!failed) {
                const available = new Set(images.map(image => image.src));
                for (const [key, image] of state.selected) {
                    if (image.source === source && !available.has(key)) state.selected.delete(key);
                }
            }
        } else if (gallery.status === 'rejected') {
            state.galleryIssue = niceError(gallery.reason);
        }
        if (settings.status === 'fulfilled') {
            state.targets = settings.value.targets;
            state.webhooks = settings.value.webhooks;
            state.settingsIssue = '';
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
        renderTargets(preferred === null ? matchingTarget(state.targets, refs.folders.value, source)?.id ?? '' : preferred ?? (state.targets[0]?.id ?? ''));
        renderSelection();
    }

    function syncWebhook() {
        const adding = fields.webhookId.value === '';
        refs.webhookField.hidden = !adding;
        refs.webhookAlias.hidden = !adding || state.editing.startsWith('legacy:');
        fields.webhookUrl.required = adding;
        if (!adding) fields.webhookUrl.value = '';
    }

    function openTarget(target) {
        if (state.sending || state.loading || state.checking || !delivery) return;
        state.editing = target?.id ?? '';
        refs.targetForm.reset();
        refs.formTitle.textContent = target ? '编辑帖子' : '添加帖子';
        fields.label.maxLength = state.editing.startsWith('legacy:') ? 60 : 100;
        fields.label.value = target?.label ?? '';
        fields.link.value = target ? threadLink(target) : '';
        const available = state.groups.filter(folder => !state.targets.some(item => item.id !== target?.id && item.folder === folder));
        const roleOptions = available.map(folder => [folder, roleName(folder, refs.source.value)]);
        if (target?.folder && !available.includes(target.folder)) roleOptions.push([target.folder, '保留原绑定']);
        setOptions(fields.folder, [['', '仅手动选择此帖'], ...roleOptions], target?.folder ?? refs.folders.value);
        targetRolePicker.sync();
        const webhooks = state.webhooks.filter(hook => !target || hook.id.startsWith('legacy:') === target.id.startsWith('legacy:'))
            .map(hook => [hook.id, hookLabel(hook)]);
        if (target?.webhookId || webhooks.length === 1) webhooks.push(['', '添加新的 Webhook']);
        else webhooks.unshift(['', '添加新的 Webhook']);
        setOptions(fields.webhookId, webhooks, target?.webhookId);
        syncWebhook();
        actions.delete.hidden = !target;
        actions.delete.textContent = '移除此配置';
        showMessage(refs.formStatus, state.settingsIssue, 'warning');
        dialogs.target.showModal();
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
        const disabledFields = [...refs.targetForm.querySelectorAll('button, input, select'), actions['close-target']];
        for (const control of disabledFields) control.disabled = true;
        targetRolePicker.setDisabled(true);
        showMessage(refs.formStatus, deleting ? '正在移除配置…' : '正在验证并保存…');
        try {
            const result = deleting
                ? await delivery.deleteTarget(state.editing)
                : await delivery.saveTarget({ id: state.editing, ...Object.fromEntries(formData) });
            applySettings(result);
            fields.webhookUrl.value = '';
            dialogs.target.close();
            showMessage(refs.notice, deleting ? '帖子配置已移除。' : '帖子已保存，可以选择图片上传。', 'success');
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

    function syncPostActions() {
        const managed = delivery?.getNetworkMode() === 'managed';
        for (const action of ['add', 'edit', 'webhooks', 'import', 'new-post', 'sync']) actions[action].hidden = managed;
        actions.import.disabled = actions['new-post'].disabled = state.sending || Boolean(state.settingsIssue) || !browserHooks().length;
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

    async function openSync() {
        if (state.loading || state.sending || state.checking || !delivery) return;
        refs.syncForm.reset();
        refs.syncForm.hidden = true;
        refs.syncPause.hidden = true;
        refs.syncIntro.textContent = '';
        showMessage(refs.syncStatus, '正在检查酒馆账号的同步配置…');
        dialogs.sync.showModal();
        try {
            const status = await delivery.syncStatus();
            if (!dialogs.sync.open) return;
            if (status.issue) {
                refs.syncPause.hidden = !status.paired;
                showMessage(refs.syncStatus, status.issue, 'warning');
                return;
            }
            refs.syncPause.hidden = !status.paired;
            if (status.connected) {
                refs.syncIntro.textContent = '此设备已开启同步。帖子、Webhook 和上传记录会随账号更新。';
            } else {
                const setup = !status.exists;
                refs.syncIntro.textContent = setup
                    ? '在保有原配置的设备上开启同步。设置口令后，帖子、Webhook 和发送记录会加密保存到当前酒馆账号。'
                    : '输入首次开启时设置的同步口令，此设备就能读取同一酒馆账号的配置。';
                refs.syncForm.hidden = false;
                refs.syncConfirmField.hidden = !setup;
                syncFields.confirm.required = setup;
                syncFields.password.minLength = setup ? 10 : 1;
                syncFields.password.autocomplete = setup ? 'new-password' : 'current-password';
                refs.syncSubmit.textContent = setup ? '开启同步' : '解锁并同步';
                syncFields.password.focus();
            }
            showMessage(refs.syncStatus);
        } catch (error) {
            if (dialogs.sync.open) showMessage(refs.syncStatus, niceError(error), 'warning');
        }
    }

    function openNetwork() {
        if (state.loading || state.sending || state.checking || !delivery) return;
        const mode = delivery.getNetworkMode();
        refs.networkForm.elements.mode.querySelector('option[value="managed"]').hidden = mode !== 'managed';
        refs.networkForm.elements.mode.value = mode;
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

    function submitSync(event) {
        event.preventDefault();
        const password = syncFields.password.value;
        const setup = !refs.syncConfirmField.hidden;
        if (setup && password !== syncFields.confirm.value) {
            showMessage(refs.syncStatus, '两次输入的同步口令不同。', 'warning');
            syncFields.confirm.focus();
            return;
        }
        return handleConfig(refs.syncForm, actions['close-sync'], refs.syncStatus, '正在加密并同步配置…', async () => {
            const result = await delivery.connectSync({ password, setup });
            applySettings(result);
            dialogs.sync.close();
            showMessage(refs.notice, '此设备已开启跨设备同步。', 'success');
        });
    }

    async function pauseSync() {
        refs.syncPause.disabled = true;
        try {
            applySettings(await delivery.disconnectSync());
            dialogs.sync.close();
            showMessage(refs.notice, '此设备已暂停同步，仍可使用本机配置。', 'success');
        } catch (error) {
            showMessage(refs.syncStatus, niceError(error), 'warning');
        } finally {
            refs.syncPause.disabled = false;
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
        if (state.sending || !items.length) return;
        const missing = items.filter(item => !item.target);
        if (missing.length) {
            const names = [...new Set(missing.map(item => item.image.role))];
            return showMessage(refs.notice, `这些角色还没配置唯一的帖子：${names.join('、')}。请添加对应帖子，或为本次上传手动选择一个帖子。`, 'warning');
        }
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
            const other = items.filter(item => item.image.folder !== refs.folders.value).length;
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
            return { image, target: chosen === autoTarget ? matchingTarget(state.targets, image.folder, image.source) : target };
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

    function setSending(sending) {
        state.sending = sending;
        for (const action of ['add', 'edit', 'refresh', 'webhooks', 'sync', 'network']) actions[action].disabled = sending;
        syncPostActions();
        refs.targets.disabled = sending || !state.targets.length;
        renderSelection();
        renderResults();
    }

    async function upload({ items, retry, stripMetadata, together }) {
        if (state.sending) return;
        if (!retry) state.results = [];
        setSending(true);
        let successful = 0;
        let duplicates = 0;
        let completed = 0;
        let stopped = false;
        let syncDeferred = false;
        let receiptWarning = false;
        let syncIssue = '';
        let skippedPending = 0;
        const replies = new Set();
        const batches = makeBatches(items, together, retry, stripMetadata);
        try {
            for (let index = 0; index < batches.length && !stopped; index++) {
                const batch = batches[index];
                const { target } = batch[0];
                const range = batch.length === 1 ? `${completed + 1}` : `${completed + 1}–${completed + batch.length}`;
                showMessage(refs.notice, `正在处理 ${range} / ${items.length} · ${target.label}`);
                const images = batch.map(({ image }) => ({ folder: image.folder, fileName: image.fileName }));
                const destination = { targetId: target.id, threadId: target.threadId, retryPending: retry,
                    stripMetadata: retry ? (batch[0].stripMetadata ?? stripMetadata) : stripMetadata,
                    resendUploaded: batch[0].resendUploaded === true };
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
                    if (error.code?.startsWith('sync-')) {
                        stopped = true;
                        syncIssue = niceError(error);
                        break;
                    }
                    results = batch.map(() => ({ error: niceError(error), code: error.code, httpStatus: error.status }));
                    stopped = error.name === 'TimeoutError' || error instanceof TypeError;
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
                    if (result.status) state.selected.delete(item.image.src);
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
                completed += batch.length;
                renderSelection();
                if (retry) renderResults();
                else renderResults(recent);
            }
        } finally {
            setSending(false);
            const failed = items.length - successful - duplicates;
            const summary = [successful && `已发送 ${successful} 张，${replies.size} 条评论`, duplicates && `已发过 ${duplicates} 张`,
                skippedPending && `${skippedPending} 张有待确认记录，可在发送记录里核对后重试`,
                failed > skippedPending && `${failed - skippedPending} 张未完成${stopped ? '，其余图片仍保留在选择列表' : ''}`, syncIssue,
                syncDeferred && successful && '发送记录留在本机，同步恢复后会补传。',
                receiptWarning && 'Discord 已确认收到，但发送记录保存失败。可在发送记录中打开对应回复。'].filter(Boolean).join(' · ');
            showMessage(refs.notice, summary, failed || syncDeferred || receiptWarning ? 'warning' : 'success');
        }
    }

    actions.refresh.addEventListener('click', () => refresh());
    actions['import-chat-images'].addEventListener('click', () => void importChatImages());
    actions['import-image-files'].addEventListener('click', () => refs.importFiles.click());
    refs.importFiles.addEventListener('change', () => {
        const files = [...refs.importFiles.files];
        refs.importFiles.value = '';
        if (files.length) void importChatImages(files);
    });
    refs.source.addEventListener('change', () => {
        showMessage(refs.galleryNotice);
        actions['import-image-files'].hidden = true;
        refs.search.value = '';
        refs.folders.value = '';
        state.images = [];
        state.groups = [];
        state.galleryIssue = '';
        state.limit = pageSize;
        state.anchor = '';
        void refresh({ followChat: true });
    });
    actions.webhooks.addEventListener('click', openWebhookManager);
    actions.import.addEventListener('click', openImport);
    actions['new-post'].addEventListener('click', openNewPost);
    actions.sync.addEventListener('click', openSync);
    actions.network.addEventListener('click', openNetwork);
    actions.add.addEventListener('click', () => openTarget());
    actions.edit.addEventListener('click', () => openTarget(state.targets.find(target => target.id === refs.targets.value)));
    actions.delete.addEventListener('click', () => updateTarget());
    actions['close-target'].addEventListener('click', () => dialogs.target.close());
    dialogs.target.addEventListener('cancel', event => { if (actions['close-target'].disabled) event.preventDefault(); });
    dialogs.target.addEventListener('close', () => { fields.webhookUrl.value = ''; });
    refs.targetForm.addEventListener('submit', updateTarget);
    fields.webhookId.addEventListener('change', syncWebhook);
    for (const name of ['webhook', 'import', 'new-post', 'sync', 'network']) {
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
    dialogs.sync.addEventListener('close', () => refs.syncForm.reset());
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
        if (refs.folders.value) renderTargets(matchingTarget(state.targets, refs.folders.value, refs.source.value)?.id ?? '');
    });
    actions.clear.addEventListener('click', () => { state.anchor = ''; state.selected.clear(); renderSelection(); });
    actions.more.addEventListener('click', () => { state.limit += pageSize; renderGallery(); renderSelection(); });
    actions['select-all'].addEventListener('click', () => selectAll(false));
    actions['select-new'].addEventListener('click', () => selectAll(true));
    actions['delete-selected'].addEventListener('click', () => reviewDeletion('selected'));
    actions['delete-uploaded'].addEventListener('click', () => reviewDeletion('uploaded'));
    actions['delete-all'].addEventListener('click', () => reviewDeletion('all'));
    dialogs['delete-images'].addEventListener('close', () => {
        const draft = state.deleteDraft;
        state.deleteDraft = null;
        if (dialogs['delete-images'].returnValue === 'delete' && draft) void deleteImages(draft);
    });
    actions['preview-prev'].addEventListener('click', () => movePreview(-1));
    actions['preview-next'].addEventListener('click', () => movePreview(1));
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
            main.querySelector('h1').focus();
            if (!state.sending) void refresh({ followChat: true });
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
