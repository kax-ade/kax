// Command gen regenerates packages/protocol/go/generated.go from
// packages/protocol/schema/generated/protocol.schema.json.
package main

import (
	"fmt"
	"os"

	protocol "github.com/AlayaGear/gear-cadre/packages/protocol/go"
)

func main() {
	raw, err := os.ReadFile("../schema/generated/protocol.schema.json")
	if err != nil {
		fmt.Fprintf(os.Stderr, "gen: reading schema artifact: %v\n", err)
		os.Exit(1)
	}
	out, err := protocol.Generate(raw)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gen: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile("generated.go", out, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "gen: writing generated.go: %v\n", err)
		os.Exit(1)
	}
}
