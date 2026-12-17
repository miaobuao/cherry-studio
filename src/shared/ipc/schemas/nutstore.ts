import * as z from 'zod'

import { defineRoute } from '../define'

const nutstoreFileStatSchema = z.object({
  filename: z.string(),
  basename: z.string(),
  lastmod: z.string(),
  size: z.number(),
  type: z.enum(['file', 'directory']),
  etag: z.string().nullable(),
  mime: z.string().optional()
})

export const nutstoreRequestSchemas = {
  'nutstore.sign_in': defineRoute({ input: z.void(), output: z.string().nullable() }),
  'nutstore.sign_out': defineRoute({ input: z.void(), output: z.void() }),
  'nutstore.get_account': defineRoute({ input: z.void(), output: z.string().nullable() }),
  'nutstore.check_connection': defineRoute({ input: z.void(), output: z.boolean() }),
  'nutstore.back_up': defineRoute({
    input: z.string().optional(),
    output: z.object({ result: z.boolean(), cleanupFailed: z.boolean() })
  }),
  'nutstore.restore': defineRoute({ input: z.string().optional(), output: z.void() }),
  'nutstore.list_backups': defineRoute({
    input: z.void(),
    output: z.array(z.object({ fileName: z.string(), modifiedTime: z.string(), size: z.number() }))
  }),
  'nutstore.delete_backup': defineRoute({ input: z.string().min(1), output: z.void() }),
  'nutstore.create_directory': defineRoute({ input: z.string().min(1), output: z.void() }),
  'nutstore.get_directory_contents': defineRoute({
    input: z.string(),
    output: z.array(nutstoreFileStatSchema)
  })
}
