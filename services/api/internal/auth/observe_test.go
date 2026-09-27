package auth

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
)

// TestAnAdmittedPrincipalReachesTheAccessLine: the gate is the one place a principal is learned,
// so it is the one place that tells the access log who the request was -- hashed (#749).
func TestAnAdmittedPrincipalReachesTheAccessLine(t *testing.T) {
	var logs bytes.Buffer
	handler := observe.NewMiddleware(observe.NewLogger(&logs, "test", slog.LevelInfo)).
		Wrap(newTestVerifier(t, nil).RequireUser(echoPrincipal(t)))

	request := httptest.NewRequest(http.MethodGet, "/protected", nil)
	request.Header.Set("Authorization", "Bearer "+bearerFor(t, "user", testSubject, testUserAud))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status %d", recorder.Code)
	}
	line := logs.String()
	if !strings.Contains(line, `"principal_kind":"user"`) ||
		!strings.Contains(line, `"principal":"`+observe.HashID(testSubject)+`"`) {
		t.Fatalf("access line lacks the hashed principal: %s", line)
	}
	if strings.Contains(line, testSubject) {
		t.Fatalf("the plain subject reached the log: %s", line)
	}
}
