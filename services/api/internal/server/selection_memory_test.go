package server

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseSelectionMemoryPutBodyUnit(t *testing.T) {
	req := func(body string) *http.Request {
		return httptest.NewRequest(http.MethodPut, "/users/me/selection-memory", strings.NewReader(body))
	}

	// Valid initial upload with baseUpdatedAt: null.
	parsed, err := parseSelectionMemoryPutBody(req(
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1":"org:p1"},"machines":{"w1":"m1"},"sessions":{"w1\norg:p1":"s1"}}}`,
	))
	if err != nil {
		t.Fatalf("unexpected error for valid initial upload: %v", err)
	}
	if parsed.version != 1 || parsed.baseUpdatedAt != nil || parsed.state.Projects["w1"] != "org:p1" || parsed.state.Sessions["w1\norg:p1"] != "s1" {
		t.Fatalf("unexpected parsed body: %+v", parsed)
	}

	// Valid update with RFC3339 baseUpdatedAt.
	parsed2, err := parseSelectionMemoryPutBody(req(
		`{"version":1,"baseUpdatedAt":"2026-12-07T09:00:00.123Z","state":{"projects":{},"machines":{},"sessions":{}}}`,
	))
	if err != nil || parsed2.baseUpdatedAt == nil || formatSelectionMemoryTimestamp(*parsed2.baseUpdatedAt) != "2026-12-07T09:00:00.123Z" {
		t.Fatalf("expected valid RFC3339 baseUpdatedAt, got %+v, err=%v", parsed2, err)
	}

	// Local scopes rejected.
	for _, bad := range []string{
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{"local":"cwd:/x"},"machines":{},"sessions":{}}}`,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{},"machines":{"local":"m1"},"sessions":{}}}`,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{"local\ncwd:/x":"s1"}}}`,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1\nextra":"p1"},"machines":{},"sessions":{}}}`,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{"w1":"s1"}}}`,
		`{"version":2,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{}}}`,
		`{"version":1,"baseUpdatedAt":"not-a-timestamp","state":{"projects":{},"machines":{},"sessions":{}}}`,
		`{"VERSION":1,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{}}}`,
	} {
		if _, err := parseSelectionMemoryPutBody(req(bad)); !errors.Is(err, errOrgBadRequest) {
			t.Fatalf("expected errOrgBadRequest for %s, got %v", bad, err)
		}
	}

	// Oversized payload (> 64 KiB) returns errSelectionMemoryTooLarge.
	huge := `{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1":"` + strings.Repeat("a", maxSelectionMemoryBody) + `"},"machines":{},"sessions":{}}}`
	if _, err := parseSelectionMemoryPutBody(req(huge)); !errors.Is(err, errSelectionMemoryTooLarge) {
		t.Fatalf("expected errSelectionMemoryTooLarge, got %v", err)
	}
}

func TestSelectionMemoryRoundTripAndLineageConcurrency(t *testing.T) {
	h := newOrgHarness(t, "selection_memory_roundtrip", orgHarnessOptions{})
	alice := h.token(t, "u_owner")
	bob := h.token(t, "u_member")

	// Anonymous access is refused.
	if res := h.raw(t, http.MethodGet, "/users/me/selection-memory", "", ""); res.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous GET answered %d, want 401", res.Code)
	}

	// Never written -> 404.
	if res := h.raw(t, http.MethodGet, "/users/me/selection-memory", alice, ""); res.Code != http.StatusNotFound {
		t.Fatalf("initial GET answered %d, want 404: %s", res.Code, res.Body.String())
	}

	// Initial PUT with baseUpdatedAt: null creates the row.
	firstBody := `{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1":"org:p1"},"machines":{"w1":"m1"},"sessions":{"w1\norg:p1":"s1"}}}`
	put1 := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice, firstBody)
	if put1.Code != http.StatusOK {
		t.Fatalf("first PUT answered %d, want 200: %s", put1.Code, put1.Body.String())
	}
	res1 := decodeJSON[selectionMemoryPutResponse](t, put1)
	if res1.Version != 1 || res1.UpdatedAt == "" {
		t.Fatalf("unexpected first PUT response: %+v", res1)
	}

	// GET returns the stored state and exact updatedAt.
	get1 := h.raw(t, http.MethodGet, "/users/me/selection-memory", alice, "")
	if get1.Code != http.StatusOK {
		t.Fatalf("GET after PUT answered %d, want 200: %s", get1.Code, get1.Body.String())
	}
	got1 := decodeJSON[selectionMemoryGetResponse](t, get1)
	if got1.UpdatedAt != res1.UpdatedAt || got1.Version != 1 {
		t.Fatalf("GET mismatch: got %+v, want updatedAt=%s", got1, res1.UpdatedAt)
	}

	// Cross-user isolation: Bob still sees 404.
	if res := h.raw(t, http.MethodGet, "/users/me/selection-memory", bob, ""); res.Code != http.StatusNotFound {
		t.Fatalf("bob GET answered %d, want 404", res.Code)
	}

	// A second blind PUT (baseUpdatedAt: null) conflicts (409) with authoritative state.
	blindPut := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1":"org:p2"},"machines":{},"sessions":{}}}`)
	if blindPut.Code != http.StatusConflict {
		t.Fatalf("blind second PUT answered %d, want 409: %s", blindPut.Code, blindPut.Body.String())
	}
	conflict1 := decodeJSON[selectionMemoryConflictResponse](t, blindPut)
	if conflict1.UpdatedAt == nil || *conflict1.UpdatedAt != res1.UpdatedAt || !strings.Contains(string(conflict1.State), `"org:p1"`) {
		t.Fatalf("conflict response did not carry authoritative state: %+v", conflict1)
	}

	// PUT with matching baseUpdatedAt succeeds and advances updatedAt monotonically.
	secondBody := fmt.Sprintf(
		`{"version":1,"baseUpdatedAt":%q,"state":{"projects":{"w1":"org:p2"},"machines":{"w1":"m2"},"sessions":{"w1\norg:p2":"s2"}}}`,
		res1.UpdatedAt,
	)
	put2 := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice, secondBody)
	if put2.Code != http.StatusOK {
		t.Fatalf("second PUT answered %d, want 200: %s", put2.Code, put2.Body.String())
	}
	res2 := decodeJSON[selectionMemoryPutResponse](t, put2)
	if res2.UpdatedAt <= res1.UpdatedAt {
		t.Fatalf("updatedAt did not strictly advance: %s -> %s", res1.UpdatedAt, res2.UpdatedAt)
	}

	// PUT with stale baseUpdatedAt (res1.UpdatedAt) returns 409 carrying res2's state.
	stalePut := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice, secondBody)
	if stalePut.Code != http.StatusConflict {
		t.Fatalf("stale PUT answered %d, want 409: %s", stalePut.Code, stalePut.Body.String())
	}
	conflict2 := decodeJSON[selectionMemoryConflictResponse](t, stalePut)
	if conflict2.UpdatedAt == nil || *conflict2.UpdatedAt != res2.UpdatedAt || !strings.Contains(string(conflict2.State), `"org:p2"`) {
		t.Fatalf("stale conflict did not carry latest state: %+v", conflict2)
	}
}

func TestSelectionMemoryValidationAndBounds(t *testing.T) {
	h := newOrgHarness(t, "selection_memory_validation", orgHarnessOptions{})
	alice := h.token(t, "u_owner")

	// Local scopes must never be accepted.
	localProject := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{"local":"cwd:/repo"},"machines":{},"sessions":{}}}`)
	if localProject.Code != http.StatusBadRequest {
		t.Fatalf("local project scope answered %d, want 400", localProject.Code)
	}
	localSession := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice,
		`{"version":1,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{"local\ncwd:/repo":"s1"}}}`)
	if localSession.Code != http.StatusBadRequest {
		t.Fatalf("local session scope answered %d, want 400", localSession.Code)
	}

	// Unsupported schema version -> 400.
	badVersion := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice,
		`{"version":2,"baseUpdatedAt":null,"state":{"projects":{},"machines":{},"sessions":{}}}`)
	if badVersion.Code != http.StatusBadRequest {
		t.Fatalf("version 2 answered %d, want 400", badVersion.Code)
	}

	// Oversized payload (> 64 KiB) -> 413.
	huge := `{"version":1,"baseUpdatedAt":null,"state":{"projects":{"w1":"` + strings.Repeat("a", maxSelectionMemoryBody) + `"},"machines":{},"sessions":{}}}`
	tooLarge := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice, huge)
	if tooLarge.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized PUT answered %d, want 413: %s", tooLarge.Code, tooLarge.Body.String())
	}

	// Over cap (> 64 projects) -> 400.
	var pairs []string
	for i := 0; i < maxRoamedProjects+1; i++ {
		pairs = append(pairs, fmt.Sprintf(`"w%d":"org:p%d"`, i, i))
	}
	overCap := fmt.Sprintf(`{"version":1,"baseUpdatedAt":null,"state":{"projects":{%s},"machines":{},"sessions":{}}}`, strings.Join(pairs, ","))
	if res := h.raw(t, http.MethodPut, "/users/me/selection-memory", alice, overCap); res.Code != http.StatusBadRequest {
		t.Fatalf("over-cap projects answered %d, want 400", res.Code)
	}
}
