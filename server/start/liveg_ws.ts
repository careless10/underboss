/*
|--------------------------------------------------------------------------
| Live G WebSocket
|--------------------------------------------------------------------------
|
| /api/liveg/ws?ticket=…&voice=… relays phone audio to Gemini Live (app/services/liveg.ts).
| The ticket comes from POST /api/liveg/ticket, which needs the normal login cookie.
|
*/

import { WebSocketServer } from 'ws'
import app from '@adonisjs/core/services/app'
import server from '@adonisjs/core/services/server'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { Relay, redeemTicket } from '#services/liveg'

app.ready(() => {
  const http = server.getNodeServer()
  if (!http) return logger.warn('liveg: no HTTP server to attach the WebSocket to')
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/api/liveg/ws') return
    const expected = env.get('PUBLIC_ORIGIN')
    const origin = req.headers.origin
    const host = req.headers['x-forwarded-host'] ?? req.headers.host
    const originOk = expected ? origin === expected : !origin || new URL(origin).host === host
    if (!originOk || !redeemTicket(url.searchParams.get('ticket'))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      return socket.destroy()
    }
    wss.handleUpgrade(req, socket, head, (ws) => new Relay(ws, url.searchParams.get('voice')))
  })
  logger.info('liveg: WebSocket endpoint ready at /api/liveg/ws')
})
