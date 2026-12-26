// Keep account verification tied to the real same-origin session.
const endpoint = '/api/users/me';
const messages = {
    redirect: '身份接口发生了重定向。请在原酒馆地址确认已登录，再重新打开图库。',
    html: '身份接口返回了网页，不是账号 JSON。请在原酒馆确认登录；若已登录，检查反向代理是否把 /api/users/me 转到了网页。',
    empty: '身份接口返回空响应。请重新打开图库；如果仍然出现，请核对酒馆或代理的 API 响应。',
    invalid: '身份接口没有返回可解析的 JSON。请核对酒馆或代理的 API 响应。',
    shape: '身份接口的 JSON 缺少有效的账号标识 handle，无法确认是当前酒馆账号。',
    denied: '身份接口拒绝了本次操作。请在当前酒馆确认登录。',
    auth: '酒馆未确认本次登录或拒绝访问。请在原酒馆重新登录，再打开图库。',
    http: '酒馆身份接口不可用。请核对此酒馆的 API，而不是 Discord 设置。',
    timeout: '读取酒馆账号响应超时。请在连接稳定后重试。',
    network: '读取酒馆账号响应时连接中断。请在连接稳定后重试。',
};
function problem(kind, status) {
    const prefix = 'GET ' + endpoint + (status ? '（HTTP ' + status + '）' : '：');
    return Object.assign(new Error(prefix + messages[kind]), { code: 'gallery-account-' + kind, status });
}
export async function readAccountProfile(headers, { signal } = {}) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set('Accept', 'application/json');
    for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) throw signal.reason;
        const controller = new AbortController();
        const abort = () => controller.abort(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => controller.abort(), 12_000);
        let response;
        try {
            response = await fetch(endpoint, { method: 'GET', headers: requestHeaders,
                credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: controller.signal });
            if (response.type === 'opaqueredirect' || response.redirected || response.status >= 300 && response.status < 400) {
                throw problem('redirect', response.status);
            }
            if (!response.ok) throw problem([401, 403].includes(response.status) ? 'auth' : 'http', response.status);
            const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
            if (type === 'text/html' || type === 'application/xhtml+xml') throw problem('html', response.status);
            const text = (await response.text()).trim();
            if (!text) throw problem('empty', response.status);
            if (/^<(?:!doctype\s+html|html\b|head\b|body\b|form\b)/i.test(text)) throw problem('html', response.status);
            let body;
            try { body = JSON.parse(text); } catch { throw problem('invalid', response.status); }
            if (body?.error || body?.ok === false || body?.success === false) throw problem('denied', response.status);
            if (typeof body?.handle !== 'string' || !body.handle.trim()) throw problem('shape', response.status);
            return { handle: body.handle };
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (typeof error?.code === 'string' && error.code.startsWith('gallery-account-')) {
                if (!attempt && ['gallery-account-empty', 'gallery-account-invalid'].includes(error.code)) continue;
                throw error;
            }
            if (attempt === 1) throw problem(controller.signal.aborted ? 'timeout' : 'network', response?.status);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    }
}
