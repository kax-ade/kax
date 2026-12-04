package server

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/registry"
	registrymigrations "github.com/AlayaGear/gear-cadre/services/api/migrations/registry"
)

func TestAccountDeletionWaitsForRegistryPublication(t *testing.T) {
	h := newAccountHarness(t, "acct_delete_publication", harnessOptions{})
	owner := h.registerAndLogin(t, "publisher@example.com")
	registryDB, err := db.Open(h.ctx, db.Config{URL: h.dsn, Schema: "registry"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = registryDB.Close() })
	if err := registryDB.MigrateFS(h.ctx, registrymigrations.FS, registry.GooseTableName); err != nil {
		t.Fatal(err)
	}
	store := registry.NewStore(registryDB)
	if _, err := store.ClaimPublisher(h.ctx, "demo", owner.UserID); err != nil {
		t.Fatal(err)
	}
	objects := &publicationGate{entered: make(chan struct{}), release: make(chan struct{})}
	registryHandler := registry.Routes(registry.RoutesConfig{
		Store:        store,
		Publications: registry.NewPublications(store, objects),
		Verifier:     h.routes.Verifier,
	})

	releasePublication := sync.OnceFunc(func() { close(objects.release) })
	ctx, cancel := context.WithTimeout(h.ctx, 10*time.Second)
	defer func() {
		cancel()
		releasePublication()
	}()
	const pluginID, version = "demo.widget", "1.0.0"
	put := httptest.NewRequestWithContext(ctx, http.MethodPut,
		registry.RoutePrefix+"/plugins/"+pluginID+"/versions/"+version,
		publicationArchive(t, pluginID, version))
	put.Header.Set("Authorization", "Bearer "+owner.Token)
	put.Header.Set("Content-Type", "application/zip")
	published := invokePublicationTestRequest(t, registryHandler, put)
	select {
	case <-objects.entered:
	case response := <-published:
		t.Fatalf("publish returned %d before writing the archive: %s", response.Code, response.Body)
	case <-ctx.Done():
		t.Fatalf("waiting for the archive write: %v", ctx.Err())
	}

	erase := httptest.NewRequestWithContext(ctx, http.MethodDelete, AccountDeletionPath,
		strings.NewReader(`{"password":"hunter2-Long-enough"}`))
	erase.Header.Set("Authorization", "Bearer "+owner.Token)
	erase.Header.Set("Content-Type", "application/json")
	erased := invokePublicationTestRequest(t, h.handler, erase)

	// The archive write runs inside the publishing transaction. Match the advisory lock tags
	// in this test's database to distinguish the expected wait from HTTP scheduling or row locks.
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting bool
		if err := h.database.Reader.QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM pg_locks AS held
			JOIN pg_locks AS pending USING (database, classid, objid, objsubid)
			WHERE held.database = (SELECT oid FROM pg_database WHERE datname = current_database())
			  AND held.locktype = 'advisory' AND held.mode = 'ShareLock' AND held.granted
			  AND pending.locktype = 'advisory' AND pending.mode = 'ExclusiveLock' AND NOT pending.granted
		)`).Scan(&waiting); err != nil {
			t.Fatalf("checking whether deletion is waiting on the publication lock: %v", err)
		}
		if waiting {
			break
		}
		select {
		case response := <-erased:
			t.Fatalf("delete returned %d before the publication finished: %s", response.Code, response.Body)
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatalf("waiting for deletion to block on the publication lock: %v", ctx.Err())
		}
	}

	releasePublication()
	for _, request := range []struct {
		name string
		done <-chan *httptest.ResponseRecorder
		want int
	}{
		{"publish", published, http.StatusCreated},
		{"delete", erased, http.StatusOK},
	} {
		select {
		case response := <-request.done:
			if response.Code != request.want {
				t.Fatalf("%s returned %d, want %d: %s", request.name, response.Code, request.want, response.Body)
			}
		case <-ctx.Done():
			t.Fatalf("waiting for %s: %v", request.name, ctx.Err())
		}
	}
	var ownerExists bool
	if err := h.database.Reader.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM public."User" WHERE "id" = $1
	)`, owner.UserID).Scan(&ownerExists); err != nil || ownerExists {
		t.Errorf("owner exists after deletion = %t, want false: %v", ownerExists, err)
	}
	if assets, err := store.AssetsOf(ctx, pluginID, version); err != nil || len(assets) != 1 {
		t.Errorf("release assets after deletion = %+v, want one: %v", assets, err)
	}
}

func invokePublicationTestRequest(t *testing.T, handler http.Handler, request *http.Request) <-chan *httptest.ResponseRecorder {
	t.Helper()
	result := make(chan *httptest.ResponseRecorder, 1)
	t.Cleanup(func() {
		select {
		case <-result:
		case <-time.After(5 * time.Second):
			t.Errorf("request %s %s did not stop after cancellation", request.Method, request.URL.Path)
		}
	})
	go func() {
		defer close(result)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		result <- response
	}()
	return result
}

type publicationGate struct {
	entered chan struct{}
	release chan struct{}
}

func (g *publicationGate) Put(ctx context.Context, _ string, _ []byte, _ string) error {
	close(g.entered)
	select {
	case <-g.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (*publicationGate) PresignGet(string) (string, error) {
	return "", errors.New("unexpected request for a signed URL")
}

func (*publicationGate) DeleteObject(context.Context, string) error { return nil }

func publicationArchive(t *testing.T, pluginID, version string) *bytes.Reader {
	t.Helper()
	var archive bytes.Buffer
	zipWriter := zip.NewWriter(&archive)
	manifest, err := zipWriter.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewEncoder(manifest).Encode(map[string]any{
		"id":            pluginID,
		"version":       version,
		"name":          "Widget",
		"engines":       map[string]string{"cadre": ">=0.2.0"},
		"permissions":   []string{},
		"contributions": []any{},
	}); err != nil {
		t.Fatal(err)
	}
	if err := zipWriter.Close(); err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(archive.Bytes())
}
