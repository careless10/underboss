/*
|--------------------------------------------------------------------------
| Live transcription WebSocket
|--------------------------------------------------------------------------
|
| /api/stt/ws?ticket=… : Fake real-time's microphone stream for OpenAI live transcription
| (app/services/live_stt.ts). The ticket comes from POST /api/liveg/ticket (normal login cookie),
| the same as the Live call's socket. Off (403) with LIVE_STT=0 or a paid relay: the phone then
| uploads each turn's recording as before.
|
*/

import { WebSocketServer } from 'ws'
import app from '@adonisjs/core/services/app'
import server from '@adonisjs/core/services/server'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { redeemTicket } from '#services/liveg'
import { liveSttEnabled, phoneStream } from '#services/live_stt'

app.ready(() => {
  const http = server.getNodeServer()
  if (!http) return logger.warn('live stt: no HTTP server to attach the WebSocket to')
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 })
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/api/stt/ws') return
    const expected = env.get('PUBLIC_ORIGIN')
    const origin = req.headers.origin
    const host = req.headers['x-forwarded-host'] ?? req.headers.host
    const originOk = expected ? origin === expected : !origin || new URL(origin).host === host
    if (!liveSttEnabled() || !originOk || !redeemTicket(url.searchParams.get('ticket'))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      return socket.destroy()
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // between turns nothing flows: a ping every 30 s keeps the tunnel from closing it (the phone answers by itself)
      const ping = setInterval(() => ws.ping(), 30_000)
      ws.on('close', () => clearInterval(ping))
      phoneStream(ws)
    })
  })
  logger.info('live stt: WebSocket endpoint ready at /api/stt/ws')
})
