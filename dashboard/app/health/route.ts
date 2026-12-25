/**
 * Liveness, for the container's health check: this process answers. It asks
 * neither the API nor who is calling, so it has nothing to give away.
 */
export function GET() {
  return new Response('ok');
}
