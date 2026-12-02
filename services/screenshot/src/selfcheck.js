import fs from 'node:fs'

// Publish bar §1: placement is verified, not assumed. The safety argument for
// websnap-on-a-sprite is that a rendered page has nothing private to reach;
// a colocated loopback listener would break that assumption, so startup
// refuses to run beside one unless the operator explicitly accepts the risk.

// /proc/net/tcp rows print addresses as little-endian hex per 32-bit word:
// 127.0.0.1 = 0100007F, 0.0.0.0 = 00000000; tcp6 uses four such words.
// State 0A is LISTEN.

function hexToV4(hex) {
  const word = Number.parseInt(hex, 16)
  return [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff]
}

function hexToV6(hex) {
  const bytes = []
  for (let w = 0; w < 4; w++) {
    const word = Number.parseInt(hex.slice(w * 8, w * 8 + 8), 16)
    bytes.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff)
  }
  return bytes
}

const joinV4 = (bytes) => bytes.join('.')
function joinV6(bytes) {
  const groups = []
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1])
  // RFC 5952 compression: replace the longest run of two or more zero
  // groups with :: (leftmost on ties).
  let bestStart = -1
  let bestLen = 0
  let runStart = -1
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === 0) {
      if (runStart < 0) runStart = i
    } else if (runStart >= 0) {
      const len = i - runStart
      if (len >= 2 && len > bestLen) { bestStart = runStart, bestLen = len }
      runStart = -1
    }
  }
  if (bestStart < 0) return `[${groups.map((g) => g.toString(16)).join(':')}]`
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':')
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':')
  return `[${head}::${tail}]`
}

function classify(bytes, family) {
  if (family === 4) {
    return { isLoopback: bytes[0] === 127, isWildcard: bytes.every((b) => b === 0) }
  }
  const allZero = bytes.every((b) => b === 0)
  return {
    isLoopback: bytes[15] === 1 && bytes.slice(0, 15).every((b) => b === 0),
    isWildcard: allZero,
  }
}

function parseTable(text, family) {
  const listeners = []
  const lines = text.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/)
    if (parts.length < 4) continue
    // parts: sl, local_address, rem_address, st, ...
    const localHex = parts[1]
    const state = parts[3]
    if (state !== '0A') continue
    const colon = localHex.indexOf(':')
    const ipHex = localHex.slice(0, colon)
    const port = Number.parseInt(localHex.slice(colon + 1), 16)
    const bytes = family === 4 ? hexToV4(ipHex) : hexToV6(ipHex)
    const { isLoopback, isWildcard } = classify(bytes, family)
    listeners.push({
      address: family === 4 ? joinV4(bytes) : joinV6(bytes),
      port,
      isLoopback,
      isWildcard,
    })
  }
  return listeners
}

export function listListeners({ tcp, tcp6 }) {
  return [...parseTable(tcp, 4), ...parseTable(tcp6, 6)]
}

export function assertPlacement({ port, override = false, listListeners: read = null, warn = console.warn }) {
  let sockets
  try {
    sockets = (read ?? defaultListListeners)()
  } catch (err) {
    if (err?.code === 'ENOENT') {
      warn('websnap: startup placement check unavailable (/proc/net/tcp not found — non-Linux?); continuing without it')
      return
    }
    throw err
  }
  const foreign = sockets.filter((s) => s.port !== port && (s.isLoopback || s.isWildcard))
  if (foreign.length === 0) return
  const described = foreign.map((s) => `${s.address}:${s.port}`).join(', ')
  if (override) {
    warn(`websnap: colocated listeners ${described} — a rendered page could reach them. Continuing because WEBSNAP_ALLOW_LOCAL_LISTENERS is set.`)
    return
  }
  throw new Error(
    `websnap: refusing to start — other services are listening on loopback or wildcard addresses (${described}). ` +
      'A rendered page could reach those services, which is exactly the placement this tool assumes away. ' +
      'If this host is deliberately colocated, set WEBSNAP_ALLOW_LOCAL_LISTENERS=1 to accept the risk.'
  )
}

function defaultListListeners() {
  return listListeners({
    tcp: fs.readFileSync('/proc/net/tcp', 'utf8'),
    tcp6: fs.readFileSync('/proc/net/tcp6', 'utf8'),
  })
}
