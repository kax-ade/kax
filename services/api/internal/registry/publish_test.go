package registry

// The publish path's tests, against a real Postgres and an in-memory object store.
//
// # Every refusal asserts *two* absences
//
// "A refused publish stores nothing" (§4.3) is two claims, not one: no object was written, and no
// row was written. A test that asserted only the error would pass for an implementation that wrote
// the archive and then refused it -- which is the leak this path exists to prevent, and which no
// route-level test could see either. So every refusal below goes through assertNothingStored.
//
// # These fail rather than skip
//
// openPublish is store_test.go's openStore, so `requireDatabaseURL` applies here for the same
// reason: the row assertions are the half of "stores nothing" that a skipped test would silently
// stop making.

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
)

// ---------------------------------------------------------------------------------------------
// The fake object store
// ---------------------------------------------------------------------------------------------

type storedObject struct {
	body        []byte
	contentType string
}

// fakeObjectStore is the objectStore seam, in memory.
//
// It records deletions separately from the map it removes them from, because "the object was
// written and then deleted" and "the object was never written" are the same *final* state and a
// different story: the store-then-row failure test has to see that the orphan was cleaned up, not
// merely that the bucket ended empty.
type fakeObjectStore struct {
	mu      sync.Mutex
	objects map[string]storedObject
	deletes []string
	// putErr, when set, fails every Put. The object store being unreachable is not a case a
	// caller can provoke with a well-formed request, so it is injected rather than staged.
	putErr error
}

func newFakeObjectStore() *fakeObjectStore {
	return &fakeObjectStore{objects: map[string]storedObject{}}
}

func (f *fakeObjectStore) Put(_ context.Context, key string, body []byte, contentType string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.putErr != nil {
		return f.putErr
	}
	// Copied, so a caller that reuses its buffer cannot rewrite what this store claims to hold.
	stored := make([]byte, len(body))
	copy(stored, body)
	f.objects[key] = storedObject{body: stored, contentType: contentType}
	return nil
}

func (f *fakeObjectStore) PresignGet(key string) (string, error) {
	return "https://objects.invalid/" + key, nil
}

// DeleteObject honours cancellation, which the real one does and this one used to ignore.
//
// That is the difference between modelling the seam and modelling the happy path: cleanup after a
// failed publish is reached most often *because* the client went away, so a fake that deletes
// regardless of the context cannot tell a working cleanup from one that returns instantly having
// issued nothing. See Publications.discard.
func (f *fakeObjectStore) DeleteObject(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletes = append(f.deletes, key)
	delete(f.objects, key)
	return nil
}

func (f *fakeObjectStore) keys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	keys := make([]string, 0, len(f.objects))
	for key := range f.objects {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func (f *fakeObjectStore) object(t *testing.T, key string) storedObject {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.objects[key]
	if !ok {
		t.Fatalf("no object at %q; the store holds %v", key, f.keys())
	}
	return stored
}

// ---------------------------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------------------------

type publishFixture struct {
	*storeFixture
	objects      *fakeObjectStore
	publications *Publications
}

// publishFixtureSeq makes every fixture's database name distinct.
//
// dbtest.FreshDatabase derives the database from the name it is given and nothing else, and it
// *drops* a leftover of that name before creating it -- so two fixtures sharing a name would have
// the second one destroy the first's database out from under its open pool. A counter here means a
// caller cannot cause that by naming two fixtures alike, which the traversal cases below (one tar
// fixture and one zip fixture per subtest) otherwise would.
var publishFixtureSeq int

func openPublish(t *testing.T, name string) *publishFixture {
	t.Helper()
	publishFixtureSeq++
	store := openStoreWithIdentity(t, fmt.Sprintf("%s_%d", name, publishFixtureSeq))
	objects := newFakeObjectStore()
	fixture := &publishFixture{
		storeFixture: store,
		objects:      objects,
		publications: NewPublications(store.store, objects),
	}
	// The publisher is claimed by the route in the real path; publish only reads the prefix and
	// relies on the foreign key, so the tests need the namespace to exist.
	seedUser(t, store.dsn, testUser, false)
	if _, err := store.store.ClaimPublisher(store.ctx, testPublisher, testUser); err != nil {
		t.Fatalf("ClaimPublisher(%q): %v", testPublisher, err)
	}
	return fixture
}

const (
	testPublisher = "cadre"
	testPluginID  = "cadre.hello"
	testVersion   = "1.2.3"
	testUser      = "user_publish"
)

// publish runs one publish with the fixture's defaults.
func (f *publishFixture) publish(archive []byte, platform string) (PublishResult, error) {
	return f.publications.Publish(f.ctx, PublishRequest{
		PluginID:    testPluginID,
		Version:     testVersion,
		Platform:    platform,
		PublishedBy: testUser,
		Archive:     bytes.NewReader(archive),
		ownerUserID: testUser,
	})
}

// assertNothingStored is §4.3's "a refused publish stores nothing", in both halves.
func (f *publishFixture) assertNothingStored(t *testing.T) {
	t.Helper()
	if keys := f.objects.keys(); len(keys) != 0 {
		t.Errorf("a refused publish left objects behind: %v", keys)
	}
	for _, table := range []string{"plugin", "plugin_version", "plugin_asset"} {
		if rows := f.count(t, table, ""); rows != 0 {
			t.Errorf("a refused publish wrote %d row(s) into %s", rows, table)
		}
	}
}

// assertRefused checks the error is a refusal of the archive rather than a failure of the service,
// and that it names what was wrong.
func assertRefused(t *testing.T, err error, mentions ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("publish was expected to be refused and was not")
	}
	if !errors.Is(err, ErrArchiveRefused) {
		t.Fatalf("refusal is not an ErrArchiveRefused: %v", err)
	}
	for _, want := range mentions {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not name %q: %v", want, err)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Archive fixtures
// ---------------------------------------------------------------------------------------------

const (
	frameEntry   = "frame/hello.html"
	serviceEntry = "service/hello.mjs"
	sectionEntry = "frame/hello.section.html"
	viewEntry    = "frame/hello.view.html"
)

// manifestFields is the fixture manifest as data, so a test can change one field and re-serialise.
func manifestFields() map[string]any {
	return map[string]any{
		"id":          testPluginID,
		"name":        "Hello",
		"version":     testVersion,
		"description": "A package that says hello",
		"engines":     map[string]any{"cadre": ">=0.2.0"},
		"permissions": []any{},
		"icon":        map[string]any{"glyph": "canvas", "tone": "violet"},
		"contributions": []any{
			map[string]any{
				"kind": "editor", "id": "cadre.hello.editor", "title": "Hello",
				"entry": frameEntry,
				"scope": map[string]any{"min": "app", "max": "session"},
			},
			map[string]any{
				"kind": "service", "id": "cadre.hello.service", "name": "Hello",
				"runtime": "node", "entry": serviceEntry,
				"methods": []any{map[string]any{"name": "greet", "access": "read"}},
				"scope":   map[string]any{"min": "app", "max": "session"},
			},
			// The two panel kinds. Both name a frame document, so both are held to it.
			map[string]any{
				"kind": "panelSection", "id": "cadre.hello.section", "title": "Hello",
				"panel": "summary", "entry": sectionEntry,
				"scope": map[string]any{"min": "app", "max": "session"},
			},
			map[string]any{
				"kind": "panelView", "id": "cadre.hello.view", "title": "Hello",
				"entry": viewEntry,
				"scope": map[string]any{"min": "app", "max": "session"},
			},
		},
	}
}

func manifestJSON(t *testing.T, fields map[string]any) []byte {
	t.Helper()
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatalf("marshalling the fixture manifest: %v", err)
	}
	return raw
}

// reorderTopLevel re-serialises a JSON object with its top-level keys in reverse order and an
// indent, so it is the same document in different bytes -- which is what the cross-platform
// manifest check must be indifferent to.
func reorderTopLevel(t *testing.T, raw []byte) []byte {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("re-serialising the fixture manifest: %v", err)
	}
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	var out bytes.Buffer
	out.WriteString("{\n")
	for i, name := range names {
		if i > 0 {
			out.WriteString(",\n")
		}
		key, err := json.Marshal(name)
		if err != nil {
			t.Fatalf("re-serialising the fixture manifest: %v", err)
		}
		out.WriteString("  ")
		out.Write(key)
		out.WriteString(": ")
		out.Write(fields[name])
	}
	out.WriteString("\n}\n")
	if bytes.Equal(out.Bytes(), raw) {
		t.Fatalf("the re-serialised manifest is byte-identical, so it proves nothing")
	}
	return out.Bytes()
}

var testIconPNG = []byte("\x89PNG\r\n\x1a\nfake")

// packageFiles is a well-formed package: the manifest, the four documents it names, and an icon.
func packageFiles(t *testing.T, manifest []byte) []archiveEntry {
	t.Helper()
	return []archiveEntry{
		{name: "manifest.json", body: manifest},
		{name: frameEntry, body: []byte("<!doctype html><title>hello</title>")},
		{name: serviceEntry, body: []byte("export const greet = () => \"hi\";\n")},
		{name: sectionEntry, body: []byte("<!doctype html><title>section</title>")},
		{name: viewEntry, body: []byte("<!doctype html><title>view</title>")},
		{name: "icon.png", body: testIconPNG},
	}
}

// withoutEntries is packageFiles minus the members named. The icon tests used to write
// `packageFiles(...)[:3]` for "everything but the icon", which said that only for as long as the
// fixture ended at four entries: #1080 added the two panel documents the manifest also names, so
// the slice silently began dropping them too and the archive under test stopped being one the
// manifest described. `checkNamedFiles` then refused it, correctly -- the fixture was what had
// drifted, not the check. Naming the member to remove is what survives a fixture that grows.
func withoutEntries(t *testing.T, entries []archiveEntry, names ...string) []archiveEntry {
	t.Helper()
	drop := make(map[string]bool, len(names))
	for _, name := range names {
		drop[name] = true
	}
	kept := make([]archiveEntry, 0, len(entries))
	for _, entry := range entries {
		if !drop[entry.name] {
			kept = append(kept, entry)
		}
	}
	// A rename in packageFiles would otherwise turn this into a silent no-op, and the test that
	// uses it would go on passing while asserting nothing about the member it meant to remove.
	if len(kept) == len(entries) {
		t.Fatalf("none of %v is in the fixture, so removing them proves nothing", names)
	}
	return kept
}

// archiveEntry is one member of a fixture archive. `kind` is a tar type flag; `link` is a link
// target, which a tar keeps in the header and a zip keeps as the entry's content.
type archiveEntry struct {
	name string
	body []byte
	kind byte
	link string
	// symlink marks a zip entry to be written with the symlink mode bit.
	symlink bool
}

func tarGz(t *testing.T, entries []archiveEntry) []byte {
	t.Helper()
	var raw bytes.Buffer
	gz := gzip.NewWriter(&raw)
	writer := tar.NewWriter(gz)
	for _, entry := range entries {
		kind := entry.kind
		if kind == 0 {
			kind = tar.TypeReg
		}
		header := &tar.Header{
			Name:     entry.name,
			Typeflag: kind,
			Mode:     0o644,
			Linkname: entry.link,
			Size:     int64(len(entry.body)),
		}
		if kind != tar.TypeReg {
			header.Size = 0
		}
		if err := writer.WriteHeader(header); err != nil {
			t.Fatalf("writing the tar header for %q: %v", entry.name, err)
		}
		if kind == tar.TypeReg {
			if _, err := writer.Write(entry.body); err != nil {
				t.Fatalf("writing %q into the tar: %v", entry.name, err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("closing the tar: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("closing the gzip: %v", err)
	}
	return raw.Bytes()
}

func zipOf(t *testing.T, entries []archiveEntry) []byte {
	t.Helper()
	var raw bytes.Buffer
	writer := zip.NewWriter(&raw)
	for _, entry := range entries {
		header := &zip.FileHeader{Name: entry.name, Method: zip.Deflate}
		if entry.symlink {
			header.SetMode(fs.ModeSymlink | 0o777)
		} else {
			header.SetMode(0o644)
		}
		file, err := writer.CreateHeader(header)
		if err != nil {
			t.Fatalf("writing the zip header for %q: %v", entry.name, err)
		}
		body := entry.body
		if entry.symlink {
			body = []byte(entry.link)
		}
		if _, err := file.Write(body); err != nil {
			t.Fatalf("writing %q into the zip: %v", entry.name, err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("closing the zip: %v", err)
	}
	// Or a "the symlink was refused" assertion could pass for the wrong reason.
	for _, entry := range entries {
		if !entry.symlink {
			continue
		}
		archive, err := zip.NewReader(bytes.NewReader(raw.Bytes()), int64(raw.Len()))
		if err != nil {
			t.Fatalf("reading the fixture zip back: %v", err)
		}
		for _, file := range archive.File {
			if file.Name == entry.name && file.Mode()&fs.ModeSymlink == 0 {
				t.Fatalf("the fixture entry %q is not marked as a symlink", entry.name)
			}
		}
	}
	return raw.Bytes()
}

func sha256Hex(body []byte) string {
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}

func archiveKey(platform string) string {
	return fmt.Sprintf("plugins/%s/%s/%s.tgz", testPluginID, testVersion, platform)
}

const iconKey = "plugins/" + testPluginID + "/" + testVersion + "/icon.png"

// ---------------------------------------------------------------------------------------------
// The happy paths
// ---------------------------------------------------------------------------------------------

func TestPublishStoresATarGzArchiveItsIconAndItsRow(t *testing.T) {
	fixture := openPublish(t, "publish_targz")
	manifest := manifestJSON(t, manifestFields())
	archive := tarGz(t, packageFiles(t, manifest))

	result, err := fixture.publish(archive, "any")
	if err != nil {
		t.Fatalf("Publish: %v", err)
	}

	// The archive is stored verbatim, at §4.1's key, and the digest and length recorded are of
	// those same bytes -- which is what an installing daemon verifies its download against.
	stored := fixture.objects.object(t, archiveKey("any"))
	if !bytes.Equal(stored.body, archive) {
		t.Errorf("the stored object is not the uploaded archive (%d bytes stored, %d uploaded)",
			len(stored.body), len(archive))
	}
	if stored.contentType != "application/gzip" {
		t.Errorf("content type %q, want application/gzip", stored.contentType)
	}
	if result.Asset.SHA256 != sha256Hex(archive) {
		t.Errorf("sha256 %q, want the archive's own %q", result.Asset.SHA256, sha256Hex(archive))
	}
	if result.Asset.SizeBytes != int64(len(archive)) {
		t.Errorf("size %d, want %d", result.Asset.SizeBytes, len(archive))
	}
	if result.Asset.ObjectKey != archiveKey("any") {
		t.Errorf("object key %q, want %q", result.Asset.ObjectKey, archiveKey("any"))
	}

	// The icon is stored beside it and recorded on the version, which is the whole point of the
	// two columns migration 00002 adds: without them `GET /plugins/{id}/icon` cannot find it.
	icon := fixture.objects.object(t, iconKey)
	if !bytes.Equal(icon.body, testIconPNG) {
		t.Errorf("the stored icon is not the archive's icon.png")
	}
	if icon.contentType != "image/png" {
		t.Errorf("icon content type %q, want image/png", icon.contentType)
	}
	if result.Version.IconObjectKey != iconKey || result.Version.IconMediaType != "image/png" {
		t.Errorf("the version records icon %q/%q, want %q/image/png",
			result.Version.IconObjectKey, result.Version.IconMediaType, iconKey)
	}

	// The rows, counted rather than inferred from the returned values.
	if rows := fixture.count(t, "plugin", "id = $1", testPluginID); rows != 1 {
		t.Errorf("%d plugin rows, want 1", rows)
	}
	if rows := fixture.count(t, "plugin_version", "plugin_id = $1 AND version = $2",
		testPluginID, testVersion); rows != 1 {
		t.Errorf("%d version rows, want 1", rows)
	}
	if rows := fixture.count(t, "plugin_asset", "plugin_id = $1 AND platform = $2",
		testPluginID, "any"); rows != 1 {
		t.Errorf("%d asset rows, want 1", rows)
	}

	// The denormalised fields come from the manifest that was validated, not from the request.
	plugin, err := fixture.store.FindPlugin(fixture.ctx, testPluginID)
	if err != nil {
		t.Fatalf("FindPlugin: %v", err)
	}
	if plugin.DisplayName != "Hello" || plugin.Description != "A package that says hello" {
		t.Errorf("plugin row is %+v, want the manifest's name and description", plugin)
	}
	if plugin.PublisherName != testPublisher {
		t.Errorf("publisher %q, want the id's own prefix %q", plugin.PublisherName, testPublisher)
	}
	if result.Version.EnginesCadre != ">=0.2.0" {
		t.Errorf("engines_cadre %q, want the manifest's >=0.2.0", result.Version.EnginesCadre)
	}
}

func TestPublishStoresAZipArchive(t *testing.T) {
	fixture := openPublish(t, "publish_zip")
	manifest := manifestJSON(t, manifestFields())
	archive := zipOf(t, packageFiles(t, manifest))

	result, err := fixture.publish(archive, "linux-x64")
	if err != nil {
		t.Fatalf("Publish: %v", err)
	}

	stored := fixture.objects.object(t, archiveKey("linux-x64"))
	if !bytes.Equal(stored.body, archive) {
		t.Errorf("the stored object is not the uploaded archive")
	}
	if stored.contentType != "application/zip" {
		t.Errorf("content type %q, want application/zip", stored.contentType)
	}
	if result.Asset.SHA256 != sha256Hex(archive) {
		t.Errorf("sha256 %q, want the archive's own", result.Asset.SHA256)
	}
	// The key keeps §4.1's `.tgz` spelling whatever the upload's format is; the daemon detects the
	// format from the bytes, never from the name.
	if result.Asset.ObjectKey != archiveKey("linux-x64") {
		t.Errorf("object key %q, want %q", result.Asset.ObjectKey, archiveKey("linux-x64"))
	}
	fixture.objects.object(t, iconKey) // the icon is stored beside a zip too
	if rows := fixture.count(t, "plugin_asset", ""); rows != 1 {
		t.Errorf("%d asset rows, want 1", rows)
	}
}

// A package with no icon file publishes, and records no icon: §4.3's `/icon` answers 404 for it.
func TestPublishStoresNoIconWhenTheArchiveHasNone(t *testing.T) {
	fixture := openPublish(t, "publish_no_icon")
	manifest := manifestJSON(t, manifestFields())
	files := withoutEntries(t, packageFiles(t, manifest), "icon.png")
	archive := tarGz(t, files)

	result, err := fixture.publish(archive, "any")
	if err != nil {
		t.Fatalf("Publish: %v", err)
	}

	if keys := fixture.objects.keys(); len(keys) != 1 || keys[0] != archiveKey("any") {
		t.Errorf("objects %v, want only the archive", keys)
	}
	if result.Version.IconObjectKey != "" || result.Version.IconMediaType != "" {
		t.Errorf("an iconless package recorded %q/%q",
			result.Version.IconObjectKey, result.Version.IconMediaType)
	}
	stored, err := fixture.store.FindVersion(fixture.ctx, testPluginID, testVersion)
	if err != nil {
		t.Fatalf("FindVersion: %v", err)
	}
	if stored.IconObjectKey != "" {
		t.Errorf("the row records icon %q, want none", stored.IconObjectKey)
	}
}

// icon.png is stored under its own key and media type; SVG icons are refused because the
// registry's public object redirect cannot guarantee a restrictive CSP across S3 endpoints.
func TestPublishRecordsAPngIconAndRefusesSvgIcons(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nfake")

	fixture := openPublish(t, "publish_icon_png")
	manifest := manifestJSON(t, manifestFields())
	files := append(withoutEntries(t, packageFiles(t, manifest), "icon.png"), archiveEntry{name: "icon.png", body: png})
	result, err := fixture.publish(tarGz(t, files), "any")
	if err != nil {
		t.Fatalf("Publish: %v", err)
	}
	pngKey := "plugins/" + testPluginID + "/" + testVersion + "/icon.png"
	if result.Version.IconObjectKey != pngKey || result.Version.IconMediaType != "image/png" {
		t.Fatalf("recorded %q/%q, want %q/image/png",
			result.Version.IconObjectKey, result.Version.IconMediaType, pngKey)
	}
	if stored := fixture.objects.object(t, pngKey); !bytes.Equal(stored.body, png) {
		t.Errorf("the stored icon is not the archive's icon.png")
	}

	both := openPublish(t, "publish_icon_svg_refused")
	svgFiles := append(packageFiles(t, manifest), archiveEntry{name: "icon.svg", body: []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)})
	_, err = both.publish(tarGz(t, svgFiles), "any")
	if !errors.Is(err, ErrArchiveRefused) {
		t.Fatalf("publishing an archive with icon.svg returned %v, want ErrArchiveRefused", err)
	}
	if !strings.Contains(err.Error(), "SVG icons are not accepted") {
		t.Errorf("error = %q, want it to explain why SVG icons are refused", err.Error())
	}
}

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

func TestPublishRefusesAnArchiveOverTheByteCap(t *testing.T) {
	fixture := openPublish(t, "publish_too_big")
	// The cap is a field rather than a constant precisely so this needs no 256 MiB fixture.
	fixture.publications.MaxArchiveBytes = 64
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))
	if int64(len(archive)) <= fixture.publications.MaxArchiveBytes {
		t.Fatalf("the fixture archive is %d bytes, which is not over the cap", len(archive))
	}

	_, err := fixture.publish(archive, "any")

	if !errors.Is(err, ErrArchiveTooLarge) {
		t.Fatalf("refusal is not ErrArchiveTooLarge: %v", err)
	}
	fixture.assertNothingStored(t)
}

// The unpacked size is a separate bound from the uploaded size: a gzip of zeroes is small.
func TestPublishRefusesAnArchiveThatUnpacksPastTheCap(t *testing.T) {
	fixture := openPublish(t, "publish_unpack_cap")
	fixture.publications.MaxUnpackedBytes = 64
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

	_, err := fixture.publish(archive, "any")

	assertRefused(t, err, "64 bytes")
	fixture.assertNothingStored(t)
}

// The bound is on what the decompressor *produces*, not only on the bodies it hands back: an
// archive of nothing but tar headers expands without limit while the per-entry accounting stays at
// zero, and every header becomes a map key. Ten empty files carry no bytes at all and 5 KiB of
// framing, so a 64-byte cap must refuse them -- and must refuse them *as a cap*, since an archive
// with no manifest would be refused for that instead.
func TestPublishRefusesAnArchiveWhoseFramingAloneBlowsTheCap(t *testing.T) {
	fixture := openPublish(t, "publish_framing_cap")
	fixture.publications.MaxUnpackedBytes = 64
	empty := make([]archiveEntry, 10)
	for i := range empty {
		empty[i] = archiveEntry{name: fmt.Sprintf("empty-%d", i)}
	}

	_, err := fixture.publish(tarGz(t, empty), "any")

	assertRefused(t, err, "64 bytes")
	fixture.assertNothingStored(t)
}

func TestPublishRefusesAnEntryThatCouldLandOutsideThePackage(t *testing.T) {
	// The Rust twin's list (crates/cadred/src/plugins/unpack.rs): `..`, an absolute name, a drive
	// prefix, and a backslash -- which is a separator on Windows and an ordinary character on Unix,
	// so an archive carrying one means two different trees on two platforms.
	for _, name := range []string{"../escape", "nested/../../escape", "/abs", `C:\abs`, `sub\escape`} {
		t.Run(name, func(t *testing.T) {
			manifest := manifestJSON(t, manifestFields())
			hostile := append(packageFiles(t, manifest), archiveEntry{name: name, body: []byte("owned")})

			tarFixture := openPublish(t, "publish_traversal_tar")
			_, err := tarFixture.publish(tarGz(t, hostile), "any")
			assertRefused(t, err, name)
			tarFixture.assertNothingStored(t)

			zipFixture := openPublish(t, "publish_traversal_zip")
			_, err = zipFixture.publish(zipOf(t, hostile), "any")
			assertRefused(t, err, name)
			zipFixture.assertNothingStored(t)
		})
	}
}

func TestPublishRefusesALinkEntry(t *testing.T) {
	manifest := manifestJSON(t, manifestFields())
	files := packageFiles(t, manifest)

	for _, kind := range []struct {
		flag  byte
		named string
	}{{tar.TypeSymlink, "symlink"}, {tar.TypeLink, "hard link"}, {tar.TypeFifo, "FIFO"}} {
		t.Run(kind.named, func(t *testing.T) {
			fixture := openPublish(t, "publish_tar_link")
			hostile := append(files, archiveEntry{
				name: "shortcut", kind: kind.flag, link: "manifest.json",
			})

			_, err := fixture.publish(tarGz(t, hostile), "any")

			assertRefused(t, err, "shortcut", kind.named)
			fixture.assertNothingStored(t)
		})
	}

	t.Run("zip symlink", func(t *testing.T) {
		fixture := openPublish(t, "publish_zip_link")
		hostile := append(files, archiveEntry{name: "shortcut", symlink: true, link: "manifest.json"})

		_, err := fixture.publish(zipOf(t, hostile), "any")

		assertRefused(t, err, "shortcut", "symlink")
		fixture.assertNothingStored(t)
	})
}

// `?platform=` is the third component of an object key, and it is the only component that does not
// arrive already validated -- the id and the version are proved equal to a manifest the emitted
// schema accepted. A platform outside `PluginPlatform`'s vocabulary is refused here rather than
// left to whichever route happens to check it.
func TestPublishRefusesAPlatformOutsideTheVocabulary(t *testing.T) {
	for _, platform := range []string{"", "../../etc", "linux-x64/../..", "solaris-sparc"} {
		t.Run(platform, func(t *testing.T) {
			fixture := openPublish(t, "publish_platform")
			archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

			_, err := fixture.publish(archive, platform)

			assertRefused(t, err, "platform")
			fixture.assertNothingStored(t)
		})
	}
}

// A version wider than version_sort can order is refused as a *refusal*, not as a 500.
//
// `PluginVersion`'s grammar has no digit-width bound, so the route admits `10000000000.0.0` and
// `1.0.0-12345678901`; versionSort then refuses them past componentDigits. Before the check in
// Publish that arrived from InsertVersion as a plain error, which routes.go's default branch turns
// into `500 internal error`. The assertion that matters is `errors.Is(err, ErrArchiveRefused)`
// inside assertRefused: without the check in Publish this test fails there, on the very same
// refusal text.
func TestPublishRefusesAVersionItCannotOrder(t *testing.T) {
	for _, version := range []string{"10000000000.0.0", "1.0.0-12345678901"} {
		t.Run(version, func(t *testing.T) {
			// Well formed, under 64 characters, and accepted by the route's own validator -- which
			// is what makes a 500 the wrong answer.
			if !validPluginVersion(version) {
				t.Fatalf("the fixture version %q is not one the route admits, so it proves nothing", version)
			}
			fixture := openPublish(t, "publish_wide_version")
			fields := manifestFields()
			fields["version"] = version
			archive := tarGz(t, packageFiles(t, manifestJSON(t, fields)))

			_, err := fixture.publications.Publish(fixture.ctx, PublishRequest{
				PluginID: testPluginID, Version: version, Platform: "any",
				PublishedBy: testUser, Archive: bytes.NewReader(archive), ownerUserID: testUser,
			})

			assertRefused(t, err, version, "order")
			fixture.assertNothingStored(t)
		})
	}
}

// A publish that stored its bytes and then failed cleans up even when the request is already gone.
//
// This is the one way "a refused publish stores nothing" could be false. `discard` used to delete
// on the request's own context, so a client that disconnected between the object PUT and the row
// insert left the archive in the bucket at a key no row points at -- and the delete that should
// have removed it returned `context.Canceled` without issuing anything.
func TestDiscardRemovesObjectsEvenWhenTheRequestIsAlreadyCancelled(t *testing.T) {
	fixture := openPublish(t, "publish_discard_cancelled")
	const key = "plugins/cadre.hello/1.2.3/any.tgz"
	if err := fixture.objects.Put(fixture.ctx, key, []byte("archive"), "application/gzip"); err != nil {
		t.Fatalf("staging the object: %v", err)
	}
	gone, cancel := context.WithCancel(fixture.ctx)
	cancel()

	cause := fixture.publications.discard(gone, []string{key}, errors.New("the row insert failed"))

	if keys := fixture.objects.keys(); len(keys) != 0 {
		t.Errorf("the orphan was left in the bucket: %v", keys)
	}
	if got := fixture.objects.deletes; len(got) != 1 || got[0] != key {
		t.Errorf("deletes = %v, want exactly [%q]", got, key)
	}
	// The cause is returned unchanged: cleanup succeeding must not hide why the publish failed.
	if cause == nil || !strings.Contains(cause.Error(), "the row insert failed") {
		t.Errorf("discard lost the cause: %v", cause)
	}
}

// An archive may not declare more members than MaxArchiveEntries, in either format.
//
// Neither byte cap reaches this: the entries are empty, so nothing expands and nothing is
// uploaded past the 256 MiB request bound. What it costs is per-entry bookkeeping -- for a zip,
// `zip.NewReader` builds a `zip.File` for every central-directory record before a single entry is
// decompressed.
func TestPublishRefusesAnArchiveDeclaringTooManyEntries(t *testing.T) {
	// A *complete* package plus filler, so the entry count is the only thing wrong with it: with
	// the cap removed this archive is refused for nothing at all, and the test fails on the
	// absence of a refusal rather than on some other one arriving first.
	entries := packageFiles(t, manifestJSON(t, manifestFields()))
	for i := 0; i <= MaxArchiveEntries; i++ {
		entries = append(entries, archiveEntry{name: fmt.Sprintf("filler/%d", i)})
	}
	for _, format := range []struct {
		name  string
		build func(*testing.T, []archiveEntry) []byte
	}{{"tar.gz", tarGz}, {"zip", zipOf}} {
		t.Run(format.name, func(t *testing.T) {
			fixture := openPublish(t, "publish_entry_count")

			_, err := fixture.publish(format.build(t, entries), "any")

			assertRefused(t, err, "entries")
			fixture.assertNothingStored(t)
		})
	}
}

// An object store's error document is the peer's text, so a presigned URL it quotes back is
// redacted before it reaches a log.
func TestAnObjectStoreErrorDocumentLosesItsSigningParameters(t *testing.T) {
	const document = `<Error><Code>AuthorizationQueryParametersError</Code><Resource>` +
		`/cadre-plugins/plugins/cadre.hello/1.2.3/any.tgz?X-Amz-Credential=AKIAEXAMPLE%2F20260909` +
		`%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=deadbeefcafe&X-Amz-Expires=300` +
		`</Resource></Error>`

	got := withoutSigningParameters(document)

	for _, secret := range []string{"AKIAEXAMPLE", "deadbeefcafe"} {
		if strings.Contains(got, secret) {
			t.Errorf("the redacted document still carries %q: %s", secret, got)
		}
	}
	// The diagnostic survives: the code, the key and the non-credential parameters are what an
	// operator reads this line for.
	for _, keep := range []string{"AuthorizationQueryParametersError", "any.tgz", "X-Amz-Expires=300"} {
		if !strings.Contains(got, keep) {
			t.Errorf("the redaction removed %q, which is diagnostic and not a secret: %s", keep, got)
		}
	}
}

func TestPublishRefusesBytesThatAreNeitherFormat(t *testing.T) {
	fixture := openPublish(t, "publish_not_an_archive")

	_, err := fixture.publish([]byte("BZh9 this is not a package"), "any")

	assertRefused(t, err, "gzip")
	fixture.assertNothingStored(t)
}

func TestPublishRefusesAnArchiveWithNoManifest(t *testing.T) {
	fixture := openPublish(t, "publish_no_manifest")
	files := withoutEntries(t, packageFiles(t, manifestJSON(t, manifestFields())), "manifest.json")

	_, err := fixture.publish(tarGz(t, files), "any")

	assertRefused(t, err, "manifest.json")
	fixture.assertNothingStored(t)
}

func TestPublishRefusesAManifestTheSchemaRejects(t *testing.T) {
	fixture := openPublish(t, "publish_bad_manifest")
	fields := manifestFields()
	// A runtime no CADRE knows: the enum is closed, so the emitted schema refuses it and names
	// the path -- which is the field a publisher has to fix.
	fields["contributions"].([]any)[1].(map[string]any)["runtime"] = "wasm"
	archive := tarGz(t, packageFiles(t, manifestJSON(t, fields)))

	_, err := fixture.publish(archive, "any")

	assertRefused(t, err, "/contributions/1/runtime")
	var refusal *ManifestError
	if !errors.As(err, &refusal) {
		t.Errorf("the refusal does not carry a *ManifestError, so a route cannot name the field: %v", err)
	}
	fixture.assertNothingStored(t)
}

func TestPublishRefusesAManifestThatDisagreesWithTheRoute(t *testing.T) {
	t.Run("id", func(t *testing.T) {
		fixture := openPublish(t, "publish_id_mismatch")
		fields := manifestFields()
		fields["id"] = "cadre.goodbye"
		archive := tarGz(t, packageFiles(t, manifestJSON(t, fields)))

		_, err := fixture.publish(archive, "any")

		assertRefused(t, err, "cadre.goodbye", testPluginID)
		fixture.assertNothingStored(t)
	})

	t.Run("version", func(t *testing.T) {
		fixture := openPublish(t, "publish_version_mismatch")
		fields := manifestFields()
		fields["version"] = "9.9.9"
		archive := tarGz(t, packageFiles(t, manifestJSON(t, fields)))

		_, err := fixture.publish(archive, "any")

		assertRefused(t, err, "9.9.9", testVersion)
		fixture.assertNothingStored(t)
	})
}

func TestPublishRefusesAFileTheManifestNamesAndTheArchiveLacks(t *testing.T) {
	for _, missing := range []string{frameEntry, serviceEntry, sectionEntry, viewEntry} {
		t.Run(missing, func(t *testing.T) {
			fixture := openPublish(t, "publish_missing_file")
			manifest := manifestJSON(t, manifestFields())
			var kept []archiveEntry
			for _, entry := range packageFiles(t, manifest) {
				if entry.name != missing {
					kept = append(kept, entry)
				}
			}

			_, err := fixture.publish(tarGz(t, kept), "any")

			assertRefused(t, err, missing, "missing from the package")
			fixture.assertNothingStored(t)
		})
	}
}

// The daemon's load-time rule, applied here so the registry cannot serve a package no CADRE can
// load (crates/cadred/src/plugins/packages.rs::validate_package).
func TestPublishRefusesANodeServiceWithNoEntry(t *testing.T) {
	fixture := openPublish(t, "publish_service_no_entry")
	fields := manifestFields()
	service := fields["contributions"].([]any)[1].(map[string]any)
	delete(service, "entry")
	files := []archiveEntry{}
	for _, entry := range packageFiles(t, manifestJSON(t, fields)) {
		if entry.name != serviceEntry {
			files = append(files, entry)
		}
	}

	_, err := fixture.publish(tarGz(t, files), "any")

	assertRefused(t, err, "a node service must name its entry under service/")
	fixture.assertNothingStored(t)
}

func TestPublishRefusesASecondArchiveForTheSamePlatform(t *testing.T) {
	fixture := openPublish(t, "publish_duplicate")
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))
	if _, err := fixture.publish(archive, "any"); err != nil {
		t.Fatalf("the first publish: %v", err)
	}
	before := fixture.objects.keys()

	_, err := fixture.publish(archive, "any")

	if !errors.Is(err, ErrVersionExists) {
		t.Fatalf("a re-publish is not ErrVersionExists: %v", err)
	}
	// Nothing new stored, and nothing overwritten either -- the first publish's objects and rows
	// are exactly as they were.
	if after := fixture.objects.keys(); len(after) != len(before) {
		t.Errorf("objects %v after the refusal, %v before", after, before)
	}
	if len(fixture.objects.deletes) != 0 {
		t.Errorf("a refused re-publish deleted %v", fixture.objects.deletes)
	}
	if rows := fixture.count(t, "plugin_asset", ""); rows != 1 {
		t.Errorf("%d asset rows, want the first publish's 1", rows)
	}
}

// The obligation InsertVersion's doc hands to this path: the store holds a manifest as opaque
// JSONB and can only compare bytes, so a second platform whose manifest disagrees with the first
// has to be refused here, where a parsed manifest exists.
func TestPublishRefusesASecondPlatformWhoseManifestDisagrees(t *testing.T) {
	fixture := openPublish(t, "publish_manifest_disagrees")
	first := manifestFields()
	if _, err := fixture.publish(tarGz(t, packageFiles(t, manifestJSON(t, first))), "linux-x64"); err != nil {
		t.Fatalf("the first publish: %v", err)
	}
	before := fixture.objects.keys()

	second := manifestFields()
	second["description"] = "A package that says something else"
	_, err := fixture.publish(tarGz(t, packageFiles(t, manifestJSON(t, second))), "darwin-arm64")

	assertRefused(t, err, "manifest")
	if after := fixture.objects.keys(); len(after) != len(before) {
		t.Errorf("the refused second platform left %v, want %v", after, before)
	}
	if rows := fixture.count(t, "plugin_asset", ""); rows != 1 {
		t.Errorf("%d asset rows, want only the first platform's 1", rows)
	}
}

// ...and the other half of that obligation: byte equality would refuse a legitimate rebuild whose
// JSON merely came out in a different order, so the comparison is of *parsed* manifests.
func TestPublishAcceptsASecondPlatformWhoseManifestIsMerelyReserialised(t *testing.T) {
	fixture := openPublish(t, "publish_manifest_reserialised")
	manifest := manifestJSON(t, manifestFields())
	if _, err := fixture.publish(tarGz(t, packageFiles(t, manifest)), "linux-x64"); err != nil {
		t.Fatalf("the first publish: %v", err)
	}

	reordered := reorderTopLevel(t, manifest)
	result, err := fixture.publish(tarGz(t, packageFiles(t, reordered)), "darwin-arm64")
	if err != nil {
		t.Fatalf("a re-serialised manifest was refused: %v", err)
	}

	if result.Asset.ObjectKey != archiveKey("darwin-arm64") {
		t.Errorf("object key %q, want the second platform's", result.Asset.ObjectKey)
	}
	if rows := fixture.count(t, "plugin_asset", ""); rows != 2 {
		t.Errorf("%d asset rows, want one per platform", rows)
	}
	if rows := fixture.count(t, "plugin_version", ""); rows != 1 {
		t.Errorf("%d version rows, want one per version", rows)
	}
	// The stored manifest is still the first publish's bytes: a version is immutable, and the
	// second archive's copy is proved equivalent rather than written over it.
	stored, err := fixture.store.FindVersion(fixture.ctx, testPluginID, testVersion)
	if err != nil {
		t.Fatalf("FindVersion: %v", err)
	}
	var storedFields, firstFields map[string]any
	if err := json.Unmarshal(stored.Manifest, &storedFields); err != nil {
		t.Fatalf("the stored manifest is not JSON: %v", err)
	}
	if err := json.Unmarshal(manifest, &firstFields); err != nil {
		t.Fatalf("the fixture manifest is not JSON: %v", err)
	}
	if fmt.Sprint(storedFields) != fmt.Sprint(firstFields) {
		t.Errorf("the stored manifest changed under the second platform")
	}
}

// ---------------------------------------------------------------------------------------------
// The two failure directions of store-then-row
// ---------------------------------------------------------------------------------------------

// A row with no object is a download that 500s.
func TestPublishWritesNoRowWhenTheObjectStoreRefuses(t *testing.T) {
	fixture := openPublish(t, "publish_put_fails")
	fixture.objects.putErr = errors.New("the object store is unreachable")
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

	_, err := fixture.publish(archive, "any")

	if err == nil {
		t.Fatalf("a failed object write reported success")
	}
	if errors.Is(err, ErrArchiveRefused) {
		t.Errorf("the object store failing is not the publisher's fault: %v", err)
	}
	fixture.assertNothingStored(t)
	// The deletion is attempted even though the write reported failure: an error from an object
	// store does not mean the object is absent, and a delete of a key that was never written is a
	// no-op. Not attempting it is how the one leak nothing can find gets created.
	if len(fixture.objects.deletes) != 1 || fixture.objects.deletes[0] != archiveKey("any") {
		t.Errorf("deleted %v, want the key whose write failed", fixture.objects.deletes)
	}
}

// ...and an object with no row is a slow leak nobody notices.
func TestPublishDeletesTheObjectWhenTheRowInsertFails(t *testing.T) {
	fixture := openPublish(t, "publish_row_fails")
	// The row insert is made to fail from underneath, because nothing a caller can send makes it:
	// every value written has already been validated by the time the object is stored. Dropping
	// the asset table leaves UpsertPlugin working and InsertVersion failing, which is exactly the
	// window an orphaned object lives in.
	if _, err := fixture.database.Writer.ExecContext(fixture.ctx, `DROP TABLE plugin_asset`); err != nil {
		t.Fatalf("dropping plugin_asset: %v", err)
	}
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

	_, err := fixture.publish(archive, "any")

	if err == nil {
		t.Fatalf("a failed row insert reported success")
	}
	if keys := fixture.objects.keys(); len(keys) != 0 {
		t.Errorf("the object store still holds %v, so the archive was orphaned", keys)
	}
	// Both objects: the archive and the icon that was written beside it.
	if len(fixture.objects.deletes) != 2 {
		t.Errorf("deleted %v, want the archive and the icon", fixture.objects.deletes)
	}
	if rows := fixture.count(t, "plugin_version", ""); rows != 0 {
		t.Errorf("%d version rows, want none", rows)
	}
}

// The other half of that failure, and the one this path deliberately does *not* undo: the parent
// plugin row is written before the version, so it survives. What must be true is that it is
// invisible -- a catalog row whose *Get* button has nothing to install is the failure that would
// matter, and Search requires a non-yanked version carrying an asset. Asserted rather than argued,
// because an independent review pass was right that the test above would pass either way.
func TestPublishLeavesNoCatalogRowWhenTheVersionInsertFails(t *testing.T) {
	fixture := openPublish(t, "publish_row_fails_catalog")
	if _, err := fixture.database.Writer.ExecContext(fixture.ctx, `DROP TABLE plugin_asset`); err != nil {
		t.Fatalf("dropping plugin_asset: %v", err)
	}
	archive := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

	if _, err := fixture.publish(archive, "any"); err == nil {
		t.Fatalf("a failed row insert reported success")
	}

	if rows := fixture.count(t, "plugin", ""); rows != 0 {
		t.Errorf("%d plugin rows; the failed release left a parent row", rows)
	}
	// Restore the table so Search can confirm the catalog stayed unchanged.
	if _, err := fixture.database.Writer.ExecContext(fixture.ctx,
		`CREATE TABLE plugin_asset (plugin_id TEXT NOT NULL, version TEXT NOT NULL,
		   platform TEXT NOT NULL, object_key TEXT NOT NULL, sha256 TEXT NOT NULL,
		   size_bytes BIGINT NOT NULL, PRIMARY KEY (plugin_id, version, platform))`); err != nil {
		t.Fatalf("restoring plugin_asset: %v", err)
	}
	page, err := fixture.store.Search(fixture.ctx, SearchQuery{})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(page.Plugins) != 0 {
		t.Errorf("the catalog offers %v, and none of them has a version to install",
			pluginIDs(page.Plugins))
	}
}

type cancelAfterPut struct {
	*fakeObjectStore
	cancel context.CancelFunc
}

func (s cancelAfterPut) Put(ctx context.Context, key string, body []byte, contentType string) error {
	err := s.fakeObjectStore.Put(ctx, key, body, contentType)
	s.cancel()
	return err
}

func TestPublishCannotCommitAfterLosingItsTransaction(t *testing.T) {
	fixture := openPublish(t, "publish_transaction_lost")
	ctx, cancel := context.WithCancel(fixture.ctx)
	defer cancel()
	publications := NewPublications(fixture.store, cancelAfterPut{
		fakeObjectStore: fixture.objects,
		cancel:          cancel,
	})
	files := packageFiles(t, manifestJSON(t, manifestFields()))
	archive := tarGz(t, files)
	_, err := publications.Publish(ctx, PublishRequest{
		PluginID: testPluginID, Version: testVersion, Platform: "any",
		PublishedBy: testUser, Archive: bytes.NewReader(archive), ownerUserID: testUser,
	})
	if err == nil {
		t.Fatal("publish committed after its transaction was canceled")
	}
	fixture.assertNothingStored(t)
}

// A publish that loses a race for the same (id, version, platform) must not delete the object the
// winner's row names: the version is immutable, so nothing could ever replace it and every download
// of that release would 404 forever.
//
// The race itself is not reproducible in a test -- it lives between the pre-check and the insert --
// so what is pinned is the decision that governs it.
func TestALostRaceDoesNotDeleteTheWinnersObject(t *testing.T) {
	if discardable(fmt.Errorf("%w: cadre.hello@1.2.3 for any", ErrVersionExists)) {
		t.Errorf("an ErrVersionExists publish would delete the surviving row's object")
	}
	if !discardable(errors.New("the database is unreachable")) {
		t.Errorf("a publish that failed for any other reason must clean up after itself")
	}
}

// ---------------------------------------------------------------------------------------------
// The S3 adapter, against a live object store
// ---------------------------------------------------------------------------------------------

// Everything above runs against the fake, which proves the publish path and proves nothing at all
// about the signer -- a presign-and-send write is only correct if a real object store accepts the
// signature, and checking that against a second implementation of SigV4 written here would prove
// less than nothing.
//
// So this is the relay's TestPresignedURLsRoundTripThroughRealObjectStorage, for the one method
// this file adds: PUT the bytes at a presigned URL, read them back, delete them. Opt-in behind the
// same environment variable, and it reuses the configured bucket under a prefix of its own rather
// than creating one -- `relay.S3ArchiveStorage` exposes no bucket-level PUT, and §4.1's own bucket
// (`cadre-plugins`) is provisioned by the deploy task, not by this one.
func TestTheS3AdapterWritesThroughToARealObjectStore(t *testing.T) {
	if os.Getenv("CADRE_ARCHIVE_S3_TEST") != "1" {
		t.Skip("CADRE_ARCHIVE_S3_TEST is not 1, so the object-store round trip is skipped. Set it " +
			"with S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY to run it " +
			"against an S3-compatible store (the dev stack's Garage); the objects it writes are under a prefix of its own and are deleted.")
	}
	endpoint := strings.TrimSuffix(envOr("S3_ENDPOINT", "http://127.0.0.1:9000"), "/")
	bucket := envOr("S3_BUCKET", "")
	accessKey := envOr("S3_ACCESS_KEY_ID", "")
	secret := envOr("S3_SECRET_ACCESS_KEY", "")
	if bucket == "" || accessKey == "" || secret == "" {
		t.Skip("S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required for the round trip")
	}

	storage, err := relay.NewS3ArchiveStorage(relay.ArchiveS3Config{
		Endpoint: endpoint, Region: envOr("S3_REGION", "us-east-1"),
		AccessKeyID: accessKey, SecretAccessKey: secret, Bucket: bucket, URLTTLSeconds: 300,
	})
	if err != nil {
		t.Fatalf("NewS3ArchiveStorage: %v", err)
	}
	objects := NewS3ObjectStore(storage)

	suffix := make([]byte, 6)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatalf("cannot name a throwaway object: %v", err)
	}
	key := ".cadre-registry-live-test/" + hex.EncodeToString(suffix) + "/any.tgz"
	body := tarGz(t, packageFiles(t, manifestJSON(t, manifestFields())))

	ctx := context.Background()
	if err := objects.Put(ctx, key, body, "application/gzip"); err != nil {
		t.Fatalf("Put: %v", err)
	}
	t.Cleanup(func() {
		if err := objects.DeleteObject(context.Background(), key); err != nil {
			t.Logf("leaked %s: %v", key, err)
		}
	})

	target, err := objects.PresignGet(key)
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	response, err := (&http.Client{Timeout: 30 * time.Second}).Get(target)
	if err != nil {
		t.Fatalf("reading the object back: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	downloaded, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("the object store answered %d: %s", response.StatusCode, downloaded)
	}
	if !bytes.Equal(downloaded, body) {
		t.Fatalf("the round trip returned %d bytes, want the %d written", len(downloaded), len(body))
	}
	if got := response.Header.Get("Content-Type"); got != "application/gzip" {
		t.Errorf("Content-Type came back %q, want application/gzip -- the header is sent unsigned "+
			"and the object store has to have kept it", got)
	}
}

func envOr(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

// ---------------------------------------------------------------------------------------------
// The unpacker, compared with its Rust twin
// ---------------------------------------------------------------------------------------------

// detectArchive reads the bytes, never a name -- the same rule ArchiveKind::detect states, minus
// the extension fallback, which this side has no filename to consult.
func TestDetectArchiveReadsTheBytes(t *testing.T) {
	for _, c := range []struct {
		head []byte
		want archiveKind
		ok   bool
	}{
		{[]byte{0x1f, 0x8b, 0x08, 0x00}, archiveTarGz, true},
		{[]byte("PK\x03\x04"), archiveZip, true},
		{[]byte("BZh9"), 0, false},
		{[]byte{}, 0, false},
		{[]byte{0x1f}, 0, false},
	} {
		kind, ok := detectArchive(c.head)
		if ok != c.ok || (ok && kind != c.want) {
			t.Errorf("detectArchive(%q) = %v,%v; want %v,%v", c.head, kind, ok, c.want, c.ok)
		}
	}
}

func TestUnpackInMemoryDropsCurrentDirectoryPrefixesAndDirectories(t *testing.T) {
	// `./x` is how GNU tar spells a name in the archive root; the Rust twin drops the prefix and
	// keeps unpacking, so this one must too.
	entries := []archiveEntry{
		{name: "./manifest.json", body: []byte("{}")},
		{name: "frame/", kind: tar.TypeDir},
		{name: "./frame/a.html", body: []byte("a")},
	}

	files, err := unpackInMemory(tarGz(t, entries), archiveTarGz, 1<<20)
	if err != nil {
		t.Fatalf("unpackInMemory: %v", err)
	}

	if len(files) != 2 {
		t.Fatalf("unpacked %d files, want 2: %v", len(files), sortedNames(files))
	}
	if string(files["manifest.json"]) != "{}" || string(files["frame/a.html"]) != "a" {
		t.Errorf("unpacked %v", sortedNames(files))
	}
}

// A bare `./` member -- which `tar -c .` emits as its first entry -- is refused, and refused
// **because the daemon's unpacker refuses it**: `unpack.rs::inside` returns None for a name with no
// ordinary component and the caller turns that into the same "may not name a path outside" refusal.
// Kept identical rather than relaxed on one side: an archive this registry accepted and the daemon
// would not unpack is a package nobody could install, which is a worse failure than an unhelpful
// message. If it is ever relaxed it must be relaxed in both languages, and this case is the place
// that says so.
func TestUnpackInMemoryRefusesARootEntryExactlyAsTheDaemonDoes(t *testing.T) {
	entries := []archiveEntry{{name: "./", kind: tar.TypeDir}, {name: "./manifest.json", body: []byte("{}")}}

	_, err := unpackInMemory(tarGz(t, entries), archiveTarGz, 1<<20)

	assertRefused(t, err, "may not name a path outside")
}

func sortedNames(files map[string][]byte) []string {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// checkNamedFiles, without a database.
//
// The publish flow's own coverage of this rule needs Postgres (`openPublish`), so it skips wherever
// DATABASE_URL is unset -- which is exactly the machine a publisher-facing refusal is least likely
// to be checked on. The function is a pure function of a manifest and a file map, so holding it
// here costs nothing and runs everywhere. It is the registry's mirror of the daemon's
// `validate_package`: a kind that names a frame document and is not walked here is a package this
// service publishes and no CADRE can load.
func TestCheckNamedFilesHoldsEveryContribKindThatNamesAFrame(t *testing.T) {
	files := map[string][]byte{frameEntry: nil, sectionEntry: nil, viewEntry: nil}
	cases := []struct {
		name string
		// Built by the same helper the rest of this file uses, so the fixture cannot describe a
		// contribution the routes would not.
		contribution []map[string]any
		wantErr      string
	}{
		{
			name:         "an editor's document",
			contribution: []map[string]any{{"kind": "editor", "id": "a", "entry": frameEntry}},
		},
		{
			name:         "a widget's document",
			contribution: []map[string]any{{"kind": "widget", "id": "a", "entry": frameEntry}},
		},
		{
			// The two panel kinds. Each names a `frame/<name>.html` exactly as an editor does, so
			// each is held to it; before this the registry published a package whose section had no
			// document and the daemon then refused to load it.
			name:         "a panel section's document",
			contribution: []map[string]any{{"kind": "panelSection", "id": "a", "panel": "summary", "entry": sectionEntry}},
		},
		{
			name:         "a panel view's document",
			contribution: []map[string]any{{"kind": "panelView", "id": "a", "entry": viewEntry}},
		},
		{
			name:         "a panel section whose document the archive lacks",
			contribution: []map[string]any{{"kind": "panelSection", "id": "a", "panel": "summary", "entry": "frame/absent.html"}},
			wantErr:      "frame/absent.html is missing from the package",
		},
		{
			name:         "a panel view whose document the archive lacks",
			contribution: []map[string]any{{"kind": "panelView", "id": "a", "entry": "frame/absent.html"}},
			wantErr:      "frame/absent.html is missing from the package",
		},
		{
			// A theme names no file, and neither does `icon`. Neither may be asked for one.
			name:         "a theme, which names nothing",
			contribution: []map[string]any{{"kind": "theme", "id": "a"}},
		},
		{
			// The composition rules the daemon applies on load, applied here so the catalog
			// cannot publish a package every daemon refuses.
			name:         "an extension point under the package's own id",
			contribution: []map[string]any{{"kind": "extensionPoint", "id": testPluginID + ".points", "version": "1.0.0", "mode": "collection"}},
		},
		{
			name:         "an extension point under another plugin's id",
			contribution: []map[string]any{{"kind": "extensionPoint", "id": "cadre.git-panel.reviewRequests", "version": "1.0.0", "mode": "collection"}},
			wantErr:      "an extension point must be named under " + testPluginID,
		},
		{
			name: "an extension whose handler is a method of its own service",
			contribution: []map[string]any{
				{"kind": "service", "id": "s", "runtime": "daemon", "methods": []any{map[string]any{"name": "reviews", "access": "read"}}},
				{"kind": "extension", "id": "r", "target": "cadre.git-panel.reviewRequests", "version": "^1.0.0", "handler": "reviews"},
			},
		},
		{
			name:         "an extension whose handler is no method of its service",
			contribution: []map[string]any{{"kind": "extension", "id": "r", "target": "cadre.git-panel.reviewRequests", "version": "^1.0.0", "handler": "reviews"}},
			wantErr:      "handler \"reviews\" is not a method of this package's service",
		},
		{
			name: "an extension whose contract range is not semver",
			contribution: []map[string]any{
				{"kind": "service", "id": "s", "runtime": "daemon", "methods": []any{map[string]any{"name": "reviews", "access": "read"}}},
				{"kind": "extension", "id": "r", "target": "cadre.git-panel.reviewRequests", "version": "soon", "handler": "reviews"},
			},
			wantErr: "is not a semver range",
		},
		{
			name:         "an extension of the package's own point",
			contribution: []map[string]any{{"kind": "extension", "id": "r", "target": testPluginID + ".points", "version": "^1.0.0", "handler": "x"}},
			wantErr:      "cannot extend its own point",
		},
		{
			name: "a third-party agent provider with a daemon session driver",
			contribution: []map[string]any{{"kind": "agentProvider", "id": "p", "version": "^1.0.0", "provider": map[string]any{
				"providerId": testPluginID + ".agent", "label": "A", "productName": "A",
				"drivers":      []any{map[string]any{"id": "d", "kind": "session", "mode": "sdk", "enabled": true}},
				"capabilities": map[string]any{},
			}}},
			wantErr: `third-party session driver "d" must use runtime "native"`,
		},
		{
			name: "a native agent provider whose binary is missing from the archive",
			contribution: []map[string]any{{"kind": "agentProvider", "id": "p", "version": "^1.0.0", "provider": map[string]any{
				"providerId": testPluginID + ".agent", "label": "A", "productName": "A",
				"drivers":      []any{map[string]any{"id": "d", "kind": "session", "mode": "sdk", "enabled": true, "runtime": "native", "entry": "bin/acme-worker"}},
				"capabilities": map[string]any{},
			}}},
			wantErr: "bin/acme-worker is missing from the package",
		},
		{
			name: "a native agent provider whose entry escapes bin/",
			contribution: []map[string]any{{"kind": "agentProvider", "id": "p", "version": "^1.0.0", "provider": map[string]any{
				"providerId": testPluginID + ".agent", "label": "A", "productName": "A",
				"drivers":      []any{map[string]any{"id": "d", "kind": "session", "mode": "sdk", "enabled": true, "runtime": "native", "entry": "../payload"}},
				"capabilities": map[string]any{},
			}}},
			wantErr: `is not a valid path under bin/`,
		},
		{
			name: "a native agent provider claiming a built-in id from another plugin",
			contribution: []map[string]any{{"kind": "agentProvider", "id": "p", "version": "^1.0.0", "provider": map[string]any{
				"providerId": "claude", "label": "Claude", "productName": "Claude",
				"drivers":      []any{},
				"capabilities": map[string]any{},
			}}},
			wantErr: "can only be declared by cadre.claude",
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			manifest, err := readManifest(manifestJSON(t, map[string]any{
				"id": testPluginID, "name": "Hello", "version": testVersion,
				"engines": map[string]any{"cadre": ">=0.2.0"}, "permissions": []any{},
				"contributions": testCase.contribution,
			}))
			if err != nil {
				t.Fatalf("readManifest: %v", err)
			}
			err = checkNamedFiles(manifest, files)
			if testCase.wantErr == "" {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), testCase.wantErr) {
				t.Fatalf("err = %v, want one containing %q", err, testCase.wantErr)
			}
		})
	}
}

func TestSemverRangeMatchesWhatTheDaemonParses(t *testing.T) {
	for _, ok := range []string{"*", "1", "^1.0.0", ">=0.2.0", ">=0.2, <0.4", "~1.2", "1.x", "=1.2.3-beta.1"} {
		if !semverRange.MatchString(ok) {
			t.Errorf("%q refused", ok)
		}
	}
	for _, bad := range []string{"", "soon", ">=01.0", "1.0.0-", ">=1 <2", "latest"} {
		if semverRange.MatchString(bad) {
			t.Errorf("%q admitted", bad)
		}
	}
}
