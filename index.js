import { connectBrowserDelivery } from './browser-delivery.js';

const legacyApi = '/api/plugins/bai-discord';
const folderPrefix = '柏宝绘_';
const previewFolder = '柏宝绘_画师串';
const pageSize = 36;
const selectionLimit = 60;
const maxAttachments = 10;
const autoTarget = '@auto';
const threadLink = target => `https://discord.com/channels/${target.guildId}/${target.threadId}`;
const roleName = folder => folder.slice(folderPrefix.length) || '未命名角色';

async function request(path, { method = 'GET', data, signal } = {}) {
    const headers = globalThis.SillyTavern.getContext().getRequestHeaders();
    const response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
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
    if (browser.getSettings().targets.length) return browser;
    const getSettings = signal => request(`${legacyApi}/settings`, { signal });
    const previous = await getSettings(AbortSignal.timeout(2_000)).catch(() => null);
    if (!Array.isArray(previous?.targets) || !previous.targets.length || !Array.isArray(previous.webhooks)) return browser;
    return {
        getSettings: () => getSettings(),
        saveTarget: data => request(`${legacyApi}/targets`, { method: 'POST', data }),
        deleteTarget: id => request(`${legacyApi}/targets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        send: data => request(`${legacyApi}/send`, { method: 'POST', data }),
        sendBatch: data => request(`${legacyApi}/send-batch`, { method: 'POST', data }),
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

function showMessage(element, message = '', tone = '') {
    element.textContent = message;
    element.dataset.tone = tone;
    element.hidden = !message;
}

function niceError(error) {
    if (error.name === 'TimeoutError' || error instanceof TypeError) return '网络请求未完成，请检查酒馆连接后重试。';
    return error.message;
}

async function fetchGallery() {
    // TavernHelper exposes chat data but has no user-image listing interface.
    const folders = await request('/api/images/folders', { method: 'POST', data: {} });
    if (!Array.isArray(folders)) throw new Error('酒馆返回了无法读取的图库目录。');
    const groups = folders.filter(folder => typeof folder === 'string' && folder.startsWith(folderPrefix) && folder !== previewFolder)
        .sort((first, second) => first.localeCompare(second, 'zh-CN'));
    const images = [];
    let failed = 0;
    for (let offset = 0; offset < groups.length; offset += 5) {
        const batch = groups.slice(offset, offset + 5);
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
                const src = `/user/images/${encodeURIComponent(folder)}/${encodeURIComponent(fileName)}`;
                images.push({ folder, fileName, src, role: roleName(folder) });
            }
        });
    }
    return { groups, images, failed };
}

function groupByThread(items) {
    const destinations = new Map();
    for (const item of items) {
        const { threadId } = item.target;
        if (!destinations.has(threadId)) destinations.set(threadId, []);
        destinations.get(threadId).push(item);
    }
    return destinations;
}

function makeBatches(items, together) {
    if (!together) return items.map(item => [item]);
    const batches = [];
    for (const threadItems of groupByThread(items).values()) {
        for (let start = 0; start < threadItems.length; start += maxAttachments) {
            batches.push(threadItems.slice(start, start + maxAttachments));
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
        sending: false, editing: '', results: [], galleryIssue: '', settingsIssue: '', draft: null,
    };
    const fields = refs.targetForm.elements;
    let delivery;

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
            choose.addEventListener('click', () => toggleImage(image));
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
        if (!total) empty = state.loading ? '正在读取柏宝绘图库…' : state.galleryIssue || (state.images.length ? '没有匹配的图片，试试其他角色或搜索词。' : '图库里还没有图片。柏宝绘保存的图会出现在这里。');
        refs.empty.textContent = empty;
        refs.empty.hidden = !empty;
        actions.more.hidden = total <= state.limit;
        actions['select-page'].disabled = !total || state.sending;
    }

    function renderTargets(preferred = refs.targets.value) {
        const targetOptions = state.targets.map(target => [target.id, target.label]);
        if (state.targets.some(target => target.folder)) targetOptions.unshift([autoTarget, '按角色分发']);
        if (!targetOptions.length) targetOptions.push(['', '请先添加帖子']);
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
            : refs.targets.value === autoTarget ? '每张图会按图库角色发到对应帖子。' : '粘贴帖子链接，使用该频道的 Webhook 验证一次。';
        actions.review.disabled = !state.selected.size || !refs.targets.value || state.sending || state.loading;
    }

    function renderSelection() {
        for (const button of refs.grid.querySelectorAll('.bd-choose')) {
            button.disabled = state.sending;
            button.setAttribute('aria-pressed', String(state.selected.has(button.dataset.src)));
        }
        refs.count.textContent = `已选 ${state.selected.size} 张`;
        actions.clear.disabled = !state.selected.size || state.sending;
        refs.strip.replaceChildren();
        for (const image of [...state.selected.values()].slice(0, 5)) {
            const thumb = make('img');
            thumb.src = image.src;
            thumb.alt = image.role;
            refs.strip.append(thumb);
        }
        if (state.selected.size > 5) refs.strip.append(make('span', '', `+${state.selected.size - 5}`));
        refs.selectionHint.hidden = !!state.selected.size;
        actions['select-page'].disabled = !visibleImages().length || state.sending;
        syncTarget();
    }

    function toggleImage(image) {
        if (state.sending) return;
        if (state.selected.has(image.src)) state.selected.delete(image.src);
        else if (state.selected.size < selectionLimit) state.selected.set(image.src, image);
        else return showMessage(refs.notice, `每批最多选 ${selectionLimit} 张，请分批上传。`, 'warning');
        showMessage(refs.notice);
        renderSelection();
        if (dialogs.preview.open) actions['preview-select'].textContent = state.selected.has(image.src) ? '取消选择' : '选中图片';
    }

    function openPreview(image) {
        state.preview = image;
        refs.previewImage.src = image.src;
        refs.previewLabel.textContent = `${image.role} · ${image.fileName}`;
        actions['preview-select'].textContent = state.selected.has(image.src) ? '取消选择' : '选中图片';
        actions['preview-select'].disabled = state.sending;
        dialogs.preview.showModal();
    }

    async function refresh() {
        if (state.loading || state.sending) return;
        state.loading = true;
        actions.refresh.disabled = true;
        actions.add.disabled = true;
        actions.edit.disabled = true;
        renderGallery();
        renderSelection();
        const getSettings = async () => {
            delivery ??= await openDelivery();
            return delivery.getSettings();
        };
        const [gallery, settings] = await Promise.allSettled([fetchGallery(), getSettings()]);
        state.loading = false;
        actions.refresh.disabled = false;
        actions.add.disabled = settings.status === 'rejected';
        actions.edit.disabled = settings.status === 'rejected';
        if (gallery.status === 'fulfilled') {
            const { images, groups, failed } = gallery.value;
            state.images = images;
            state.groups = groups;
            state.galleryIssue = failed ? `${failed} 个目录读取失败` : '';
            setOptions(refs.folders, [['', '全部角色'], ...groups.map(folder => [folder, roleName(folder)])], refs.folders.value);
            if (!failed) {
                const available = new Set(images.map(image => image.src));
                for (const key of state.selected.keys()) if (!available.has(key)) state.selected.delete(key);
            }
        } else {
            state.galleryIssue = niceError(gallery.reason);
        }
        if (settings.status === 'fulfilled') {
            state.targets = settings.value.targets;
            state.webhooks = settings.value.webhooks;
            state.settingsIssue = '';
        } else state.settingsIssue = niceError(settings.reason);
        showMessage(refs.notice, state.settingsIssue, 'warning');
        renderGallery();
        renderTargets();
        renderSelection();
    }

    function syncWebhook() {
        const adding = fields.webhookId.value === '';
        refs.webhookField.hidden = !adding;
        fields.webhookUrl.required = adding;
        if (!adding) fields.webhookUrl.value = '';
    }

    function openTarget(target) {
        if (state.sending || state.loading) return;
        state.editing = target?.id ?? '';
        refs.targetForm.reset();
        refs.formTitle.textContent = target ? '编辑帖子' : '添加帖子';
        fields.label.value = target?.label ?? '';
        fields.link.value = target ? threadLink(target) : '';
        const folders = [...new Set([...state.groups, ...(target?.folder ? [target.folder] : [])])];
        const available = folders.filter(folder => !state.targets.some(item => item.id !== target?.id && item.folder === folder));
        setOptions(fields.folder, [['', '仅手动选择此帖'], ...available.map(folder => [folder, roleName(folder)])], target?.folder ?? refs.folders.value);
        const webhooks = state.webhooks.map(hook => [hook.id, `${hook.name} · 频道 …${hook.channelId.slice(-5)}`]);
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
        showMessage(refs.formStatus, deleting ? '正在移除配置…' : '正在验证并保存…');
        try {
            const result = deleting
                ? await delivery.deleteTarget(state.editing)
                : await delivery.saveTarget({ id: state.editing, ...Object.fromEntries(formData) });
            state.targets = result.targets;
            state.webhooks = result.webhooks;
            state.settingsIssue = '';
            fields.webhookUrl.value = '';
            dialogs.target.close();
            renderTargets(result.selectedId);
            showMessage(refs.notice, deleting ? '帖子配置已移除。' : '帖子已保存，可以选择图片上传。', 'success');
        } catch (error) {
            showMessage(refs.formStatus, niceError(error), 'warning');
        } finally {
            for (const control of disabledFields) control.disabled = false;
        }
    }

    function review(items, retry = false) {
        if (state.sending || !items.length) return;
        const missing = items.filter(item => !item.target);
        if (missing.length) {
            const names = [...new Set(missing.map(item => item.image.role))];
            return showMessage(refs.notice, `这些角色还没配置唯一的帖子：${names.join('、')}。请添加对应帖子，或为本次上传手动选择一个帖子。`, 'warning');
        }
        refs.confirmList.replaceChildren(...[...groupByThread(items).values()].map(threadItems => {
            const { target } = threadItems[0];
            const item = make('li');
            item.append(link(target.label, threadLink(target)), make('span', '', `${threadItems.length} 张`));
            return item;
        }));
        refs.confirmText.textContent = retry ? '如果已在帖子里看到这张图，请返回。确认帖子里没有这张图后，可以重试。' : '下面的图片会作为回复发到对应的 Discord 帖子。';
        refs.confirmButton.textContent = retry ? '确认重试' : `上传 ${items.length} 张`;
        refs.deliveryMode.hidden = retry || items.length < 2;
        refs.batchHint.hidden = !usesBatchMode();
        refs.metadataOption.hidden = retry;
        refs.stripMetadata.checked = retry ? items[0].stripMetadata : true;
        state.draft = { items, retry };
        dialogs.confirm.returnValue = '';
        dialogs.confirm.showModal();
    }

    function usesBatchMode() {
        return !refs.deliveryMode.hidden && refs.confirmForm.elements.deliveryMode.value === 'batch';
    }

    function planned() {
        const chosen = refs.targets.value;
        return [...state.selected.values()].map(image => {
            const matches = state.targets.filter(target => chosen === autoTarget ? target.folder === image.folder : target.id === chosen);
            return { image, target: matches.length === 1 ? matches[0] : null };
        });
    }

    function renderResults() {
        refs.resultsSection.hidden = !state.results.length;
        refs.results.replaceChildren(...state.results.map(result => {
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
        }));
    }

    function setSending(sending) {
        state.sending = sending;
        for (const action of ['add', 'edit', 'refresh']) actions[action].disabled = sending;
        refs.targets.disabled = sending || !state.targets.length;
        renderSelection();
        renderResults();
    }

    async function upload({ items, retry, stripMetadata, together }) {
        if (state.sending) return;
        state.results = retry ? state.results.filter(item => item !== items[0]) : [];
        setSending(true);
        let successful = 0;
        let duplicates = 0;
        let completed = 0;
        let stopped = false;
        const replies = new Set();
        const batches = makeBatches(items, together);
        try {
            for (let index = 0; index < batches.length && !stopped; index++) {
                const batch = batches[index];
                const { target } = batch[0];
                const range = batch.length === 1 ? `${completed + 1}` : `${completed + 1}–${completed + batch.length}`;
                showMessage(refs.notice, `正在处理 ${range} / ${items.length} · ${target.label}`);
                const images = batch.map(({ image }) => ({ folder: image.folder, fileName: image.fileName }));
                const destination = { targetId: target.id, threadId: target.threadId, retryPending: retry, stripMetadata };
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
                    results = batch.map(() => ({ error: niceError(error), code: error.code, httpStatus: error.status }));
                    stopped = error.name === 'TimeoutError' || error instanceof TypeError;
                }
                results.forEach((result, position) => {
                    const item = batch[position];
                    if (result.status === 'duplicate') duplicates++;
                    if (result.status === 'sent') {
                        successful++;
                        replies.add(result.link);
                    }
                    if (result.status) state.selected.delete(item.image.src);
                    state.results.unshift({ ...item, ...result, stripMetadata, pending: result.code === 'pending' });
                    if (result.httpStatus === 429 || result.code === 'pending') stopped = true;
                });
                completed += batch.length;
                renderSelection();
                renderResults();
            }
        } finally {
            setSending(false);
            const failed = items.length - successful - duplicates;
            const summary = [successful && `已发送 ${successful} 张，${replies.size} 条评论`, duplicates && `已发过 ${duplicates} 张`, failed && `${failed} 张未完成${stopped ? '，其余图片仍保留在选择列表' : ''}`].filter(Boolean).join(' · ');
            showMessage(refs.notice, summary, failed ? 'warning' : 'success');
        }
    }

    actions.refresh.addEventListener('click', refresh);
    actions.add.addEventListener('click', () => openTarget());
    actions.edit.addEventListener('click', () => openTarget(state.targets.find(target => target.id === refs.targets.value)));
    actions.delete.addEventListener('click', () => updateTarget());
    actions['close-target'].addEventListener('click', () => dialogs.target.close());
    dialogs.target.addEventListener('cancel', event => { if (actions['close-target'].disabled) event.preventDefault(); });
    dialogs.target.addEventListener('close', () => { fields.webhookUrl.value = ''; });
    refs.targetForm.addEventListener('submit', updateTarget);
    fields.webhookId.addEventListener('change', syncWebhook);
    refs.targets.addEventListener('change', syncTarget);
    for (const [element, event] of [[refs.search, 'input'], [refs.folders, 'change']]) {
        element.addEventListener(event, () => { state.limit = pageSize; renderGallery(); renderSelection(); });
    }
    actions.clear.addEventListener('click', () => { state.selected.clear(); renderSelection(); });
    actions.more.addEventListener('click', () => { state.limit += pageSize; renderGallery(); renderSelection(); });
    actions['select-page'].addEventListener('click', () => {
        const visible = visibleImages().slice(0, state.limit);
        for (const image of visible) {
            if (state.selected.size === selectionLimit) break;
            state.selected.set(image.src, image);
        }
        const capped = visible.some(image => !state.selected.has(image.src));
        showMessage(refs.notice, capped ? `每批最多选 ${selectionLimit} 张，请分批上传。` : '', 'warning');
        renderSelection();
    });
    actions['preview-select'].addEventListener('click', () => toggleImage(state.preview));
    actions.review.addEventListener('click', () => review(planned()));
    refs.deliveryMode.addEventListener('change', () => { refs.batchHint.hidden = !usesBatchMode(); });
    dialogs.confirm.addEventListener('close', () => {
        if (dialogs.confirm.returnValue === 'send' && state.draft) void upload({ ...state.draft, stripMetadata: refs.stripMetadata.checked, together: usesBatchMode() });
        state.draft = null;
    });

    function attachLauncher() {
        const menu = document.querySelector('#extensionsMenu');
        if (!menu) return false;
        const launch = make('button', 'bd-launch list-group-item flex-container flexGap5 interactable');
        launch.type = 'button';
        launch.append(icon('paper-plane'), make('span', '', '柏宝绘 · 图库投递'));
        launch.addEventListener('click', () => {
            if (main.open) return;
            main.showModal();
            main.querySelector('h1').focus();
            if (!state.sending) void refresh();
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
