package clerk

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCookiesAreBoundToNameKeyAndExpiry(t *testing.T) {
	c, err := New(Config{Issuer: "https://clerk.zz", ClientID: "id", ClientSecret: "secret", CookieKey: make([]byte, 32)})
	if err != nil {
		t.Fatal(err)
	}
	cookie, err := c.Seal("state", "verifier", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	var out string
	if err := c.Open("state", cookie, &out); err != nil || out != "verifier" {
		t.Fatalf("round trip: %q %v", out, err)
	}
	if c.Open("handoff", cookie, &out) == nil {
		t.Fatal("cookie type substitution accepted")
	}
	other, _ := New(Config{Issuer: "https://clerk.zz", ClientID: "id", ClientSecret: "secret", CookieKey: []byte(strings.Repeat("x", 32))})
	if other.Open("state", cookie, &out) == nil {
		t.Fatal("foreign key accepted")
	}
	expired, _ := c.Seal("state", "verifier", -time.Minute)
	if c.Open("state", expired, &out) == nil {
		t.Fatal("expired cookie accepted")
	}
	if c.Open("state", cookie[:len(cookie)-8], &out) == nil {
		t.Fatal("tampered cookie accepted")
	}
}

func TestOAuthUsesPKCEAndAuthenticatedUserinfo(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			id, secret, ok := r.BasicAuth()
			if !ok || id != "cadre-web" || secret != "secret" {
				t.Error("OAuth client not authenticated")
			}
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			if r.Form.Get("code_verifier") != "verifier" || r.Form.Get("redirect_uri") != "https://relay.zz/auth/clerk/callback" || r.Form.Get("code") != "code" {
				t.Error("exchange not bound to code, verifier and callback")
			}
			_, _ = fmt.Fprint(w, `{"access_token":"opaque-token","token_type":"Bearer"}`)
		case "/oauth/userinfo":
			if r.Header.Get("Authorization") != "Bearer opaque-token" {
				t.Error("userinfo credential missing")
			}
			_, _ = fmt.Fprint(w, `{"sub":"user_stable","email":"a@b.zz","email_verified":true,"name":"A"}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
		}
	}))
	defer server.Close()
	c, _ := New(Config{Issuer: server.URL, ClientID: "cadre-web", ClientSecret: "secret", CookieKey: make([]byte, 32)})
	challenge := sha256.Sum256([]byte("verifier"))
	if !strings.Contains(c.Authorize("state", "verifier", "https://relay.zz/auth/clerk/callback"), base64.RawURLEncoding.EncodeToString(challenge[:])) {
		t.Fatal("no S256 challenge")
	}
	profile, err := c.Exchange(context.Background(), "code", "verifier", "https://relay.zz/auth/clerk/callback")
	if err != nil || profile.Subject != "user_stable" || !profile.EmailVerified {
		t.Fatalf("profile: %+v %v", profile, err)
	}
}

func TestProviderRedirectsCannotReceiveCredentials(t *testing.T) {
	var leaked bool
	thief := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { leaked = true }))
	defer thief.Close()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, thief.URL, http.StatusTemporaryRedirect)
	}))
	defer provider.Close()
	c, _ := New(Config{Issuer: provider.URL, ClientID: "id", ClientSecret: "secret", CookieKey: make([]byte, 32)})
	if _, err := c.Exchange(context.Background(), "code", "verifier", "https://relay.zz/callback"); err != ErrUnavailable || leaked {
		t.Fatalf("redirect followed: %v %v", err, leaked)
	}
}
