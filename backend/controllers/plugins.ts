import fastifyStatic from '@fastify/static'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'

/**
 * The interface half of plugins: `/_plugins/<key>/<file>`, from the `client/` folder of a loaded
 * plugin and nothing else -- the modules defining its custom elements, and whatever they import.
 *
 * Sessionless and public, as `/_blocks` is: the same bytes for everyone, and nothing in them that a
 * site's settings decide. Which plugins a SITE runs is what the bootstrap tells the interface; a file
 * of a plugin the site has not enabled is still served, and still does nothing until a site mounts it.
 * Revalidated rather than cached for long, since the file names stay the same when a plugin is updated.
 */
async function routes(app: FastifyInstance) {
  app.register(fastifyStatic, {
    root: WIKI.ROOTPATH,
    serve: false
  })

  app.get<{ Params: { key: string; '*': string } }>('/:key/*', async (req, reply) => {
    const plugin = WIKI.models.plugins.get(req.params.key)
    const file = req.params['*'] ?? ''
    if (!plugin || plugin.status !== 'loaded' || !file || file.includes('..')) {
      return reply.notFound()
    }
    reply.header('Cache-Control', 'public, no-cache')
    return reply.sendFile(file, path.join(plugin.path, 'client'), { cacheControl: false })
  })
}

export default routes
