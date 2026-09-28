package relay

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// The public endpoint: what a URL a *client* follows is signed for, as opposed to what this
// process itself sends to.
//
// SigV4 signs the Host header and the path, so a URL minted for `http://garage:3900` cannot be
// rewritten to another origin afterwards -- it has to be signed for the origin the client will
// dial. The oracle for "signed for the public origin" is a second signer configured with that
// origin as its *only* endpoint: the two must produce byte-identical URLs under one clock.

func storageWith(t *testing.T, endpoint, public string) *S3ArchiveStorage {
	t.Helper()
	storage, err := NewS3ArchiveStorage(ArchiveS3Config{
		Endpoint: endpoint, PublicEndpoint: public, Region: "us-east-1",
		AccessKeyID: "AKIAIOSFODNN7EXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		Bucket: "cadre-plugins", URLTTLSeconds: 300,
		Now: fixedClock("2026-09-27T15:00:00Z"),
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}
	return storage
}

func TestAPublicEndpointSignsTheURLsAClientFollows(t *testing.T) {
	split := storageWith(t, "http://garage:3900", "https://relay.example.com")
	publicOnly := storageWith(t, "https://relay.example.com", "")
	internalOnly := storageWith(t, "http://garage:3900", "")

	const key = "plugins/cadre.zero-theme/0.1.0/any.tgz"
	for _, method := range []struct {
		name   string
		split  func(string) (string, error)
		oracle func(string) (string, error)
	}{
		{"PresignGet", split.PresignGet, publicOnly.PresignGet},
		{"PresignPut", split.PresignPut, publicOnly.PresignPut},
	} {
		got, err := method.split(key)
		if err != nil {
			t.Fatalf("%s: %v", method.name, err)
		}
		want, _ := method.oracle(key)
		if got != want {
			t.Errorf("%s with a public endpoint =\n  %s\nwant the URL a signer for that origin mints:\n  %s",
				method.name, got, want)
		}
		if !strings.HasPrefix(got, "https://relay.example.com/cadre-plugins/") {
			t.Errorf("%s = %s, want the public origin with the path-style bucket", method.name, got)
		}
	}

	// The internal write this process sends itself keeps the internal origin.
	got, err := split.PresignPutInternal(key)
	if err != nil {
		t.Fatalf("PresignPutInternal: %v", err)
	}
	want, _ := internalOnly.PresignPut(key)
	if got != want {
		t.Errorf("PresignPutInternal = %s, want the internal signer's %s", got, want)
	}
}

func TestWithNoPublicEndpointEveryURLIsSignedForTheInternalOne(t *testing.T) {
	storage := storageWith(t, "http://garage:3900", "")
	const key = "plugins/a/1.0.0/any.tgz"
	put, _ := storage.PresignPut(key)
	internal, _ := storage.PresignPutInternal(key)
	if put != internal {
		t.Errorf("with no public endpoint PresignPut = %s and PresignPutInternal = %s; want them equal", put, internal)
	}
	get, _ := storage.PresignGet(key)
	if !strings.HasPrefix(get, "http://garage:3900/cadre-plugins/") {
		t.Errorf("PresignGet = %s, want the internal origin, which is the behaviour before the setting existed", get)
	}
}

// Every request this process sends itself -- a delete, a listing -- goes to the internal endpoint
// whatever the public one says. The public origin is unreachable from here by construction (it is
// `.invalid`), so a request aimed at it could not have reached the test server.
func TestServerSideRequestsNeverUseThePublicEndpoint(t *testing.T) {
	var seen []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.Path)
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "application/xml")
			_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>cadre-plugins</Name>
<IsTruncated>false</IsTruncated></ListBucketResult>`)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	storage := storageWith(t, server.URL, "https://public.invalid")
	if err := storage.DeleteObject(context.Background(), "plugins/a/1.0.0/any.tgz"); err != nil {
		t.Fatalf("DeleteObject: %v", err)
	}
	if _, err := storage.ListObjects(context.Background(), "plugins/", ""); err != nil {
		t.Fatalf("ListObjects: %v", err)
	}
	if len(seen) != 2 {
		t.Fatalf("the internal endpoint saw %v, want the delete and the listing", seen)
	}
	target, _ := storage.PresignPutInternal("plugins/a/1.0.0/any.tgz")
	parsed, _ := url.Parse(target)
	internal, _ := url.Parse(server.URL)
	if parsed.Host != internal.Host {
		t.Errorf("PresignPutInternal addressed %s, want the internal endpoint %s", parsed.Host, internal.Host)
	}
}

func TestAMalformedPublicEndpointIsRefused(t *testing.T) {
	for _, public := range []string{
		"relay.example.com",                 // not absolute
		"ftp://relay.example.com",           // not http(s)
		"https://",                          // no host
		"https://relay.example.com/s3",      // a path: the edge would have to rewrite it, and SigV4 signs the path
		"https://relay.example.com/?x=1",    // a query
		"https://user:pw@relay.example.com", // credentials the signer would silently drop
	} {
		_, err := NewS3ArchiveStorage(ArchiveS3Config{
			Endpoint: "http://garage:3900", PublicEndpoint: public, Region: "us-east-1",
			AccessKeyID: "a", SecretAccessKey: "s", Bucket: "cadre-plugins", URLTTLSeconds: 300,
		})
		if err == nil {
			t.Errorf("NewS3ArchiveStorage accepted PublicEndpoint=%q", public)
		}
	}
	// The authority is signed exactly as a client will send it, so the spellings a client
	// normalises away -- a default port, upper case, an expanded IPv6 literal -- are normalised
	// here first. Signed as typed, `:443` would be a `host:` line no browser sends.
	for typed, want := range map[string]string{
		"https://relay.example.com:443":  "https://relay.example.com/cadre-plugins/",
		"http://127.0.0.1:80":            "http://127.0.0.1/cadre-plugins/",
		"https://Relay.Example.COM":      "https://relay.example.com/cadre-plugins/",
		"https://relay.example.com:8443": "https://relay.example.com:8443/cadre-plugins/",
		"https://[0:0:0:0:0:0:0:1]:8443": "https://[::1]:8443/cadre-plugins/",
	} {
		got, err := storageWith(t, "http://garage:3900", typed).PresignGet("k")
		if err != nil {
			t.Errorf("PublicEndpoint=%q: %v", typed, err)
			continue
		}
		if !strings.HasPrefix(got, want) {
			t.Errorf("PublicEndpoint=%q signed %s, want the canonical authority %s", typed, got, want)
		}
		oracle, _ := storageWith(t, strings.TrimSuffix(strings.TrimSuffix(want, "cadre-plugins/"), "/"), "").PresignGet("k")
		if got != oracle {
			t.Errorf("PublicEndpoint=%q = %s, want the URL a signer for %s mints: %s", typed, got, want, oracle)
		}
	}
	// A trailing slash is an origin, not a path.
	if _, err := NewS3ArchiveStorage(ArchiveS3Config{
		Endpoint: "http://garage:3900", PublicEndpoint: "https://relay.example.com/", Region: "us-east-1",
		AccessKeyID: "a", SecretAccessKey: "s", Bucket: "cadre-plugins", URLTTLSeconds: 300,
	}); err != nil {
		t.Errorf("NewS3ArchiveStorage refused a public origin with a trailing slash: %v", err)
	}
}
