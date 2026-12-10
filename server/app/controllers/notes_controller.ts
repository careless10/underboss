import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { HttpContext } from '@adonisjs/core/http'
import path from 'node:path'
import { deleteNote, fileDir, IMAGE_TYPES, imageDir, imagePath, listNotes, saveNote } from '#services/notes'
import { findAttachment } from '#services/attachments'

export default class NotesController {
  /** GET /api/notes → newest first. */
  async index() {
    return { notes: listNotes() }
  }

  /**
   * POST /api/notes { name, value, previous?, removeImage?, attachment?, removeFile? } as JSON, or
   * multipart with an `image` file (a photo from the camera or library). `attachment`: an audio or
   * video file already uploaded (POST /api/attachments, id), moved into the note's own folder.
   */
  async save({ request, response }: HttpContext) {
    try {
      let image: string | null | undefined
      const upload = request.file('image', { size: '15mb', extnames: Object.keys(IMAGE_TYPES) })
      if (upload) {
        if (!upload.isValid) return response.badRequest({ error: upload.errors[0]?.message ?? 'That picture can\'t be used' })
        const ext = (upload.extname ?? 'jpg').toLowerCase()
        image = `${randomBytes(16).toString('hex')}.${ext}`
        fs.mkdirSync(imageDir(), { recursive: true })
        await upload.move(imageDir(), { name: image })
      } else if (request.input('removeImage')) image = null
      let attached: { file: string; fileName: string } | null | undefined
      if (request.input('attachment')) {
        const a = findAttachment(String(request.input('attachment')))
        if (!a) return response.badRequest({ error: 'The attached file is no longer on the computer. Attach it again.' })
        const stored = path.basename(a.path)
        fs.mkdirSync(fileDir(), { recursive: true })
        fs.renameSync(a.path, path.join(fileDir(), stored))
        attached = { file: stored, fileName: a.name }
      } else if (request.input('removeFile')) attached = null
      const note = saveNote(
        String(request.input('name') ?? ''),
        String(request.input('value') ?? ''),
        request.input('previous') ? String(request.input('previous')) : undefined,
        image,
        attached
      )
      return { note }
    } catch (error) {
      return response.badRequest({ error: (error as Error).message })
    }
  }

  /** GET /api/notes/image/:file → a note's picture. */
  async image({ params, response }: HttpContext) {
    const p = imagePath(String(params.file))
    if (!p) return response.notFound({ error: 'No such picture' })
    response.header('Content-Type', IMAGE_TYPES[p.split('.').pop()!] ?? 'application/octet-stream')
    response.header('Cache-Control', 'private, max-age=86400')
    response.header('X-Content-Type-Options', 'nosniff')
    return response.stream(fs.createReadStream(p))
  }

  /** POST /api/notes/delete { name } */
  async destroy({ request }: HttpContext) {
    deleteNote(String(request.input('name') ?? ''))
    return { ok: true }
  }
}
