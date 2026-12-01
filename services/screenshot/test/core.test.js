import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebsnapError } from '../src/errors.js'
import { createCore } from '../src/core.js'
import { parseScreenshotBody, parsePdfBody } from '../src/validate.js'

const url = 'https://example.com/'

// A fake Playwright chromium stack: launch -> browser -> newContext -> page.
// Failure injection is configured per test through the overrides.
function fakeChromium(overrides = {}) {
  const listeners = {}
  const calls = { launch: [], newContext: [], goto: [], screenshot: [], pdf: [], route: [] }
  let routeHandler = null
  // Each launch makes a fresh browser handle; a relaunch is observable via
  // calls.launch.length, and "disconnecting" flips the connected flag.
  let connected = true
  let latestBrowser = null
  const makeBrowser = () => ({
    version: () => '117.0.fake',
    isConnected: () => connected,
    on: (evt, fn) => {
      listeners['browser:' + evt] = fn
    },
    newContext: async (opts) => {
      calls.newContext.push(opts)
      return {
        newPage: async () => page,
        close: async () => {},
        route: async (pattern, handler) => {
          calls.route.push(pattern)
          routeHandler = handler
        },
      }
    },
    close: async () => {},
  })
  latestBrowser = makeBrowser()
  const page = {
    on: (evt, fn) => {
      listeners[evt] = fn
    },
    goto: async (gotoUrl, opts) => {
      calls.goto.push({ url: gotoUrl, opts })
      // The fake honors a registered context route the way Chromium does:
      // the request is checked before it is "sent", and an abort fails goto.
      if (routeHandler) {
        let aborted = false
        await routeHandler({
          request: () => ({ url: () => gotoUrl, method: () => 'GET', postDataBuffer: () => null }),
          fetch: async () => ({ status: () => 200, headers: () => ({}) }),
          fulfill: async () => {},
          abort: async () => {
            aborted = true
          },
        })
        if (aborted) throw new Error('net::ERR_FAILED')
      }
      if (overrides.goto) return overrides.goto(gotoUrl, opts)
      // A loaded page emits console output and sometimes page errors.
      listeners.console?.({ type: () => 'log', text: () => 'from fixture' })
      listeners.pageerror?.(new Error('fixture page error'))
      return {}
    },
    screenshot: async (opts) => {
      calls.screenshot.push(opts)
      if (overrides.screenshot) return overrides.screenshot(opts)
      return Buffer.from('fakepng')
    },
    pdf: async (opts) => {
      calls.pdf.push(opts)
      if (overrides.pdf) return overrides.pdf(opts)
      return Buffer.from('%PDF-fake')
    },
    locator: (sel) => ({
      screenshot: async (opts) => {
        if (overrides.locatorScreenshot) return overrides.locatorScreenshot(sel, opts)
        return Buffer.from('fakepng-element')
      },
    }),
    url: () => (typeof overrides.finalUrl === 'function' ? overrides.finalUrl() : (overrides.finalUrl ?? 'https://example.com/final')),
  }
  return {
    chromium: { launch: async (launchOpts) => { calls.launch.push(launchOpts ?? {}); latestBrowser = makeBrowser(); return latestBrowser } },
    get browser() { return latestBrowser },
    page,
    calls,
    listeners,
    getRouteHandler: () => routeHandler,
    disconnect: () => {
      connected = false
      listeners['browser:disconnected']?.()
      connected = true
    },
  }
}

const shot = (body) => parseScreenshotBody(body).req

const allowAllPolicy = { assertUrl: async () => {}, assertIp: async () => {} }
const blockPrivatePolicy = {
  assertUrl: async (u) => {
    if (u.includes('192.168.1.1')) throw new WebsnapError('blocked_address', 400, { url: u })
  },
  assertIp: async (ip) => {
    if (ip === '10.0.0.5') throw new WebsnapError('blocked_address', 400, { ip })
  },
}
// A successful goto needs a response with a public connected address, or the
// fail-closed serverAddr rule would refuse it.
const gotoPublicIp = { goto: async () => ({ serverAddr: () => ({ ipAddress: '93.184.216.34', port: 443 }) }) }

async function makeCore(overrides, policy) {
  const fake = fakeChromium(overrides)
  const core = createCore({ chromium: fake.chromium, policy })
  await core.start()
  return { core, fake }
}

async function assertRejectsWith(promise, { code, status }) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof WebsnapError)
    assert.equal(err.code, code)
    assert.equal(err.status, status)
    return true
  })
}

test('screenshot returns the page image and drives goto with the plan', async () => {
  const { core, fake } = await makeCore()
  const result = await core.screenshot(shot({ url }))
  assert.ok(Buffer.isBuffer(result))
  assert.equal(result.toString(), 'fakepng')
  assert.deepEqual(fake.calls.goto, [{ url, opts: { waitUntil: 'load', timeout: 30000 } }])
  assert.equal(fake.calls.newContext.length, 1)
  assert.deepEqual(fake.calls.newContext[0].viewport, { width: 1280, height: 720 })
})

test('each screenshot gets a fresh context', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url }))
  await core.screenshot(shot({ url }))
  assert.equal(fake.calls.newContext.length, 2)
})

test('goto failure surfaces as 502 navigation_failed', async () => {
  const { core } = await makeCore({ goto: () => Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED')) })
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'navigation_failed', status: 502 })
})

test('a timeout on the selector screenshot is 404 selector_not_found', async () => {
  const { core } = await makeCore({
    locatorScreenshot: () => {
      const err = new Error('locator timeout')
      err.name = 'TimeoutError'
      return Promise.reject(err)
    },
  })
  await assertRejectsWith(core.screenshot(shot({ url, selector: '#missing' })), { code: 'selector_not_found', status: 404 })
})

test('a non-timeout selector error is 400 invalid_selector', async () => {
  const { core } = await makeCore({
    locatorScreenshot: () => Promise.reject(new Error('unexpected token')),
  })
  await assertRejectsWith(core.screenshot(shot({ url, selector: '<<' })), { code: 'invalid_selector', status: 400 })
})

test('console capture returns base64 image, logs, errors, final url, elapsed', async () => {
  const { core } = await makeCore()
  const result = await core.screenshot(shot({ url, console: true }))
  assert.equal(Buffer.isBuffer(result), false)
  assert.equal(Buffer.from(result.image, 'base64').toString(), 'fakepng')
  assert.deepEqual(result.console, [{ type: 'log', text: 'from fixture' }])
  assert.deepEqual(result.page_errors, ['Error: fixture page error'])
  assert.equal(result.final_url, 'https://example.com/final')
  assert.equal(typeof result.elapsed_ms, 'number')
  assert.ok(result.elapsed_ms >= 0)
})

test('a selector shot requests the element screenshot', async () => {
  const { core, fake } = await makeCore()
  const result = await core.screenshot(shot({ url, selector: '#hero' }))
  assert.equal(result.toString(), 'fakepng-element')
  assert.equal(fake.calls.screenshot.length, 0, 'page.screenshot must not run for selector shots')
})

test('pdf returns the page pdf and passes plan options', async () => {
  const { core, fake } = await makeCore()
  const req = parsePdfBody({ url }).req
  const result = await core.pdf(req)
  assert.equal(result.toString(), '%PDF-fake')
  assert.deepEqual(fake.calls.pdf, [{ format: 'A4', printBackground: true }])
})

test('pdf navigation failure surfaces as 502 navigation_failed', async () => {
  const { core } = await makeCore({ goto: () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')) })
  const req = parsePdfBody({ url }).req
  await assertRejectsWith(core.pdf(req), { code: 'navigation_failed', status: 502 })
})

test('health reports the browser version', async () => {
  const { core } = await makeCore()
  assert.deepEqual(core.health(), { ok: true, chromium: '117.0.fake' })
})

test('health reports ok:false and no version once the browser dies', async () => {
  const { core, fake } = await makeCore()
  fake.disconnect()
  assert.deepEqual(core.health(), { ok: false, chromium: null })
  await core.stop()
})

test('a dead browser is relaunched for the next job', async () => {
  const { core, fake } = await makeCore()
  const launchesBefore = fake.calls.launch.length
  fake.disconnect()
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng')
  assert.equal(fake.calls.launch.length, launchesBefore + 1, 'exactly one relaunch')
  await core.stop()
})

test('Chromium launches with the sandbox on', async () => {
  const { core, fake } = await makeCore()
  await core.stop()
  assert.deepEqual(fake.calls.launch, [{ chromiumSandbox: true }])
})

test('every context registers a request-level policy route', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, allowAllPolicy)
  await core.screenshot(shot({ url }))
  assert.deepEqual(fake.calls.route, ['**'], 'one catch-all route per context')
  assert.equal(fake.calls.newContext.length, 1)
  await core.stop()
})

test('a request the policy refuses is aborted, never continued', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  assert.ok(handler, 'a route handler must be registered')
  const stub = (u) => {
    const s = {
      request: () => ({ url: () => u, method: () => 'GET', postDataBuffer: () => null }),
      fetched: [],
      fulfilled: null,
      aborted: false,
      fetch: async (opts) => {
        s.fetched.push(opts.url)
        return { status: () => 200, headers: () => ({}) }
      },
      fulfill: async (response) => {
        s.fulfilled = response
      },
      abort: async () => {
        s.aborted = true
      },
    }
    return s
  }
  const blocked = stub('http://192.168.1.1/secret')
  await handler(blocked)
  assert.equal(blocked.aborted, true, 'blocked request aborted')
  assert.equal(blocked.fetched.length, 0, 'blocked request never fetched')
  assert.equal(blocked.fulfilled, null)
  const allowed = stub('https://example.com/')
  await handler(allowed)
  assert.equal(allowed.fetched.length, 1, 'allowed request fetched once')
  assert.ok(allowed.fulfilled, 'allowed request fulfilled')
  assert.equal(allowed.aborted, false)
  await core.stop()
})

test('a redirect Location the policy refuses is aborted before the hop is fetched', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = {
    request: () => ({ url: () => 'https://example.com/redirect', method: () => 'GET', postDataBuffer: () => null }),
    fetched: [],
    fulfilled: null,
    aborted: false,
    fetch: async (opts) => {
      s.fetched.push(opts.url)
      if (opts.url === 'https://example.com/redirect') {
        return { status: () => 302, headers: () => ({ location: 'http://192.168.1.1/inner' }) }
      }
      return { status: () => 200, headers: () => ({}) }
    },
    fulfill: async (opts) => {
      s.fulfilled = opts.response
    },
    abort: async () => {
      s.aborted = true
    },
  }
  await handler(s)
  assert.equal(s.aborted, true, 'the redirect is aborted at the Location check')
  assert.deepEqual(s.fetched, ['https://example.com/redirect'], 'the blocked hop must never be fetched')
  assert.equal(s.fulfilled, null, 'nothing is fulfilled to the browser')
  await core.stop()
})

test('a redirect to an allowed target is followed inside the proxy and only the final response is fulfilled', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = {
    request: () => ({ url: () => 'https://example.com/redirect', method: () => 'GET', postDataBuffer: () => null }),
    fetched: [],
    fulfilled: null,
    aborted: false,
    fetch: async (opts) => {
      s.fetched.push(opts.method + ' ' + opts.url)
      if (opts.url === 'https://example.com/redirect') {
        return { status: () => 302, headers: () => ({ location: 'https://example.com/landing' }) }
      }
      return { status: () => 200, headers: () => ({}) }
    },
    fulfill: async (opts) => {
      s.fulfilled = opts.response
    },
    abort: async () => {
      s.aborted = true
    },
  }
  await handler(s)
  assert.deepEqual(s.fetched, ['GET https://example.com/redirect', 'GET https://example.com/landing'])
  assert.equal(s.fulfilled.status(), 200, 'only the final response reaches the browser')
  assert.equal(s.aborted, false)
  await core.stop()
})

test('a 303 redirect on a POST becomes GET for the hop (no double-POST)', async () => {
  const { core, fake } = await makeCore(gotoPublicIp, blockPrivatePolicy)
  await core.screenshot(shot({ url }))
  const handler = fake.getRouteHandler()
  const s = {
    request: () => ({ url: () => 'https://example.com/redirect', method: () => 'POST', postDataBuffer: () => Buffer.from('x') }),
    fetched: [],
    fulfilled: null,
    aborted: false,
    fetch: async (opts) => {
      s.fetched.push(opts.method + ' ' + opts.url)
      if (opts.url === 'https://example.com/redirect') {
        return { status: () => 303, headers: () => ({ location: 'https://example.com/landing' }) }
      }
      return { status: () => 200, headers: () => ({}) }
    },
    fulfill: async (opts) => {
      s.fulfilled = opts.response
    },
    abort: async () => {
      s.aborted = true
    },
  }
  await handler(s)
  assert.deepEqual(s.fetched, ['POST https://example.com/redirect', 'GET https://example.com/landing'])
  await core.stop()
})

test('a navigation the policy aborts is blocked_address, not navigation_failed', async () => {
  // Same error whether the blocked port is open or closed: the request is
  // never sent, so there is nothing to distinguish (no port-scan oracle).
  const { core } = await makeCore({}, blockPrivatePolicy)
  await assertRejectsWith(core.screenshot(shot({ url: 'http://192.168.1.1/x' })), { code: 'blocked_address', status: 400 })
})

test('the policy guards pdf jobs the same way', async () => {
  const { core } = await makeCore({}, blockPrivatePolicy)
  const req = parsePdfBody({ url: 'http://192.168.1.1/x' }).req
  await assertRejectsWith(core.pdf(req), { code: 'blocked_address', status: 400 })
})

test('popups are closed', async () => {
  const { core, fake } = await makeCore()
  await core.screenshot(shot({ url }))
  let popupClosed = false
  fake.listeners.popup?.({ close: async () => { popupClosed = true } })
  assert.equal(popupClosed, true, 'a popup must be closed as soon as it opens')
  await core.stop()
})

// The connected-address check is gone by design: with the in-process egress
// proxy the browser never makes its own connections (and Chromium's
// response.serverAddr() is empty on this stack anyway), so the per-request
// and per-hop policy checks in the route handler are the connected-address
// enforcement.

test('the landing URL is re-checked after goto', async () => {
  const seen = []
  const policy = {
    assertUrl: async (u) => {
      seen.push(u)
      if (u.includes('192.168.1.1')) throw new WebsnapError('blocked_address', 400, { url: u })
    },
    assertIp: async () => {},
  }
  const { core } = await makeCore(
    { ...gotoPublicIp, finalUrl: 'http://192.168.1.1/redirected' },
    policy
  )
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'blocked_address', status: 400 })
  assert.deepEqual(seen, [url, 'http://192.168.1.1/redirected'], 'the goto URL then the landing URL are both judged')
})

test('the rendered URL is re-checked after capture, before bytes are returned', async () => {
  let current = 'https://example.com/final'
  const { core } = await makeCore(
    {
      ...gotoPublicIp,
      finalUrl: () => current,
      screenshot: async () => {
        // The page navigates during capture.
        current = 'http://192.168.1.1/after'
        return Buffer.from('fakepng')
      },
    },
    blockPrivatePolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'blocked_address', status: 400 })
})

test('the post-capture re-check also guards pdf jobs', async () => {
  let current = 'https://example.com/final'
  const { core } = await makeCore(
    {
      ...gotoPublicIp,
      finalUrl: () => current,
      pdf: async () => {
        current = 'http://192.168.1.1/after'
        return Buffer.from('%PDF-fake')
      },
    },
    blockPrivatePolicy
  )
  const req = parsePdfBody({ url }).req
  await assertRejectsWith(core.pdf(req), { code: 'blocked_address', status: 400 })
})

test('without a policy, no request-level checks run (main.js always wires one)', async () => {
  const { core } = await makeCore({ finalUrl: 'http://192.168.1.1/redirected' })
  const result = await core.screenshot(shot({ url }))
  assert.equal(result.toString(), 'fakepng')
  await core.stop()
})

test('a raw capture failure is 502 capture_failed, not an unshaped 500', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => { throw new Error('Target closed') } },
    allowAllPolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url })), { code: 'capture_failed', status: 502 })
})

test('a job cannot outlive timeout_ms — a hung capture is cut off with 504 timeout', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => new Promise(() => {}) },
    allowAllPolicy
  )
  await assertRejectsWith(core.screenshot(shot({ url, timeout_ms: 100 })), { code: 'timeout', status: 504 })
})

test('aborting the client signal cancels the job with 499 cancelled', async () => {
  const { core } = await makeCore(
    { ...gotoPublicIp, screenshot: () => new Promise(() => {}) },
    allowAllPolicy
  )
  const controller = new AbortController()
  const pending = core.screenshot(shot({ url, timeout_ms: 5000 }), { signal: controller.signal })
  controller.abort()
  await assertRejectsWith(pending, { code: 'cancelled', status: 499 })
})

test('stop closes the browser', async () => {
  let closed = false
  const fake = fakeChromium()
  const core = createCore({ chromium: fake.chromium })
  await core.start()
  fake.browser.close = async () => {
    closed = true
  }
  await core.stop()
  assert.equal(closed, true)
})
