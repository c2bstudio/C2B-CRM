import { resolve } from 'node:path';
import type { NextConfig } from 'next';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
const dev = process.env.NODE_ENV !== 'production';
/** The bucket files are sent to, straight from the browser. */
const storage = process.env.NEXT_PUBLIC_STORAGE_ORIGIN ? ` ${new URL(process.env.NEXT_PUBLIC_STORAGE_ORIGIN).origin}` : '';
/** Cloudflare's check for bots, where it is set up. */
const turnstile = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ? ' https://challenges.cloudflare.com' : '';
/** Our own address: at customers' domains the check for bots is shown from here. */
const own = process.env.NEXT_PUBLIC_WEB_ORIGIN ? new URL(process.env.NEXT_PUBLIC_WEB_ORIGIN).origin : '';
/** Sentry's ingest host, when browser error tracking is configured. */
const sentry = process.env.NEXT_PUBLIC_SENTRY_DSN ? new URL(process.env.NEXT_PUBLIC_SENTRY_DSN).origin : '';

/**
 * Content Security Policy. Scripts and styles come only from this origin
 * (inline allowed for Next.js hydration; a nonce-based policy is a later
 * hardening step), the app may call only its own API, and no site may frame
 * it (clickjacking).
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}${turnstile}`,
  `frame-src 'self'${turnstile}${turnstile && own ? ` ${own}` : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${api}${storage}${sentry ? ` ${sentry}` : ''}${dev ? ' ws:' : ''}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

/** Only the page that opens Meta's sign-up window for WhatsApp may load Meta's script. */
const metaCsp = csp
  .replace("script-src 'self'", "script-src 'self' https://connect.facebook.net")
  .replace("frame-src 'self'", "frame-src 'self' https://www.facebook.com https://web.facebook.com")
  .replace("connect-src 'self'", "connect-src 'self' https://www.facebook.com https://graph.facebook.com https://connect.facebook.net");

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  ...(dev ? [] : [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]),
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // A self-contained server for the Docker image; traced from the monorepo root.
  output: 'standalone',
  outputFileTracingRoot: resolve(process.cwd(), '../..'),
  poweredByHeader: false,
  // Customers' domains, tried out as app.something.localhost.
  ...(dev && { allowedDevOrigins: ['*.localhost', '**.localhost'] }),
  transpilePackages: ['@c2b/schemas', '@c2b/ui'],
  turbopack: {
    rules: {
      '*.css': { loaders: ['@tailwindcss/turbopack'] },
    },
  },
  async headers() {
    const [policy, ...rest] = securityHeaders;
    return [
      { source: '/:path*', headers: [policy!, ...rest.filter((h) => h.key !== 'X-Frame-Options')] },
      { source: '/((?!f/).*)', headers: rest.filter((h) => h.key === 'X-Frame-Options') },
      // A visitor's form is the one page other websites may show in a frame. The later policy wins.
      { source: '/f/:path*', headers: [{ key: policy!.key, value: csp.replace("frame-ancestors 'none'", 'frame-ancestors *') }] },
      // Asked for by its version, so a day old is fine and no screen waits for it twice.
      { source: '/early.js', headers: [{ key: 'Cache-Control', value: 'public, max-age=86400' }] },
      { source: '/settings/whatsapp/connect', headers: [{ key: policy!.key, value: metaCsp }] },
    ];
  },
};

export default nextConfig;
