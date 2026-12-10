import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import {
  attachmentsDir,
  findAttachment,
  MAX_ATTACHMENT,
  MEDIA_FILE_TYPES,
  newAttachmentId,
  safeName,
} from '#services/attachments'

export default class AttachmentsController {
  /**
   * POST /api/attachments, multipart with one `file` (a picture, audio or video from his iPhone) → the stored
   * file: `{ id, path, name, kind, size }`. Chat sends the id with his message (`POST /api/turns`
   * `attachments`), Notes with the note (`POST /api/notes` `attachment`).
   *
   * Read here, not by the bodyparser (`processManually` in config/bodyparser.ts): every other route
   * keeps the 15 MB limit, and this one's 100 MB is only read once the sign-in check has passed,
   * so nobody can push big uploads at the public address.
   */
  async store({ request, response }: HttpContext) {
    let tmp: string | undefined
    request.multipart.onFile(
      'file',
      { size: MAX_ATTACHMENT, extnames: Object.keys(MEDIA_FILE_TYPES) },
      async (part, reportChunk) => {
        tmp = path.join(os.tmpdir(), `voice-attachment-${randomBytes(8).toString('hex')}`)
        part.on('data', reportChunk)
        await pipeline(part, fs.createWriteStream(tmp))
        return { tmpPath: tmp }
      }
    )
    try {
      await request.multipart.process({ limit: MAX_ATTACHMENT })
    } catch (error) {
      if (tmp) fs.rmSync(tmp, { force: true })
      return response.badRequest({ error: (error as Error).message || "The upload didn't finish" })
    }
    const upload = request.file('file')
    const drop = () => tmp && fs.rmSync(tmp, { force: true })
    if (!upload) return response.badRequest({ error: 'No file came with the upload' })
    if (!upload.isValid) {
      drop()
      return response.badRequest({ error: upload.errors[0]?.message ?? "That file can't be used" })
    }
    // The name's own extension when it's audio/video (an .m4a whose bytes read as "mp4" stays
    // audio); the detected one otherwise. Adonis has already refused a file whose bytes aren't media.
    const named = (upload.clientName.split('.').pop() ?? '').toLowerCase()
    const ext = MEDIA_FILE_TYPES[named] ? named : (upload.extname ?? '').toLowerCase()
    if (!MEDIA_FILE_TYPES[ext]) {
      drop()
      return response.badRequest({ error: 'Only pictures, audio and video can be attached' })
    }
    const id = newAttachmentId()
    fs.mkdirSync(attachmentsDir(), { recursive: true })
    await upload.move(attachmentsDir(), { name: `${id}-${safeName(upload.clientName, ext)}` })
    const saved = findAttachment(id)
    if (!saved) return response.internalServerError({ error: "The file couldn't be saved" })
    logger.info({ id, kind: saved.kind, size: saved.size }, 'attachment saved')
    return saved
  }
}
