module github.com/AlayaCapybara/gear-cadre/packages/api

// A floor, not a pin. This module is pure stdlib - `crypto/ed25519`, `encoding/json`,
// `encoding/base64` and `net/http` cover EdDSA JWT signing, JWKS serving and the two
// routes - so the real floor is whatever release has the packages, which is every
// supported Go. Go 1.26.4 is what development and CI use; nothing here requires it, and
// claiming a higher floor would make an older toolchain download a new one to run the
// suite for no gain.
//
// Deliberately no `require` block: see the comment on `signRaw` in internal/tokens for why
// a JOSE library was not worth the dependency for the one algorithm this service signs.
go 1.21
