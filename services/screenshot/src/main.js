import http from 'node:http'
import { loadConfig } from './config.js'
import { createCore } from './core.js'
import { createApp } from './server.js'
import { assertAllowedHost, assertAllowedIp } from './addresses.js'

try {
  const config = loadConfig(process.env)
  // Request-level policy: every URL any page issues is checked before it is
  // sent (context.route in core), and the IP Chromium actually connected to
  // for the main frame is validated after goto — the two checks together
  // stop redirects, rebinding, popups, form posts, and timed navigations
  // from reaching private addresses.
  const policy = {
    assertUrl: (url) => assertAllowedHost(url, { allowPrivate: config.allowPrivateAddresses }),
    assertIp: (ip) => assertAllowedIp(ip, { allowPrivate: config.allowPrivateAddresses }),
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
