package config

import (
	"crypto/sha256"
	"strings"

	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
)

const (
	EnvAuthMode          = "CADRE_API_AUTH_MODE"
	EnvClerkIssuer       = "CADRE_CLERK_ISSUER"
	EnvClerkClientID     = "CADRE_CLERK_CLIENT_ID"
	EnvClerkClientSecret = "CADRE_CLERK_CLIENT_SECRET"
	AuthLocal            = "local"
	AuthMixed            = "mixed"
	AuthClerk            = "clerk"
	DeploymentOfficial   = "official"
)

func loadClerk(read func(string) string, seed []byte, webBaseURL string, fail func(string, ...any)) (string, *clerk.Config) {
	issuer, id, secret := read(EnvClerkIssuer), read(EnvClerkClientID), read(EnvClerkClientSecret)
	configured := issuer != "" || id != "" || secret != ""
	mode := strings.ToLower(read(EnvAuthMode))
	if mode == "" {
		mode = AuthLocal
		if configured {
			mode = AuthMixed
		}
		if strings.EqualFold(read(EnvDeployment), DeploymentOfficial) {
			mode = AuthClerk
		}
	}
	if mode != AuthLocal && mode != AuthMixed && mode != AuthClerk {
		fail("%s must be local, mixed or clerk", EnvAuthMode)
	}
	if strings.EqualFold(read(EnvDeployment), DeploymentOfficial) && mode != AuthClerk {
		fail("%s=official requires %s=clerk", EnvDeployment, EnvAuthMode)
	}
	if !configured && mode == AuthLocal {
		return mode, nil
	}
	for _, v := range []struct{ name, value string }{{EnvClerkIssuer, issuer}, {EnvClerkClientID, id}, {EnvClerkClientSecret, secret}} {
		if v.value == "" {
			fail("%s is required for Clerk login", v.name)
		}
	}
	if issuer != "" && !clerk.ValidIssuer(issuer) {
		fail("%s must be an https origin (http is allowed only on loopback)", EnvClerkIssuer)
	}
	if webBaseURL == "" {
		fail("%s is required for Clerk's callback", EnvWebBaseURL)
	}
	if webBaseURL != "" && !clerk.ValidIssuer(webBaseURL) {
		fail("%s must be https for Clerk login (http is allowed only on loopback)", EnvWebBaseURL)
	}
	if mode == AuthLocal {
		fail("%s must be mixed or clerk when Clerk is configured", EnvAuthMode)
	}
	// Domain-separate cookie encryption from Ed25519 signing. All API replicas
	// already share this seed, so callbacks need neither stickiness nor a new secret.
	key := sha256.Sum256(append([]byte("cadre:clerk:cookie:v1:"), seed...))
	return mode, &clerk.Config{Issuer: strings.TrimRight(issuer, "/"), ClientID: id, ClientSecret: secret, CookieKey: key[:]}
}
