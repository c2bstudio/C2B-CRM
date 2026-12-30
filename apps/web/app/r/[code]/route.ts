import { NextResponse, type NextRequest } from 'next/server';
import { PARTNER_CODE } from '@c2b/schemas';
import { REF_COOKIE } from '@/lib/partner';

/** A partner's link: remembers who sent the visitor for 60 days. The newest link counts. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const code = (await params).code.toLowerCase();
  const res = new NextResponse(null, { status: 307, headers: { location: '/sign-up', 'cache-control': 'no-store' } });
  // The sign-up page reads it, so it is not HttpOnly. It holds a public code and nothing about the visitor.
  if (PARTNER_CODE.test(code)) res.cookies.set(REF_COOKIE, code, { path: '/', maxAge: 60 * 24 * 60 * 60, sameSite: 'lax', secure: req.nextUrl.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https' });
  return res;
}
