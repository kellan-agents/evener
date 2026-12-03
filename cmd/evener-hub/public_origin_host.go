package hub

import (
	"net/http"
	"net/url"
	"strings"
)

// withPublicOriginHost restores the Host a browser addressed when a fronting
// proxy rewrote it. Same-origin checks downstream (the AppWire and voice
// WebSocket upgrades, the voice HTTP guard) compare the request's Origin with
// its Host; a proxy that forwards with its own Host (Sprites delivers
// "relay.sprites.dev") makes every browser request look cross-origin, so the
// WebSocket handshake is refused with 403 and the web client stays "closed".
//
// The request is only rewritten when its Origin is exactly the operator's
// configured public_url origin, so the set of trusted origins grows by that
// one origin and nothing else: a request from any other site still fails the
// downstream check against the Host it actually arrived with.
func withPublicOriginHost(publicURL string, r *http.Request) *http.Request {
	if publicURL == "" {
		return r
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return r
	}
	want, err := url.Parse(publicURL)
	if err != nil || want.Host == "" {
		return r
	}
	got, err := url.Parse(origin)
	if err != nil || got.Host == "" {
		return r
	}
	if !strings.EqualFold(got.Scheme, want.Scheme) || !strings.EqualFold(got.Host, want.Host) {
		return r
	}
	if strings.EqualFold(r.Host, want.Host) {
		return r
	}
	clone := r.Clone(r.Context())
	clone.Host = want.Host
	return clone
}
