import fs from 'node:fs'
import type { HttpContext } from '@adonisjs/core/http'
import { isAuthenticated } from '#middleware/auth_middleware'
import { getMedia, listMedia, removeMedia, signedMediaPath, validMediaToken } from '#services/media'

export default class MediaController {
  /** GET /api/media → images and videos sessions have sent, newest first, each with a signed link. */
  async index() {
    return { media: listMedia().map((m) => ({ ...m, url: signedMediaPath(m.id) })) }
  }

  /** DELETE /api/media/:id → off the Media list only; the file on this Mac is never touched. */
  async destroy({ params, response }: HttpContext) {
    if (!removeMedia(String(params.id))) return response.notFound({ error: 'Unknown media' })
    return { removed: true }
  }

  /**
   * GET /api/media/:id → the image or video. Honours Range requests, which Safari needs
   * before it will play a video.
   */
  async show(ctx: HttpContext) {
    const { params, request, response } = ctx
    // Signed in (cookie), or a signed link from index(): this route sits outside the auth group.
    if (!isAuthenticated(ctx) && !validMediaToken(String(params.id), String(request.input('t') ?? ''))) {
      return response.unauthorized({ error: 'Not signed in' })
    }
    const item = getMedia(String(params.id))
    if (!item) return response.notFound({ error: 'Unknown media' })
    let size: number
    try {
      size = fs.statSync(item.file).size
    } catch {
      return response.notFound({ error: 'The file is gone' })
    }

    response.header('Content-Type', item.mime)
    response.header('Accept-Ranges', 'bytes')
    response.header('Cache-Control', 'private, max-age=3600')
    response.header('X-Content-Type-Options', 'nosniff')
    // "Save" in a browser without a share sheet: download instead of showing it.
    if (request.input('download')) {
      response.header('Content-Disposition', `attachment; filename="${String(item.name ?? 'file').replace(/[^\w.\- ]+/g, '_')}"`)
    }

    const range = /^bytes=(\d*)-(\d*)$/.exec(request.header('range') ?? '')
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2])
      let end = range[1] && range[2] ? Number(range[2]) : size - 1
      start = Math.max(0, start)
      end = Math.min(end, size - 1)
      if (start > end) {
        response.header('Content-Range', `bytes */${size}`)
        return response.status(416).send('')
      }
      response.status(206)
      response.header('Content-Range', `bytes ${start}-${end}/${size}`)
      response.header('Content-Length', String(end - start + 1))
      return response.stream(fs.createReadStream(item.file, { start, end }))
    }
    response.header('Content-Length', String(size))
    return response.stream(fs.createReadStream(item.file))
  }
}
