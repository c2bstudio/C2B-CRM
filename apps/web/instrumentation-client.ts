/**
 * Browser error tracking. Loaded only when NEXT_PUBLIC_SENTRY_DSN is set, and
 * then lazily, so pages without it ship no Sentry code. URLs lose their query
 * and fragment (#) before sending: invitation links carry a token there.
 */
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

const clean = (url: unknown) => (typeof url === 'string' ? url.split(/[?#]/)[0] : url);

if (dsn) {
  void import('@sentry/browser').then((Sentry) =>
    Sentry.init({
      dsn,
      environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
      tracesSampleRate: 0,
      dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false },
      beforeSend(event) {
        if (event.request) event.request = { url: clean(event.request.url) as string | undefined };
        if (event.user) event.user = event.user.id ? { id: event.user.id } : undefined;
        return event;
      },
      beforeBreadcrumb(crumb) {
        if (crumb.data) {
          for (const key of ['url', 'from', 'to']) if (key in crumb.data) crumb.data[key] = clean(crumb.data[key]);
        }
        return crumb;
      },
    }),
  );
}
