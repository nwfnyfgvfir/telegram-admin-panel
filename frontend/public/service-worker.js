const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload;
    try { payload = event.data?.json(); } catch { return; }
    if (payload?.type !== 'telegram-message' || typeof payload.account !== 'string' || !ACCOUNT_ID.test(payload.account)) return;
    const chat = Number.isSafeInteger(payload.chat) ? payload.chat : '';
    await self.registration.showNotification('Telegram 新消息', {
      body: '打开会话工作台查看。', tag: `telegram:${payload.account}:${chat}`, silent: payload.silent === true,
      data: { account: payload.account },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  const account = event.notification.data?.account;
  event.notification.close();
  if (typeof account !== 'string' || !ACCOUNT_ID.test(account)) return;
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = clients.find((client) => new URL(client.url).pathname === '/');
    if (app) {
      app.postMessage({ type: 'open-telegram-account', account });
      await app.focus();
    } else {
      const url = new URL('/', self.location.origin);
      url.searchParams.set('account', account);
      await self.clients.openWindow(url.href);
    }
  })());
});

self.addEventListener('pushsubscriptionchange', (event) => {
  if (!event.oldSubscription || !event.newSubscription) return;
  event.waitUntil((async () => {
    const prior = new URL(event.oldSubscription.endpoint);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prior.href));
    const previous = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const { endpoint, keys } = event.newSubscription.toJSON();
    await fetch('/api/notifications/push', {
      method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Panel-Request': '1' },
      body: JSON.stringify({ endpoint, keys, previous }),
    });
  })());
});
