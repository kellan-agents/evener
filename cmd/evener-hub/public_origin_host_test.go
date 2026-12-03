package hub

import (
	"net/http/httptest"
	"testing"
)

func TestWithPublicOriginHost(t *testing.T) {
	const public = "https://hub.example.app"
	cases := []struct {
		name      string
		publicURL string
		host      string
		origin    string
		wantHost  string
	}{
		{"proxy rewrote host, origin is the public origin", public, "relay.proxy.dev", "https://hub.example.app", "hub.example.app"},
		{"origin host case differs", public, "relay.proxy.dev", "https://HUB.example.app", "hub.example.app"},
		{"foreign origin keeps the arrived host", public, "relay.proxy.dev", "https://evil.example", "relay.proxy.dev"},
		{"scheme downgrade is not the public origin", public, "relay.proxy.dev", "http://hub.example.app", "relay.proxy.dev"},
		{"lookalike suffix is not the public origin", public, "relay.proxy.dev", "https://hub.example.app.evil.example", "relay.proxy.dev"},
		{"no origin header", public, "relay.proxy.dev", "", "relay.proxy.dev"},
		{"no public_url configured", "", "relay.proxy.dev", "https://hub.example.app", "relay.proxy.dev"},
		{"host already matches", public, "hub.example.app", "https://hub.example.app", "hub.example.app"},
		{"loopback browser is untouched", public, "127.0.0.1:9180", "http://127.0.0.1:9180", "127.0.0.1:9180"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/rpc", nil)
			r.Host = tc.host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			got := withPublicOriginHost(tc.publicURL, r)
			if got.Host != tc.wantHost {
				t.Fatalf("Host = %q, want %q", got.Host, tc.wantHost)
			}
			if r.Host != tc.host {
				t.Fatalf("original request mutated: Host = %q", r.Host)
			}
		})
	}
}
