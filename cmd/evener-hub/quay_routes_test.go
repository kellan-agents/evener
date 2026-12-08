package hub

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"primeradiant.com/evener/cmd/evener-hub/internal/hubcore"
	"primeradiant.com/evener/cmd/evener-hub/internal/hubedge"
)

// quayForwarded is what the fake companion service actually received: the
// request path plus the X-Forwarded-* context the hub's proxy left on it.
type quayForwarded struct {
	path          string
	host          string
	proto         string
	forwardedFor  string
	forwardedHost string
	cookie        string
	authorization string
}

// fakeQuay stands in for the companion service. Every request it receives is
// recorded, and the body it answers with echoes the request path behind a
// marker no hub surface (the 401 wall, the SPA shell, a JSON API reply) could
// produce, so a test can tell a proxied response from any other the hub might
// serve.
type fakeQuay struct {
	mu       sync.Mutex
	server   *httptest.Server
	received []quayForwarded
}

func newFakeQuay(t *testing.T) *fakeQuay {
	t.Helper()
	q := &fakeQuay{}
	q.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q.mu.Lock()
		q.received = append(q.received, quayForwarded{
			path:          r.URL.Path,
			host:          r.Host,
			proto:         r.Header.Get("X-Forwarded-Proto"),
			forwardedFor:  r.Header.Get("X-Forwarded-For"),
			forwardedHost: r.Header.Get("X-Forwarded-Host"),
			cookie:        r.Header.Get("Cookie"),
			authorization: r.Header.Get("Authorization"),
		})
		q.mu.Unlock()
		_, _ = w.Write([]byte("QUAY:" + r.URL.Path))
	}))
	t.Cleanup(q.server.Close)
	return q
}

func (q *fakeQuay) addr() string { return q.server.Listener.Addr().String() }

func (q *fakeQuay) requests() []quayForwarded {
	q.mu.Lock()
	defer q.mu.Unlock()
	return append([]quayForwarded(nil), q.received...)
}

// quayWebConfig builds a WebConfig whose [quay] table points at the fake
// companion service and leaves prefixes unset, so the default prefix set is
// what the tests exercise.
func quayWebConfig(quay *fakeQuay) hubcore.WebConfig {
	return hubcore.WebConfig{
		AuthToken: "quay-secret",
		Quay:      quayConfig{Enable: true, Addr: quay.addr()},
	}
}

// An absent [quay] section, and an explicit enable = false, both build no
// route: routing is exactly what it was without the table, so /quay/ stays
// behind the hub's AuthGuard like any other path.
func TestQuayDisabledIsNoop(t *testing.T) {
	t.Parallel()
	for _, cfg := range []quayConfig{
		{},
		{Enable: false, Addr: "127.0.0.1:9183", Prefixes: []string{"/quay/"}},
	} {
		h, err := quayRoutes(cfg, "")
		if h != nil || err != nil {
			t.Fatalf("disabled [quay] built handler %v, err %v; want nil, nil", h, err)
		}
	}
	// Through the full Handler, with the table absent: /quay/ is an ordinary
	// hub path, and an unauthenticated request hits the 401 wall — the SPA
	// catch-all serves it only behind the guard, byte-identical to the
	// routing a build without the [quay] table has.
	web := NewWebServer(hubcore.WebConfig{AuthToken: "quay-secret"})
	w := httptest.NewRecorder()
	web.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/quay/", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("absent [quay]: /quay/ status = %d, want %d (guard behavior unchanged)", w.Code, http.StatusUnauthorized)
	}
}

// The [quay] table decodes with its three keys, an absent section decodes to
// the zero value, and an enabled table with no addr refuses to load: a hub
// must never boot proxying its prefixes to nowhere.
func TestQuayConfigDecodes(t *testing.T) {
	t.Parallel()
	cfg, err := decodeConfig("hub.toml", "addr = \"127.0.0.1:9180\"\n")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Quay.Enable || cfg.Quay.Addr != "" || cfg.Quay.Prefixes != nil {
		t.Fatalf("absent [quay] decoded to %+v; want the zero value", cfg.Quay)
	}
	cfg, err = decodeConfig("hub.toml", "[quay]\nenable = true\naddr = \"127.0.0.1:9183\"\nprefixes = [\"/quay/\", \"/agentsview/\"]\n")
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Quay.Enable || cfg.Quay.Addr != "127.0.0.1:9183" || len(cfg.Quay.Prefixes) != 2 || cfg.Quay.Prefixes[0] != "/quay/" || cfg.Quay.Prefixes[1] != "/agentsview/" {
		t.Fatalf("decoded [quay] = %+v; want enable=true addr=127.0.0.1:9183 prefixes=[/quay/ /agentsview/]", cfg.Quay)
	}
	if _, err := decodeConfig("hub.toml", "[quay]\nenable = true\n"); err == nil {
		t.Fatal("enabled [quay] without addr loaded; want a refusal")
	}
	if _, err := quayRoutes(quayConfig{Enable: true}, ""); err == nil {
		t.Fatal("quayRoutes accepted enable without addr; want an error")
	}
	if _, err := quayRoutes(quayConfig{Enable: true, Addr: "127.0.0.1:9183", Prefixes: []string{"quay/"}}, ""); err == nil {
		t.Fatal("quayRoutes accepted a prefix with no leading slash; want an error")
	}
	// The exact prefix "/" would route the entire hub outside the auth
	// guard: refused at boot and at route-build time alike.
	if _, err := decodeConfig("hub.toml", "[quay]\nenable = true\naddr = \"127.0.0.1:9183\"\nprefixes = [\"/\"]\n"); err == nil {
		t.Fatal("decodeConfig accepted the root prefix \"/\"; want a refusal")
	}
	if _, err := quayRoutes(quayConfig{Enable: true, Addr: "127.0.0.1:9183", Prefixes: []string{"/"}}, ""); err == nil {
		t.Fatal("quayRoutes accepted the root prefix \"/\"; want an error")
	}
}

// A WebConfig whose [quay] table cannot serve must fail loudly — but with a
// fixed body: the invalid table is operator input, and no config-derived
// string may reach a pre-auth client.
func TestQuayInvalidConfigFixed503Body(t *testing.T) {
	t.Parallel()
	web := NewWebServer(hubcore.WebConfig{AuthToken: "quay-secret", Quay: quayConfig{Enable: true}})
	w := httptest.NewRecorder()
	web.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d", w.Code, http.StatusServiceUnavailable)
	}
	if got, want := w.Body.String(), "quay configuration invalid\n"; got != want {
		t.Fatalf("503 body = %q, want the fixed %q", got, want)
	}
}

// Enabled prefixes proxy to the companion service without any hub credential
// (the companion authenticates its own requests), with the full request path
// preserved, the hub-stamped forwarding context, and none of the client's.
func TestQuayEnabledPrefixesProxy(t *testing.T) {
	t.Parallel()
	quay := newFakeQuay(t)
	handler := NewWebServer(quayWebConfig(quay)).Handler()
	for _, path := range []string{"/quay/", "/agentsview/some/page"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		// Client-supplied forwarding headers must not survive the hub.
		req.Header.Set("X-Forwarded-For", "198.51.100.7")
		req.Header.Set("X-Forwarded-Host", "attacker.example")
		req.Header.Set("X-Forwarded-Proto", "http")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: status = %d, want %d", path, w.Code, http.StatusOK)
		}
		if got, want := w.Body.String(), "QUAY:"+path; got != want {
			t.Fatalf("%s: proxied body = %q, want %q", path, got, want)
		}
	}
	got := quay.requests()
	if len(got) != 2 {
		t.Fatalf("companion received %d requests, want 2", len(got))
	}
	for _, f := range got {
		if f.proto != "https" {
			t.Errorf("%s: X-Forwarded-Proto = %q, want \"https\"", f.path, f.proto)
		}
		if f.forwardedFor != "" {
			t.Errorf("%s: client X-Forwarded-For survived the proxy: %q", f.path, f.forwardedFor)
		}
		if f.forwardedHost != "" {
			t.Errorf("%s: client X-Forwarded-Host survived the proxy: %q", f.path, f.forwardedHost)
		}
	}
	if got[0].path != "/quay/" || got[1].path != "/agentsview/some/page" {
		t.Fatalf("proxied paths = [%s %s]; want the full request paths preserved", got[0].path, got[1].path)
	}

	// Hub credentials must not transit to the companion service: a request
	// to /quay/ carries the same browser jar (and a scripted client's bearer
	// header) the hub's own paths get. The proxy drops the Authorization
	// header and the hub's own auth cookie, keeping every other cookie — the
	// companion's session cookie is how it authenticates its users.
	hubCookie := hubedge.CookieName("quay-secret")
	credReq := httptest.NewRequest(http.MethodGet, "/quay/", nil)
	credReq.Header.Set("Cookie", hubCookie+"=quay-secret; quay_session=quay-user-7")
	credReq.Header.Set("Authorization", "Bearer quay-secret")
	wCred := httptest.NewRecorder()
	handler.ServeHTTP(wCred, credReq)
	if wCred.Code != http.StatusOK {
		t.Fatalf("credentialed /quay/: status = %d, want %d", wCred.Code, http.StatusOK)
	}
	cred := quay.requests()[len(quay.requests())-1]
	if strings.Contains(cred.cookie, hubCookie) {
		t.Fatalf("hub auth cookie %q transited to the companion: Cookie = %q", hubCookie, cred.cookie)
	}
	if !strings.Contains(cred.cookie, "quay_session=quay-user-7") {
		t.Fatalf("companion session cookie was dropped: Cookie = %q", cred.cookie)
	}
	if cred.authorization != "" {
		t.Fatalf("Authorization header transited to the companion: %q", cred.authorization)
	}

	// An unreachable companion is a gateway error, not a hang and not a
	// silent pass-through into the hub's guarded stack.
	dead := httptest.NewServer(http.NotFoundHandler())
	deadAddr := dead.Listener.Addr().String()
	dead.Close()
	webBad := NewWebServer(hubcore.WebConfig{
		AuthToken: "quay-secret",
		Quay:      quayConfig{Enable: true, Addr: deadAddr},
	})
	w := httptest.NewRecorder()
	webBad.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/quay/", nil))
	if w.Code != http.StatusBadGateway {
		t.Fatalf("unreachable companion: status = %d, want %d", w.Code, http.StatusBadGateway)
	}
}

// The quay prefix must win over the SPA catch-all ("/"), which would
// otherwise serve the index for every unmatched path — and the catch-all
// must keep owning every other path.
func TestQuayPrefixNotShadowedBySPA(t *testing.T) {
	t.Parallel()
	quay := newFakeQuay(t)
	handler := NewWebServer(quayWebConfig(quay)).Handler()

	// Authorized: without the quay route, the SPA catch-all would answer
	// here behind the guard.
	req := httptest.NewRequest(http.MethodGet, "/quay/deep/link", nil)
	req.Header.Set("Authorization", "Bearer quay-secret")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK || w.Body.String() != "QUAY:/quay/deep/link" {
		t.Fatalf("authorized /quay/deep/link: status %d body %q; want the companion's", w.Code, w.Body.String())
	}

	// Anonymous too: the prefix sits outside the hub's guard, so a 401 here
	// would mean it fell behind AuthGuard.
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/quay/", nil))
	if w.Code != http.StatusOK || w.Body.String() != "QUAY:/quay/" {
		t.Fatalf("anonymous /quay/: status %d body %q; want the companion's", w.Code, w.Body.String())
	}

	// And the SPA catch-all still owns every other path: an authorized
	// request to an unknown page reaches the hub's "/" handler, never the
	// companion.
	req = httptest.NewRequest(http.MethodGet, "/not-a-hub-page", nil)
	req.Header.Set("Authorization", "Bearer quay-secret")
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Body.String() == "QUAY:/not-a-hub-page" {
		t.Fatal("unknown page reached the companion service; the SPA catch-all must keep owning non-quay paths")
	}
	for _, f := range quay.requests() {
		if f.path == "/not-a-hub-page" {
			t.Fatalf("companion received %q; only the configured prefixes may route to it", f.path)
		}
	}

	// Near-miss paths must not reach the companion either: only exact
	// subtree prefixes ("/quay/") route to it, so these are ordinary hub
	// paths behind the guard.
	for _, path := range []string{"/quayfoo", "/quay-links", "/quay"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s without credentials: status = %d, want %d (an ordinary guarded hub path)", path, w.Code, http.StatusUnauthorized)
		}
	}
	for _, f := range quay.requests() {
		if f.path == "/quayfoo" || f.path == "/quay-links" || f.path == "/quay" {
			t.Fatalf("near-miss path %q reached the companion service; only exact subtree prefixes may route to it", f.path)
		}
	}
}

// Enabling quay must not open any hub path: unauthenticated requests to hub
// routes still hit the 401 wall, and none of them reach the companion.
func TestHubPathsStillAuthGuarded(t *testing.T) {
	t.Parallel()
	quay := newFakeQuay(t)
	handler := NewWebServer(quayWebConfig(quay)).Handler()
	for _, path := range []string{"/", "/api/debug/subscriptions", "/settings", "/s/some-session"} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s without credentials: status = %d, want %d", path, w.Code, http.StatusUnauthorized)
		}
	}
	if n := len(quay.requests()); n != 0 {
		t.Fatalf("companion received %d requests for hub paths, want 0", n)
	}
}
