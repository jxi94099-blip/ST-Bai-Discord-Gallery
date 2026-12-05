const channel = 'bai-discord-qq-share';
const formats = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const status = document.querySelector('#status');
const button = document.querySelector('#share');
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
    button.disabled = !available;
    downloads.hidden = false;
    downloads.open = !available;
    status.textContent = available ? `已准备好 ${files.length} 张图片。打开分享菜单后选择 QQ。`
        : '当前浏览器无法直接分享这批图片，可以下载后在 QQ 发送。';
}

function start() {
    const params = new URLSearchParams(location.hash.slice(1));
    const token = params.get('token');
    const origin = params.get('origin');
    const sender = window.opener;
    let trustedOrigin;
    try {
        const parsed = new URL(origin);
        trustedOrigin = ['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin;
    } catch { /* A direct visit does not include a source. */ }
    if (!sender || window !== window.top || !trustedOrigin || !/^[a-f0-9]{32}$/.test(token ?? '')) {
        status.textContent = '请在图库投递里选图，再从「分享到 QQ」打开这个页面。';
        return;
    }
    history.replaceState(null, '', location.pathname + location.search);
    const finish = () => {
        clearTimeout(timeout);
        window.removeEventListener('message', receive);
    };
    const receive = event => {
        if (event.source !== sender || event.origin !== origin || event.data?.channel !== channel
            || event.data?.token !== token || event.data?.type !== 'files') return;
        finish();
        if (!validFiles(event.data.files)) {
            status.textContent = '图片读取失败。请返回图库重新准备图片。';
            sender.postMessage({ channel, token, type: 'invalid' }, origin);
            return;
        }
        showFiles(event.data.files);
        sender.postMessage({ channel, token, type: 'received' }, origin);
    };
    const timeout = setTimeout(() => {
        finish();
        status.textContent = '没有收到图片。请保留酒馆标签页，再从图库重新打开分享页。';
    }, 20_000);
    window.addEventListener('message', receive);
    sender.postMessage({ channel, token, type: 'ready' }, origin);
}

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
    if (event.persisted) return;
    for (const url of downloadUrls) URL.revokeObjectURL(url);
});

start();
