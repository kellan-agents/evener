import http from 'node:http'
import { loadConfig } from './config.js'
import { createCore } from './core.js'
import { createApp } from './server.js'
import { assertAllowedHost } from './addresses.js'

// Backstop: a render gone wrong must degrade the request, not the service
// (R2-1). The route handler guards its own calls; this catches anything else.
process.on('unhandledRejection', (reason) => {
  console.error(`unhandled rejection: ${String(reason?.stack ?? reason)}`)
})

try {
  const config = loadConfig(process.env)
  // Request-level policy: every URL any page issues — navigations, redirect
  // hops, popups, form posts, subresources — is resolved and checked in the
  // core's route handler BEFORE it is fetched. This is the enforcement
  // boundary; the residual DNS-rebinding window between the check and the
  // fetch is in-process and small, and is documented in the README rather
  // than claimed closed.
  const policy = {
    assertUrl: (url) => assertAllowedHost(url, { allowPrivate: config.allowPrivateAddresses }),
  }
  const core = createCore({ policy })
  await core.start()
  const server = http.createServer(createApp({ config, core }))
  server.listen(config.port)
  console.log(`websnap listening on port ${config.port}`)

  let shuttingDown = false
  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    server.closeAllConnections()
    server.close(() => {
      core.stop().finally(() => process.exit(0))
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} catch (err) {
  console.error(String(err?.message ?? err))
  process.exit(1)
}
