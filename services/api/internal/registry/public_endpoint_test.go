package registry

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// S3_PUBLIC_ENDPOINT: the origin the download and icon redirects are signed for.

func TestLoadConfigLeavesThePublicEndpointUnsetByDefault(t *testing.T) {
	cfg, err := LoadConfig(envMap(minimal()))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Storage.PublicEndpoint != "" {
		t.Errorf("PublicEndpoint = %q with %s unset, want empty (every URL signed for %s, as before)",
			cfg.Storage.PublicEndpoint, EnvS3PublicEndpoint, EnvS3Endpoint)
	}
}

func TestLoadConfigAcceptsAPublicOrigin(t *testing.T) {
	for raw, want := range map[string]string{
		"https://relay.example.com":  "https://relay.example.com",
		"https://relay.example.com/": "https://relay.example.com",
		"http://127.0.0.1:8080":      "http://127.0.0.1:8080",
		"http://localhost:8080":      "http://localhost:8080",
	} {
		values := minimal()
		values[EnvS3PublicEndpoint] = raw
		cfg, err := LoadConfig(envMap(values))
		if err != nil {
			t.Errorf("LoadConfig refused %s=%q: %v", EnvS3PublicEndpoint, raw, err)
			continue
		}
		if cfg.Storage.PublicEndpoint != want {
			t.Errorf("%s=%q resolved to %q, want %q", EnvS3PublicEndpoint, raw, cfg.Storage.PublicEndpoint, want)
		}
	}
}

func TestLoadConfigRefusesAMalformedPublicEndpoint(t *testing.T) {
	for _, raw := range []string{
		"relay.example.com",
		"ftp://relay.example.com",
		"https://",
		"https://relay.example.com/s3",
		"https://relay.example.com/?x=1",
		"https://relay.example.com/#f",
		"https://user:hunter2@relay.example.com",
		// Cleartext to anything but loopback: a presigned URL is a bearer capability, and the
		// daemon that follows it would send it -- and receive the package -- in the clear.
		"http://relay.example.com",
		"http://203.0.113.10:9000",
	} {
		values := minimal()
		values[EnvS3PublicEndpoint] = raw
		_, err := LoadConfig(envMap(values))
		if err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvS3PublicEndpoint, raw)
			continue
		}
		if strings.Contains(err.Error(), "hunter2") {
			t.Errorf("the refusal of %s quoted its credential: %v", EnvS3PublicEndpoint, err)
		}
	}
}

// The adapter the publish path writes through: its own write goes to the internal endpoint, and
// the URL a download redirects to is signed for the public one.
func TestTheObjectStoreWritesInternallyAndRedirectsPublicly(t *testing.T) {
	var writes int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			writes++
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	storage, err := relay.NewS3ArchiveStorage(relay.ArchiveS3Config{
		Endpoint: server.URL, PublicEndpoint: "https://public.invalid", Region: "us-east-1",
		AccessKeyID: "a", SecretAccessKey: "s", Bucket: "cadre-plugins", URLTTLSeconds: 300,
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}
	objects := NewS3ObjectStore(storage)
	if err := objects.Put(context.Background(), "plugins/cadre.a/1.0.0/any.tgz", []byte("x"), "application/gzip"); err != nil {
		t.Fatalf("Put: %v (a write aimed at the public origin could not have reached the test server)", err)
	}
	if writes != 1 {
		t.Errorf("the internal endpoint saw %d PUTs, want 1", writes)
	}
	target, err := objects.PresignGet("plugins/cadre.a/1.0.0/any.tgz")
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	if !strings.HasPrefix(target, "https://public.invalid/cadre-plugins/plugins/cadre.a/1.0.0/any.tgz?") {
		t.Errorf("the download redirect = %s, want it signed for the public origin", target)
	}
}
