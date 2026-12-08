package hub

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"

	"primeradiant.com/evener/cmd/evener-hub/internal/hubcore"
)

// The [quay] companion-service routes (hubcore.QuayConfig): a small
// config-driven prefix table that reverse-proxies a few path prefixes to a
// companion service the operator runs beside the hub, mounted OUTSIDE the
// hub's own auth guard (the companion authenticates its own requests). An
// absent or disabled table builds no route, and the hub's routing is exactly
// what it was without it.

// quayConfig is hub.toml's [quay] table, aliased here where its routes live.
type quayConfig = hubcore.QuayConfig

// defaultQuayPrefixes are the prefixes routed to the companion service when
// [quay] is enabled but prefixes is not set.
var defaultQuayPrefixes = []string{"/quay/", "/agentsview/"}

// effectiveQuayPrefixes resolves the configured prefixes, taking the
// documented default when none are set.
func effectiveQuayPrefixes(cfg quayConfig) []string {
	if len(cfg.Prefixes) == 0 {
		return defaultQuayPrefixes
	}
	return cfg.Prefixes
}

// validateQuayConfig refuses an enabled [quay] table that cannot serve. A
// prefix must be a path subtree ("/.../"): a missing trailing slash would
// route every sibling sharing its stem ("/quay" also matches "/quayx"), and a
// missing leading one is not a path at all — both are operator mistakes the
// loader should name at boot, not silently surprising routes. A disabled
// table is always valid: it builds no route, whatever it says.
func validateQuayConfig(cfg quayConfig) error {
	if !cfg.Enable {
		return nil
	}
	if strings.TrimSpace(cfg.Addr) == "" {
		return errors.New("quay: enable = true requires addr (the companion service's host:port, e.g. 127.0.0.1:9183)")
	}
	for _, prefix := range effectiveQuayPrefixes(cfg) {
		if !strings.HasPrefix(prefix, "/") || !strings.HasSuffix(prefix, "/") {
			return fmt.Errorf("quay: prefix %q must begin and end with \"/\" (a path subtree, e.g. \"/quay/\")", prefix)
		}
	}
	return nil
}

// quayRoutes builds the companion-service reverse proxy for the [quay]
// table's prefixes, or (nil, nil) when the table is absent or disabled — the
// hub's routing is then exactly what it was without the table. The returned
// handler proxies only requests whose path matches a configured prefix;
// Handler() mounts it in front of the auth-guarded stack, so the companion
// service's own authentication is the only gate those prefixes pass, and no
// other path reaches it.
func quayRoutes(cfg quayConfig) (http.Handler, error) {
	if !cfg.Enable {
		return nil, nil
	}
	if err := validateQuayConfig(cfg); err != nil {
		return nil, err
	}
	target := &url.URL{Scheme: "http", Host: cfg.Addr}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			// SetURL joins the outbound path onto target's (empty) base path,
			// so the full request path is preserved: the companion service
			// serves the prefixed paths itself.
			pr.SetURL(target)
			pr.Out.Host = pr.In.Host
			// The hub is the only proxy a request to the companion service
			// has passed through, so the forwarding context is the hub's to
			// state, not the client's: drop any client-supplied X-Forwarded-*
			// (a browser or script must not spoof hop metadata into the
			// companion's view) and stamp the one value the companion trusts —
			// the public scheme in front of the hub is https.
			pr.Out.Header.Del("X-Forwarded-For")
			pr.Out.Header.Del("X-Forwarded-Host")
			pr.Out.Header.Del("X-Forwarded-Proto")
			pr.Out.Header.Set("X-Forwarded-Proto", "https")
		},
		// A companion service that is down is a gateway failure of the hub's
		// routing, not something the hub can answer for it. The error body
		// stays generic so the operator's loopback address never lands in a
		// response a client can read.
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "companion service unreachable", http.StatusBadGateway)
		},
	}
	return &quayPrefixRoutes{prefixes: effectiveQuayPrefixes(cfg), proxy: proxy}, nil
}

// quayPrefixRoutes is the mounted prefix table: a request whose path matches
// a configured prefix goes to the companion proxy, and nothing else does
// (the mount in Handler() keeps every other path on the guarded hub stack).
type quayPrefixRoutes struct {
	prefixes []string
	proxy    *httputil.ReverseProxy
}

// matches reports whether path belongs to the companion service.
func (q *quayPrefixRoutes) matches(path string) bool {
	for _, prefix := range q.prefixes {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

// quayPrefixMatch reports whether the handler quayRoutes built routes path
// to the companion service — always false for a nil (disabled-table) handler,
// so the mount point can dispatch with one call.
func quayPrefixMatch(quay http.Handler, path string) bool {
	routes, ok := quay.(*quayPrefixRoutes)
	return ok && routes.matches(path)
}

func (q *quayPrefixRoutes) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	q.proxy.ServeHTTP(w, r)
}
