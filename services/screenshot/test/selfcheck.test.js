import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertPlacement, listListeners } from '../src/selfcheck.js'

// /proc/net/tcp fixtures. Little-endian hex per 32-bit word, exactly as the
// kernel prints it: 127.0.0.1 = 0100007F, 0.0.0.0 = 00000000, st 0A = LISTEN.
const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'

function tcpRow(local, st, inode) {
  return `  ${inode}: ${local} 00000000:0000 ${st} 00000000:00000000 00000 00000000 00000     0        0 ${inode} 1\n`
}

test('listListeners parses v4 LISTEN rows and ignores other states', () => {
  const text =
    TCP_HEADER +
    tcpRow('0100007F:1F90', '0A', 1001) + // 127.0.0.1:8080 LISTEN
    tcpRow('0100007F:270F', '01', 1002) + // 127.0.0.1:9999 ESTABLISHED — ignored
    tcpRow('00000000:0050', '0A', 1003) // 0.0.0.0:80 LISTEN
  const sockets = listListeners({ tcp: text, tcp6: '' })
  assert.deepEqual(
    sockets.map((s) => `${s.address}:${s.port}`),
    ['127.0.0.1:8080', '0.0.0.0:80']
  )
})

test('listListeners parses v6 loopback and wildcard LISTEN rows', () => {
  const TCP6_HEADER = '  sl  local_address                         remote_address                        st ...\n'
  const text =
    TCP6_HEADER +
    '  10: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A ...\n' + // [::1]:8000
    '  11: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A ...\n' // [::]:8000
  const sockets = listListeners({ tcp: '', tcp6: text })
  assert.deepEqual(
    sockets.map((s) => `${s.address}:${s.port}`),
    ['[::1]:8000', '[::]:8000']
  )
})

test('a foreign loopback listener is refused, named in the message, with the risk explained', () => {
  const text = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001) // 127.0.0.1:9999
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: text, tcp6: '' }) }),
    (err) => {
      assert.match(err.message, /127\.0\.0\.1:9999/)
      assert.match(err.message, /rendered page could reach/)
      assert.match(err.message, /WEBSNAP_ALLOW_LOCAL_LISTENERS/)
      return true
    }
  )
})

test('a foreign wildcard listener is refused; our own port is exempt', () => {
  const onlyOurs = TCP_HEADER + tcpRow('00000000:1F90', '0A', 1001) // 0.0.0.0:8080 = websnap itself
  assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: onlyOurs, tcp6: '' }) })
  const withOther = TCP_HEADER + tcpRow('00000000:0050', '0A', 1002) // 0.0.0.0:80
  assert.throws(
    () => assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: withOther, tcp6: '' }) }),
    /0\.0\.0\.0:80/
  )
})

test('the override continues with a warning that names the listeners and the risk', () => {
  const text = TCP_HEADER + tcpRow('0100007F:270F', '0A', 1001)
  const warnings = []
  assertPlacement({
    port: 8080,
    override: true,
    listListeners: () => listListeners({ tcp: text, tcp6: '' }),
    warn: (msg) => warnings.push(msg),
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /127\.0\.0\.1:9999/)
  assert.match(warnings[0], /rendered page could reach/)
})

test('a listener on a specific non-loopback interface is not grounds for refusal', () => {
  // e.g. 10.0.0.1 = 0100000A in kernel hex; not loopback, not wildcard.
  const text = TCP_HEADER + tcpRow('0100000A:1F90', '0A', 1001)
  assertPlacement({ port: 8080, listListeners: () => listListeners({ tcp: text, tcp6: '' }) })
})

test('missing /proc/net/tcp (non-Linux) warns and continues', () => {
  const warnings = []
  const fail = () => {
    const e = new Error('ENOENT')
    e.code = 'ENOENT'
    throw e
  }
  assertPlacement({ port: 8080, listListeners: fail, warn: (msg) => warnings.push(msg) })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /placement check unavailable/)
})
