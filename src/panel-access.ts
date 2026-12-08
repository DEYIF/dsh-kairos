import type { IncomingMessage } from 'node:http'

export function isLocalPanelRequest(
  req: IncomingMessage,
  server: { host: string; port: number },
  options?: { mutation?: boolean },
): boolean {
  const host = req.headers.host
  const origin = req.headers.origin
  return server.host === '127.0.0.1'
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
    && (host === `127.0.0.1:${server.port}` || host === `localhost:${server.port}`)
    && req.headers['x-kairos-request'] === '1'
    && (origin === `http://${host}` || (!options?.mutation && origin === undefined))
}
