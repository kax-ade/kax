module github.com/AlayaCapybara/gear-cadre/packages/protocol/go

// A floor, not a pin. This module is stdlib plus one validator, and jsonschema/v6 itself
// declares `go 1.21`, so 1.21 is the real floor and claiming a higher one would only make
// older toolchains download a new one before they could run the suite. A module whose
// purpose is to demonstrate that the artifact travels should be the easy half of that claim
// to reproduce. Go 1.26.4 is what CI and development use; nothing here requires it.
go 1.21

require github.com/santhosh-tekuri/jsonschema/v6 v6.0.3

require golang.org/x/text v0.14.0 // indirect
