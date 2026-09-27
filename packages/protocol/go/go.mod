module github.com/AlayaGear/gear-cadre/packages/protocol/go

// A floor, not a pin. This module is stdlib plus one validator, and jsonschema/v6 itself
// declares `go 1.21`, so 1.21 is the real floor and claiming a higher one would only make
// older toolchains download a new one before they could run the suite. A module whose
// purpose is to demonstrate that the artifact travels should be the easy half of that claim
// to reproduce. The toolchain CI builds it with is the `toolchain` line in
// `services/api/go.mod`, which every `actions/setup-go` in `ci.yml` reads; nothing here requires
// it, and this module deliberately declares no toolchain of its own, so that the repository has
// exactly one version to bump (#736).
go 1.21

require github.com/santhosh-tekuri/jsonschema/v6 v6.0.3

require golang.org/x/text v0.14.0 // indirect
