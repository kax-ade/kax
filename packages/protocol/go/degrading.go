package protocol

import "encoding/json"

// DegradingFieldState describes how a generated struct decoded one `.catch(undefined)` field.
//
// Present is true whenever the JSON key appeared on the wire (even as `null` or a non-string).
// Valid is true when the value belonged to the field's enum; Degraded is true when the key was
// present with any value outside that enum (unknown string, null, number, bool, array, or object),
// in which case Valid is false and re-marshalling omits the key from the wire.
type DegradingFieldState struct {
	Present  bool
	Valid    bool
	Degraded bool
}

// DegradingCarrier is implemented by every generated Go struct that carries at least one
// `.catch(undefined)` field (issue #161).
type DegradingCarrier interface {
	DegradingFields() map[string]DegradingFieldState
	MarshalWireJSON() ([]byte, error)
}

// degradeStringEnum implements zod's `Enum.optional().catch(undefined)` semantics for a single
// JSON field value. Valid enum members are kept; every other JSON value — unknown strings,
// explicit null, numbers, booleans, arrays, and objects — degrades to Valid=false, Degraded=true
// without returning an error so the rest of the message survives.
func degradeStringEnum(data []byte, isValid func(string) bool) (string, DegradingFieldState) {
	var s string
	if err := json.Unmarshal(data, &s); err == nil && isValid(s) {
		return s, DegradingFieldState{Present: true, Valid: true, Degraded: false}
	}
	return "", DegradingFieldState{Present: true, Valid: false, Degraded: true}
}
