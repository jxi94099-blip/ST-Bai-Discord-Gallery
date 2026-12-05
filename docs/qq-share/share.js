const channel = 'bai-discord-qq-share';
const formats = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const status = document.querySelector('#status');
const button = document.querySelector('#share');
const choose = document.querySelector('#choose');
const picker = document.querySelector('#pick-files');
const downloads = document.querySelector('#downloads');
const list = document.querySelector('#files');
const downloadUrls = [];
let files = [];

function isShareable() {
    return files.length > 0 && typeof navigator.share === 'function'
        && navigator.canShare?.({ files }) !== false;
}

function validFiles(items) {
    return Array.isArray(items) && items.length > 0 && items.length <= 10
        && items.every(file => file instanceof File && formats.has(file.type) && file.size > 0 && file.size <= 20 * 1024 * 1024)
        && items.reduce((total, file) => total + file.size, 0) <= 64 * 1024 * 1024;
}

function showFiles(incoming) {
    files = incoming;
    releaseDownloads();
    list.replaceChildren();
    for (const file of files) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        const downloadUrl = URL.createObjectURL(file);
        downloadUrls.push(downloadUrl);
        link.href = downloadUrl;
        link.download = file.name;
        link.textContent = file.name;
        row.append(link);
        list.append(row);
    }
    const available = isShareable();
    button.hidden = !available;
    button.disabled = !available;
    downloads.hidden = false;
    downloads.open = !available;
    status.textContent = available ? `已准备好 ${files.length} 张图片。打开分享菜单后选择 QQ。`
        : '当前浏览器无法直接分享这批图片，可以下载后在 QQ 发送。';
}

function releaseDownloads() {
    for (const url of downloadUrls) URL.revokeObjectURL(url);
    downloadUrls.length = 0;
}

function showFallback(message) {
    status.textContent = message;
    choose.hidden = false;
}

function start() {
    if (window !== window.top) {
        status.textContent = '请在独立标签页打开分享页。';
        return;
    }
    const params = new URLSearchParams(location.hash.slice(1));
    const token = params.get('token');
    const origin = params.get('origin');
    const sender = window.opener;
    let trustedOrigin;
    try {
        const parsed = new URL(origin);
        trustedOrigin = ['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin;
    } catch { /* A direct visit does not include a source. */ }
    if (!trustedOrigin || !/^[a-f0-9]{32}$/.test(token ?? '')) {
        showFallback('这里还没有图片。可以从图库投递打开分享页，或在这里选择本机图片。');
        return;
    }
    if (!sender) {
        history.replaceState(null, '', location.pathname + location.search);
        showFallback('浏览器断开了与酒馆的连接。请在酒馆下载图片，再回到这里选择本机图片。');
        return;
    }
    const finish = () => {
        clearTimeout(timeout);
        window.removeEventListener('message', receive);
        history.replaceState(null, '', location.pathname + location.search);
    };
    const receive = event => {
        if (event.source !== sender || event.origin !== origin || event.data?.channel !== channel
            || event.data?.token !== token || event.data?.type !== 'files') return;
        finish();
        if (!validFiles(event.data.files)) {
            showFallback('未能读取图库传来的图片。请返回酒馆重新准备，或选择本机图片。');
            sender.postMessage({ channel, token, type: 'invalid' }, origin);
            return;
        }
        showFiles(event.data.files);
        sender.postMessage({ channel, token, type: 'received' }, origin);
    };
    const timeout = setTimeout(() => {
        finish();
        showFallback('没有收到图片。请保留酒馆标签页后重试，或选择本机图片。');
    }, 18_000);
    window.addEventListener('message', receive);
    sender.postMessage({ channel, token, type: 'ready' }, origin);
}

choose.addEventListener('click', () => picker.click());
picker.addEventListener('change', () => {
    const incoming = Array.from(picker.files);
    picker.value = '';
    if (!incoming.length) return;
    if (validFiles(incoming)) showFiles(incoming);
    else status.textContent = '请选择 1–10 张 PNG、JPEG、WebP 或 GIF 图片，每张不超过 20 MiB，合计不超过 64 MiB。';
});

button.addEventListener('click', async () => {
    if (!isShareable() || button.disabled) return;
    button.disabled = true;
    try {
        await navigator.share({ files });
        status.textContent = '已交给系统分享。发送结果请在 QQ 中查看。';
    } catch (error) {
        if (error.name !== 'AbortError') {
            downloads.open = true;
            status.textContent = '系统分享未完成。可以下载图片后在 QQ 发送。';
        }
    } finally {
        button.disabled = !isShareable();
    }
});

window.addEventListener('pagehide', event => {
    if (!event.persisted) releaseDownloads();
});

start();
