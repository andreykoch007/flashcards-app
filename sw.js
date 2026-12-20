const CACHE_NAME = 'smart-cards-cache-v1.6.0-ny2';
const SHARE_INBOX_CACHE = 'sc-share-inbox';
const SHARE_PAYLOAD_PATH = './__shared-payload__';
const NETWORK_TIMEOUT_MS = 1500;

const CORE_ASSETS = [
    './',
    './index.html',
    './manifest.json',
    './icon.png',
    './icon-192.png',
    './icon-maskable.png',
    './apple-touch-icon.png',
    './privacy-policy.pdf'
];

function resolveScopeUrl(relativePath) {
    return new URL(relativePath, self.registration.scope).href;
}

function resolveSafeSameOriginUrl(rawUrl) {
    const fallbackUrl = resolveScopeUrl('./');
    try {
        const candidate = new URL(String(rawUrl || './'), self.registration.scope);
        if (candidate.origin !== self.location.origin) {
            return fallbackUrl;
        }
        if (!candidate.href.startsWith(self.registration.scope)) {
            return fallbackUrl;
        }
        return candidate.href;
    } catch (e) {
        return fallbackUrl;
    }
}

function isValidHtmlResponse(response) {
    if (!response || !response.ok || response.type !== 'basic') return false;
    const contentType = response.headers.get('content-type') || '';
    return contentType.includes('text/html');
}

async function cacheCoreAssets(cache) {
    const scopeRoot = resolveScopeUrl('./');
    const indexUrl = resolveScopeUrl('./index.html');

    await Promise.all(
        CORE_ASSETS.map(async (assetPath) => {
            const targetUrl = resolveScopeUrl(assetPath);
            try {
                const request = new Request(targetUrl, { cache: 'reload' });
                const response = await fetch(request);
                if (!response || !response.ok) return;

                if (targetUrl === scopeRoot || targetUrl === indexUrl) {
                    if (!isValidHtmlResponse(response)) return;
                    await cache.put(scopeRoot, response.clone());
                    await cache.put(indexUrl, response.clone());
                } else {
                    await cache.put(targetUrl, response.clone());
                }
            } catch (e) {
                // Игнорируем временный сбой отдельного необязательного ресурса при установке
            }
        })
    );
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cacheCoreAssets(cache))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys
                    .filter((key) => key.startsWith('smart-cards-') && key !== CACHE_NAME)
                    .map((oldKey) => caches.delete(oldKey))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

function isPromoPath(requestUrl) {
    try {
        return new URL(requestUrl).pathname.endsWith('/promo.html');
    } catch (e) {
        return false;
    }
}

function isHtmlPagePath(pathname) {
    const lower = String(pathname || '').toLowerCase();
    if (lower.endsWith('/') || lower.endsWith('/index.html') || lower.endsWith('/promo.html')) {
        return true;
    }
    const lastSegment = lower.split('/').pop() || '';
    return !lastSegment.includes('.') || lastSegment.endsWith('.html') || lastSegment.endsWith('.htm');
}

async function matchHtmlFromCache(requestUrl, isPromo) {
    const cache = await caches.open(CACHE_NAME);
    if (isPromo) {
        const promoUrl = resolveScopeUrl('./promo.html');
        return (
            (await cache.match(promoUrl, { ignoreSearch: true })) ||
            (await cache.match(requestUrl, { ignoreSearch: true }))
        );
    }
    const scopeRoot = resolveScopeUrl('./');
    const indexUrl = resolveScopeUrl('./index.html');

    return (
        (await cache.match(requestUrl, { ignoreSearch: true })) ||
        (await cache.match(indexUrl)) ||
        (await cache.match(scopeRoot))
    );
}

async function handleNavigationRequest(event) {
    const request = event.request;
    const isPromo = isPromoPath(request.url);
    const scopeRoot = resolveScopeUrl('./');
    const indexUrl = resolveScopeUrl('./index.html');
    const promoUrl = resolveScopeUrl('./promo.html');

    const cachedHtml = await matchHtmlFromCache(request.url, isPromo);

    const networkUpdatePromise = fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
        .then(async (response) => {
            if (!isValidHtmlResponse(response)) {
                return null;
            }
            const cache = await caches.open(CACHE_NAME);
            if (isPromo) {
                await cache.put(promoUrl, response.clone());
            } else {
                await cache.put(scopeRoot, response.clone());
                await cache.put(indexUrl, response.clone());
            }
            return response;
        })
        .catch(() => null);

    // Если в кэше ещё ничего нет (самый первый запуск) — ждём сеть
    if (!cachedHtml) {
        const fresh = await networkUpdatePromise;
        if (fresh) return fresh;
        return new Response(
            '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Умные карточки — нет сети</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;"><div><h1 style="font-size:20px;margin-bottom:8px;">Нет подключения к интернету</h1><p style="font-size:14px;color:#94a3b8;line-height:1.5;">Откройте приложение один раз при работающем интернете, чтобы сохранить его на устройство.</p></div></body></html>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
    }

    // Если кэш уже есть: даём сети 1.5 сек (на медленном/висящем мобильном интернете не зависаем),
    // а при офлайне networkUpdatePromise сразу вернёт null за пару миллисекунд -> отдаём кэш мгновенно!
    event.waitUntil(networkUpdatePromise);

    return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timerId);
            resolve(res);
        };

        const timerId = setTimeout(() => {
            finish(cachedHtml);
        }, NETWORK_TIMEOUT_MS);

        networkUpdatePromise.then((freshResponse) => {
            if (freshResponse) {
                finish(freshResponse);
            } else {
                finish(cachedHtml);
            }
        });
    });
}

async function handleStaticAssetRequest(event) {
    const request = event.request;
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch: true });

    const revalidatePromise = fetch(request)
        .then(async (response) => {
            if (response && response.ok && response.type === 'basic') {
                await cache.put(request, response.clone());
            }
            return response;
        })
        .catch(() => null);

    if (cached) {
        event.waitUntil(revalidatePromise);
        return cached;
    }

    const fresh = await revalidatePromise;
    if (fresh) return fresh;
    return Response.error();
}

async function handleDocumentAssetRequest(event) {
    const request = event.request;
    const cache = await caches.open(CACHE_NAME);
    try {
        const response = await fetch(request, { cache: 'no-cache', credentials: 'same-origin' });
        if (response && response.ok && response.type === 'basic') {
            await cache.put(request, response.clone());
            return response;
        }
        if (response) {
            return response;
        }
    } catch (e) {}

    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    return Response.error();
}

function isShareTargetPostUrl(url) {
    try {
        const expected = new URL('./share-import', self.registration.scope);
        return url.origin === expected.origin && url.pathname.replace(/\/+$/, '') === expected.pathname.replace(/\/+$/, '');
    } catch (e) {
        return false;
    }
}

async function handleShareTargetPost(event) {
    const redirectUrl = resolveScopeUrl('./index.html?share_import=1');
    try {
        const formData = await event.request.formData();
        const sharedFile = formData.get('file');
        const cache = await caches.open(SHARE_INBOX_CACHE);
        const payloadUrl = resolveScopeUrl(SHARE_PAYLOAD_PATH);

        if (sharedFile && typeof sharedFile.arrayBuffer === 'function' && sharedFile.size > 0) {
            const bytes = await sharedFile.arrayBuffer();
            const safeName = String(sharedFile.name || 'shared-deck.txt').slice(0, 180);
            await cache.put(payloadUrl, new Response(bytes, {
                headers: {
                    'Content-Type': sharedFile.type || 'application/octet-stream',
                    'X-Share-Kind': 'file',
                    'X-Share-Filename': encodeURIComponent(safeName)
                }
            }));
        } else {
            const text = String(formData.get('text') || '');
            const title = String(formData.get('title') || '');
            const sharedUrl = String(formData.get('url') || '');
            await cache.put(payloadUrl, new Response(JSON.stringify({
                kind: 'text',
                title: title.slice(0, 180),
                text: text.slice(0, 500000),
                url: sharedUrl.slice(0, 1000)
            }), {
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'X-Share-Kind': 'text'
                }
            }));
        }
    } catch (e) {}
    return Response.redirect(redirectUrl, 303);
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    let url;
    try {
        url = new URL(request.url);
    } catch (e) {
        return;
    }
    if (url.origin !== self.location.origin) return;

    if (request.method === 'POST' && isShareTargetPostUrl(url)) {
        event.respondWith(handleShareTargetPost(event));
        return;
    }

    if (request.method !== 'GET') return;
    if (url.pathname.startsWith('/@') || url.pathname.startsWith('/node_modules/') || url.pathname.startsWith('/src/')) return;

    const accept = request.headers.get('accept') || '';
    const htmlPath = isHtmlPagePath(url.pathname);
    const isNavigation =
        htmlPath && (
            request.mode === 'navigate' ||
            accept.includes('text/html') ||
            url.pathname.endsWith('/') ||
            url.pathname.endsWith('/index.html')
        );

    if (isNavigation) {
        event.respondWith(handleNavigationRequest(event));
        return;
    }

    if (url.pathname.toLowerCase().endsWith('/version.json')) {
        event.respondWith(fetch(request, { cache: 'no-store' }));
        return;
    }

    if (url.pathname.toLowerCase().endsWith('.pdf')) {
        event.respondWith(handleDocumentAssetRequest(event));
        return;
    }

    event.respondWith(handleStaticAssetRequest(event));
});

self.addEventListener('push', (event) => {
    let data = {};
    try {
        if (event.data) {
            data = event.data.json();
        }
    } catch (e) {
        data = { body: event.data ? event.data.text() : '' };
    }

    const title = String(data?.title || 'Умные карточки').slice(0, 120);
    const iconUrl = resolveScopeUrl('./icon.png?v=ny2');
    const safeUrl = resolveSafeSameOriginUrl(data?.url);
    const options = {
        body: String(data?.body || 'Пора повторить карточки и продлить огонёк!').slice(0, 400),
        icon: iconUrl,
        badge: iconUrl,
        tag: String(data?.tag || 'smart-cards-push').slice(0, 80),
        renotify: Boolean(data?.renotify),
        data: {
            url: safeUrl
        }
    };

    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const rawUrl = event.notification && event.notification.data && event.notification.data.url
        ? event.notification.data.url
        : './';
    const targetUrl = resolveSafeSameOriginUrl(rawUrl);
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
            for (const client of clients) {
                if ('focus' in client) {
                    return client.focus();
                }
            }
            if (self.clients.openWindow) {
                return self.clients.openWindow(targetUrl);
            }
        })
    );
});
