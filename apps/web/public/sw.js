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

function describe(n) {
  if (n.kind === 'lead_new') return { title: 'New lead', body: n.lead.name, url: `/leads/${n.lead.id}` };
  if (n.kind === 'message_new') return { title: `Message from ${n.conversation.name || 'a website visitor'}`, body: n.conversation.preview, url: `/inbox?c=${n.conversation.id}` };
  if (n.booking) {
    const title = { booking_new: 'New meeting', booking_moved: 'Meeting moved', booking_cancelled: 'Meeting cancelled' }[n.kind];
    return { title, body: `${n.booking.name}, ${new Date(n.booking.startsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, url: '/meetings' };
  }
  if (n.kind === 'support_reply') return { title: 'Your question was answered', body: 'Open the app to read it.', url: '/help' };
  return { title: 'Task due', body: n.task.title, url: '/tasks' };
}

async function latest() {
  try {
    const res = await fetch(`${API}/v1/notifications`, { credentials: 'include', signal: AbortSignal.timeout(8000) });
    const found = (await res.json()).items.find((n) => !n.readAt);
    return { ...describe(found), tag: found.id };
  } catch {
    // Signed out, offline, or for another workspace. The browser insists on showing something.
    return { title: 'Something new in your CRM', body: 'Open the app to see it.', url: '/', tag: 'new' };
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil(latest().then(({ title, body, url, tag }) =>
    self.registration.showNotification(title, { body, tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url } })));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data.url, location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(async (open) => {
    const [client] = open;
    if (!client) return self.clients.openWindow(url);
    await client.focus();
    return client.navigate(url).catch(() => self.clients.openWindow(url));
  }));
});
