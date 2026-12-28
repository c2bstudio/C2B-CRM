/** For the deploy's health check, which knows no domain. */
export function GET() {
  return new Response('ok');
}
