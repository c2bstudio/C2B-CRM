// Shows a page of our own when there is no connection. Nothing else is kept:
// records stay on the server, so a shared or lost phone holds none.
const CACHE = 'offline-1';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.add(new Request('/offline.html', { cache: 'reload' }))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(async () => (await caches.match('/offline.html')) ?? Response.error()));
});

// A push carries nothing: what is new comes from our own API, as the person signed in here.
const API = new URL(location.href).searchParams.get('api');

/** Never a name or a message: the next person at this device, or anyone near a locked phone, could read it. */
function describe(n) {
  if (n.kind === 'lead_new') return { title: 'New lead', body: 'Open the app to see it.', url: `/leads/${n.lead.id}` };
  if (n.kind === 'message_new') return { title: 'New message', body: 'Open the app to read it.', url: `/inbox?c=${n.conversation.id}` };
  if (n.booking) {
    const title = { booking_new: 'New meeting', booking_moved: 'Meeting moved', booking_cancelled: 'Meeting cancelled' }[n.kind];
    return { title, body: new Date(n.booking.startsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), url: '/meetings' };
  }
  if (n.kind === 'support_reply') return { title: 'Your question was answered', body: 'Open the app to read it.', url: '/help' };
  if (n.kind !== 'task_due') throw new Error('newer than this worker');
  return { title: 'Task due', body: 'Open the app to see it.', url: '/tasks' };
}

/** Changes with whoever turns pushes on here. */
const endpoint = async () => (await self.registration.pushManager.getSubscription())?.endpoint;

async function latest(mine) {
  try {
    if (!mine) throw new Error('off');
    const res = await fetch(`${API}/v1/notifications?all=1`, { credentials: 'include', signal: AbortSignal.timeout(8000) });
    // Only one that was pushed a moment ago can be the news. Without one, it is in another workspace than the one open here.
    const found = (await res.json()).items.find((n) => !n.readAt && n.pushedAt && Date.now() - Date.parse(n.pushedAt) < 2 * 60_000);
    // Turned off or signed out while this was on its way, and perhaps on again for someone else.
    if ((await endpoint()) !== mine) throw new Error('off');
    return { ...describe(found), tag: found.id };
  } catch {
    // Signed out, offline, or for another workspace. The browser insists on showing something.
    return { title: 'Something new in your CRM', body: 'Open the app to see it.', url: '/', tag: 'new' };
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    const mine = await endpoint();
    const { title, body, url, tag } = await latest(mine);
    await self.registration.showNotification(title, { body, tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url } });
    // Signed out in this very moment: signing out may not have seen it yet.
    if ((await endpoint()) !== mine) for (const n of await self.registration.getNotifications({ tag })) n.close();
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data.url, location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(async (open) => {
    const [client] = open;
    if (!client) return self.clients.openWindow(url);
    return client.focus().then((c) => c.navigate(url)).catch(() => self.clients.openWindow(url));
  }));
});
