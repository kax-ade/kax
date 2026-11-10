// Package clerk implements the authorization-code + PKCE boundary with Clerk.
// Identity comes from the configured issuer's userinfo, never unverified JWTs.
package clerk

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const Lifetime = 5 * time.Minute

var ErrRejected = errors.New("clerk: sign-in rejected")
var ErrUnavailable = errors.New("clerk: provider unavailable")

type Config struct {
	Issuer       string
	ClientID     string
	ClientSecret string
	CookieKey    []byte
}

// ValidIssuer permits cleartext only on loopback, for isolated local tests.
func ValidIssuer(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Host != "" && u.User == nil && u.RawQuery == "" && u.Fragment == "" &&
		(u.Path == "" || u.Path == "/") && (u.Scheme == "https" ||
		(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")))
}

type Client struct {
	Config Config
	HTTP   *http.Client
	box    cipher.AEAD
}

func New(config Config) (*Client, error) {
	if !ValidIssuer(config.Issuer) || config.ClientID == "" || config.ClientSecret == "" || len(config.CookieKey) != 32 {
		return nil, errors.New("clerk: issuer, client id, client secret and 32-byte cookie key required")
	}
	config.Issuer = strings.TrimRight(config.Issuer, "/")
	block, err := aes.NewCipher(config.CookieKey)
	if err != nil {
		return nil, err
	}
	box, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Client{Config: config, box: box, HTTP: &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func Random() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func (c *Client) Authorize(state, verifier, callback string) string {
	challenge := sha256.Sum256([]byte(verifier))
	q := url.Values{
		"response_type": {"code"}, "client_id": {c.Config.ClientID},
		"redirect_uri": {callback}, "scope": {"openid profile email"}, "state": {state},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}, "code_challenge_method": {"S256"},
	}
	return c.Config.Issuer + "/oauth/authorize?" + q.Encode()
}

type Profile struct {
	Subject       string `json:"sub"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
}

// Exchange authenticates this relay as its own confidential OAuth application.
// Only the token returned for its code and PKCE verifier reaches userinfo.
func (c *Client) Exchange(ctx context.Context, code, verifier, callback string) (Profile, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	q := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {callback}, "code_verifier": {verifier}}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, c.Config.Issuer+"/oauth/token", strings.NewReader(q.Encode()))
	if err != nil {
		return Profile{}, ErrUnavailable
	}
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.SetBasicAuth(url.QueryEscape(c.Config.ClientID), url.QueryEscape(c.Config.ClientSecret))
	var token struct {
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
	}
	if err := c.request(r, &token); err != nil {
		return Profile{}, err
	}
	if token.AccessToken == "" || len(token.AccessToken) > 16384 || !strings.EqualFold(token.TokenType, "Bearer") {
		return Profile{}, ErrRejected
	}
	r, err = http.NewRequestWithContext(ctx, http.MethodGet, c.Config.Issuer+"/oauth/userinfo", nil)
	if err != nil {
		return Profile{}, ErrUnavailable
	}
	r.Header.Set("Authorization", "Bearer "+token.AccessToken)
	var profile Profile
	if err := c.request(r, &profile); err != nil {
		return Profile{}, err
	}
	if profile.Subject == "" || len(profile.Subject) > 255 || len(profile.Email) > 320 || len(profile.Name) > 256 {
		return Profile{}, ErrRejected
	}
	return profile, nil
}

func (c *Client) request(r *http.Request, target any) error {
	r.Header.Set("Accept", "application/json")
	response, err := c.HTTP.Do(r)
	if err != nil {
		return ErrUnavailable
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode == 400 || response.StatusCode == 401 || response.StatusCode == 403 {
		return ErrRejected
	}
	if response.StatusCode != http.StatusOK {
		return ErrUnavailable
	}
	b, err := io.ReadAll(io.LimitReader(response.Body, 65537))
	if err != nil || len(b) > 65536 || json.Unmarshal(b, target) != nil {
		return ErrUnavailable
	}
	return nil
}

type envelope struct {
	Expires int64           `json:"expires"`
	Value   json.RawMessage `json:"value"`
}

// Seal encrypts the PKCE verifier or short-lived browser handoff. The cookie
// name is authenticated so the two types cannot be substituted for each other.
func (c *Client) Seal(name string, value any, ttl time.Duration) (string, error) {
	b, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	b, err = json.Marshal(envelope{Expires: time.Now().Add(ttl).Unix(), Value: b})
	if err != nil {
		return "", err
	}
	nonce := make([]byte, c.box.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(c.box.Seal(nonce, nonce, b, []byte(name))), nil
}

func (c *Client) Open(name, value string, target any) error {
	b, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(b) < c.box.NonceSize() || len(b) > 4096 {
		return ErrRejected
	}
	b, err = c.box.Open(nil, b[:c.box.NonceSize()], b[c.box.NonceSize():], []byte(name))
	if err != nil {
		return ErrRejected
	}
	var e envelope
	if json.Unmarshal(b, &e) != nil || e.Expires <= time.Now().Unix() || json.Unmarshal(e.Value, target) != nil {
		return ErrRejected
	}
	return nil
}
