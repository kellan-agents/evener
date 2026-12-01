import { chromium as playwrightChromium } from 'playwright'
import { WebsnapError } from './errors.js'
import { createQueue } from './queue.js'
import { buildShotPlan, buildPdfPlan } from './plan.js'

let probePromise = null

// Launch-and-close probe: returns the Chromium version, or null when no
// usable browser exists on this host. Cached module-level so repeated
// browser-gated checks do not relaunch.
export function probeChromium() {
  if (probePromise === null) {
    probePromise = (async () => {
      try {
        const browser = await playwrightChromium.launch({ chromiumSandbox: true })
        const version = browser.version()
        await browser.close()
        return version
      } catch {
        return null
      }
    })()
  }
  return probePromise
}

// policy (wired in main.js): { assertUrl(url), assertIp(ip) }, both async,
// both throwing WebsnapError on refusal. Enforcement is request-level:
// every request any page in the context issues — navigations, redirects,
// popups, form posts, subresources — is resolved and checked in a
// context.route handler BEFORE it is sent; blocked requests are aborted, so
// the internal target never sees them.
export function createCore({ chromium, policy } = {}) {
  const engine = chromium ?? playwrightChromium
  const queue = createQueue({ capacity: 8 })
  let browser = null
  let stopped = false

  // A browser that crashed or was killed must not take the service down
  // with it: the handle is dropped on disconnect and the next job relaunches
  // (the queue serializes jobs, so there is no concurrent relaunch).
  async function ensureBrowser() {
    if (stopped) throw new WebsnapError('not_started', 500, null)
    if (browser !== null && browser.isConnected()) return
    const b = await engine.launch({ chromiumSandbox: true })
    b.on('disconnected', () => {
      if (browser === b) browser = null
    })
    browser = b
  }

  return {
    async start() {
      stopped = false
      await ensureBrowser()
    },

    async stop() {
      stopped = true
      if (browser !== null) {
        const b = browser
        browser = null
        await b.close()
      }
    },

    health() {
      const connected = browser !== null && browser.isConnected()
      return { ok: connected, chromium: connected ? browser.version() : null }
    },

    screenshot(req, opts) {
      return queue.run(() => screenshotJob(req, opts?.signal))
    },

    pdf(req, opts) {
      return queue.run(() => pdfJob(req, opts?.signal))
    },
  }

  async function newPage(contextOptions, guards) {
    await ensureBrowser()
    if (browser === null) {
      throw new WebsnapError('not_started', 500, null)
    }
    const context = await browser.newContext(contextOptions)
    if (policy !== undefined) {
      // In-process egress proxy. Chromium follows server-side redirects
      // BELOW the interception layer (verified against Playwright 1.65 /
      // headless-shell: no hop after a continued or fulfilled request ever
      // re-enters the route), so the handler fetches every request itself:
      // the target URL is policy-checked before the first fetch, each
      // redirect hop's Location is policy-checked BEFORE that hop is
      // fetched, and only the final response is fulfilled to the browser.
      // The browser makes no network connections of its own, which also
      // closes the DNS-rebinding window for everything it loads.
      await context.route('**', async (route) => {
        const request = route.request()
        const target = request.url()
        try {
          await policy.assertUrl(target)
        } catch {
          // Recorded so a goto that failed because of this abort reports
          // blocked_address — the same answer whether the blocked port is
          // open or closed, so it cannot be used as a probe oracle.
          guards.blocked.push(target)
          await route.abort()
          return
        }
        let url = target
        let method = request.method()
        let postData = request.postDataBuffer() ?? undefined
        try {
          let response = await route.fetch({ url, method, postData, maxRedirects: 0 })
          for (let hop = 0; ; hop++) {
            const status = response.status()
            const location = status >= 300 && status <= 399 ? response.headers()['location'] : undefined
            if (location == null) {
              await route.fulfill({ response })
              return
            }
            if (hop >= 10) {
              // A chain longer than we will follow: refuse rather than let
              // Chromium follow the rest below interception.
              await route.abort()
              return
            }
            const next = new URL(location, url).toString()
            try {
              await policy.assertUrl(next)
            } catch {
              guards.blocked.push(next)
              await route.abort()
              return
            }
            url = next
            // RFC 7231: 303 is always GET; 301/302 are de-facto GET.
            // 307/308 keep method and body, which fetch re-sends.
            if (status === 303 || ((status === 301 || status === 302) && method !== 'HEAD')) {
              method = 'GET'
              postData = undefined
            }
            response = await route.fetch({ url, method, postData, maxRedirects: 0 })
          }
        } catch {
          // A fetch failure on an allowed URL (unreachable, TLS): abort so
          // the page sees a failed request; goto maps it to 502.
          await route.abort()
        }
      })
    }
    const page = await context.newPage()
    // Popups make requests too (their context route covers them); closing
    // them immediately also keeps no orphan pages holding resources.
    page.on('popup', (p) => {
      p.close().catch(() => {})
    })
    return { context, page }
  }

  // The URL the main frame landed on is judged twice — after goto (catches
  // redirect/rebind at the URL level) and after capture (catches anything
  // that navigated the page during the shot, before bytes are returned).
  function assertLandingUrl(page) {
    if (policy === undefined) return
    return policy.assertUrl(page.url())
  }

  async function gotoOr502(page, req, gotoOptions, guards) {
    try {
      return await page.goto(req.url, gotoOptions)
    } catch {
      if (guards.blocked.length > 0) {
        // A policy abort stopped the navigation before it was sent.
        throw new WebsnapError('blocked_address', 400, { url: req.url })
      }
      // Any navigation failure — DNS, timeout, TLS — is a bad gateway from
      // this service's point of view.
      throw new WebsnapError('navigation_failed', 502, { url: req.url })
    }
  }

  // One job-wide deadline: timeout_ms bounds the entire job — navigation,
  // selector wait, and capture — plus a fixed 1s grace so a phase that is
  // about to report its own specific error (404 selector_not_found, 502
  // navigation_failed) wins the race. A client abort (its signal) cancels
  // the same way. Either way the context close in the caller's finally stops
  // in-flight page work.
  async function runBounded(req, signal, work) {
    let timer = null
    let onAbort = null
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new WebsnapError('timeout', 504, { timeout_ms: req.timeout_ms }))
      }, req.timeout_ms + 1000)
    })
    const aborts = new Promise((_, reject) => {
      if (signal?.aborted) {
        reject(new WebsnapError('cancelled', 499, null))
        return
      }
      if (signal) {
        onAbort = () => reject(new WebsnapError('cancelled', 499, null))
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    const running = work()
    // If the race is settled by the deadline or an abort, the abandoned
    // work promise still rejects later (context close) — keep it handled.
    running.catch(() => {})
    try {
      return await Promise.race([running, deadline, aborts])
    } finally {
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async function screenshotJob(req, signal) {
    const plan = buildShotPlan(req)
    const startedAt = Date.now()
    const guards = { blocked: [] }
    const { context, page } = await newPage(plan.contextOptions, guards)
    try {
      return await runBounded(req, signal, async () => {
      let logs = null
      let pageErrors = null
      if (plan.captureConsole) {
        logs = []
        pageErrors = []
        page.on('console', (m) => logs.push({ type: m.type(), text: m.text() }))
        page.on('pageerror', (e) => pageErrors.push(String(e)))
      }
      const response = await gotoOr502(page, req, plan.gotoOptions, guards)
      await assertLandingUrl(page)

      let image
      if (plan.selector !== null) {
        try {
          const options = { timeout: req.timeout_ms, type: plan.screenshotOptions.type }
          if (plan.screenshotOptions.quality !== undefined) {
            options.quality = plan.screenshotOptions.quality
          }
          image = await page.locator(plan.selector).screenshot(options)
        } catch (err) {
          // Phase-scoped: only selector-phase timeouts are 404; everything
          // else about the selector (syntax, not attached) is a 400.
          if (err.name === 'TimeoutError') {
            throw new WebsnapError('selector_not_found', 404, { selector: plan.selector })
          }
          throw new WebsnapError('invalid_selector', 400, { selector: plan.selector })
        }
      } else {
        try {
          image = await page.screenshot(plan.screenshotOptions)
        } catch (err) {
          // A raw capture failure — often a self-navigation the policy
          // aborted mid-shot, or a page that tore itself down. No bytes were
          // produced; shape it as 502, not an unstructured 500.
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
      }

      await assertLandingUrl(page)

      if (!plan.captureConsole) {
        return image
      }
      return {
        image: image.toString('base64'),
        console: logs,
        page_errors: pageErrors,
        final_url: page.url(),
        elapsed_ms: Date.now() - startedAt,
      }
      })
    } finally {
      await context.close()
    }
  }

  async function pdfJob(req, signal) {
    const plan = buildPdfPlan(req)
    const guards = { blocked: [] }
    const { context, page } = await newPage(plan.contextOptions, guards)
    try {
      return await runBounded(req, signal, async () => {
        const response = await gotoOr502(page, req, plan.gotoOptions, guards)
        await assertLandingUrl(page)
        let doc
        try {
          doc = await page.pdf(plan.pdfOptions)
        } catch (err) {
          if (err instanceof WebsnapError) throw err
          throw new WebsnapError('capture_failed', 502, null)
        }
        await assertLandingUrl(page)
        return doc
      })
    } finally {
      await context.close()
    }
  }
}
