const destination = 'https://jxi94099-blip.github.io/ST-Bai-Discord-Gallery/qq-share/?v=2.10.2';
const channel = 'bai-discord-qq-share';

export function openQQSharePage(files, signal) {
    signal.throwIfAborted();
    const url = new URL(destination);
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    url.hash = new URLSearchParams({ token, origin: location.origin });
    const page = window.open(url.href, '_blank');
    if (!page) throw new Error('浏览器拦截了分享页，请允许打开新标签页后重试。');
    if (page.closed) throw new Error('浏览器断开了两个标签页的连接。请下载图片，再到分享页选择本机图片。');

    return new Promise((resolve, reject) => {
        let transferred = false;
        const finish = (error) => {
            clearTimeout(timeout);
            window.removeEventListener('message', receive);
            signal.removeEventListener('abort', abort);
            if (error) reject(error);
            else resolve();
        };
        const abort = () => finish(signal.reason);
        const receive = event => {
            if (event.origin !== url.origin || event.source !== page
                || event.data?.channel !== channel || event.data?.token !== token) return;
            if (event.data.type === 'ready' && !transferred) {
                transferred = true;
                try {
                    page.postMessage({ channel, token, type: 'files', files }, url.origin);
                } catch {
                    finish(new Error('浏览器没有把图片交给分享页。可以直接下载图片。'));
                }
            } else if (event.data.type === 'received' && transferred) {
                finish();
            } else if (event.data.type === 'invalid') {
                finish(new Error('分享页无法读取这批图片。可以直接下载图片。'));
            }
        };
        const timeout = setTimeout(() => finish(new Error('分享页没有收到图片。请下载图片，再到分享页选择本机图片。')), 20_000);
        window.addEventListener('message', receive);
        signal.addEventListener('abort', abort, { once: true });
    });
}
