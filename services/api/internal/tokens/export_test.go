package tokens

import "time"

// SetIssuerClock exposes the Issuer's clock seam to the external test package, which needs it
// to mint tokens at chosen instants and check them with internal/auth's verifier - a pairing
// this package's internal tests cannot express, since internal/auth imports this package.
func SetIssuerClock(issuer *Issuer, now func() time.Time) { issuer.now = now }
