package registry

// Who may publish, who may yank, and the one property that has to hold under every answer: a
// refusal says nothing about which of the two reasons produced it.
//
// routes_test.go asserts that over HTTP, which is where it matters. These are the same rules one
// layer down, where a case can be written for a combination the routes cannot reach cheaply -- an
// admin who is also the owner, a plugin whose publisher row was deleted, an id with no namespace at
// all.

import (
	"testing"
)

func TestAuthorityLetsAPublishersOwnerPublishUnderIt(t *testing.T) {
	f := openRoutes(t, "registry_auth_owner")
	f.claim(t, "acme", "user_acme")

	for _, c := range []struct {
		userID, pluginID string
		want             bool
		why              string
	}{
		{"user_acme", "acme.widgets", true, "the caller owns the namespace"},
		{"user_mallory", "acme.widgets", false, "somebody else owns the namespace"},
		{"user_acme", "nobody.widgets", false, "the namespace is unclaimed"},
		{"user_acme", "widgets", false, "an id with no namespace has no publisher to own it"},
		{"", "acme.widgets", false, "an empty caller owns nothing"},
	} {
		got, err := f.authority().mayPublish(f.ctx, c.userID, c.pluginID)
		if err != nil {
			t.Fatalf("mayPublish(%q, %q): %v", c.userID, c.pluginID, err)
		}
		if got != c.want {
			t.Errorf("mayPublish(%q, %q) = %v, want %v (%s)", c.userID, c.pluginID, got, c.want, c.why)
		}
	}
}

func TestAuthorityAdmitsAnAdministratorToSomebodyElsesNamespace(t *testing.T) {
	f := openRoutes(t, "registry_auth_admin")
	f.claim(t, "acme", "user_acme")
	f.seedAdmin(t, "user_admin", true)
	f.seedAdmin(t, "user_plain", false)

	for _, c := range []struct {
		userID string
		want   bool
		why    string
	}{
		{"user_acme", true, "the owner"},
		{"user_admin", true, `public."User"."isAdmin" is true`},
		{"user_plain", false, "a signed-in stranger"},
		{"user_deleted", false, "an account with no row grants nothing, and is not an error"},
	} {
		got, err := f.authority().mayAdminister(f.ctx, c.userID, "acme.widgets")
		if err != nil {
			t.Fatalf("mayAdminister(%q): %v", c.userID, err)
		}
		if got != c.want {
			t.Errorf("mayAdminister(%q) = %v, want %v (%s)", c.userID, got, c.want, c.why)
		}
	}
}

// The grammar the path values are held to, before either reaches a query or an object key.
func TestThePathGrammarsMatchTheProtocols(t *testing.T) {
	for _, c := range []struct {
		value string
		want  bool
	}{
		{"cadre.asset-studio", true},
		{"hello-frame", true},
		{"a", true},
		{"acme.widgets", true},
		{"ACME.widgets", false},
		{"acme.widgets/../etc", false},
		{"acme/widgets", false},
		{"acme..widgets", false},
		{"-acme.widgets", false},
		{"acme.widgets.extra", false},
		{"", false},
		{"acme." + longName(64), true},
		{"acme." + longName(65), false},
	} {
		if got := validPluginID(c.value); got != c.want {
			t.Errorf("validPluginID(%q) = %v, want %v", c.value, got, c.want)
		}
	}

	for _, c := range []struct {
		value string
		want  bool
	}{
		{"1.0.0", true},
		{"0.0.0", true},
		{"1.0.10", true},
		{"1.0.0-rc.1", true},
		{"1.0.0-0a", true},
		{"01.0.0", false},
		{"1.0.0-", false},
		{"1.0.0+build.7", false},
		{"1.0", false},
		{"", false},
		{"../../etc", false},
	} {
		if got := validPluginVersion(c.value); got != c.want {
			t.Errorf("validPluginVersion(%q) = %v, want %v", c.value, got, c.want)
		}
	}

	for _, c := range []struct {
		value string
		want  bool
	}{
		{"any", true},
		{"linux-x64", true},
		{"darwin-arm64", true},
		{"win32-x64", true},
		{"", false},
		{"linux", false},
		{"../etc", false},
	} {
		if got := pluginPlatform.MatchString(c.value); got != c.want {
			t.Errorf("pluginPlatform(%q) = %v, want %v", c.value, got, c.want)
		}
	}

	for _, c := range []struct {
		value string
		want  bool
	}{
		{"acme", true},
		{"a", true},
		{"acme-co", true},
		{"ACME", false},
		{"acme.widgets", false},
		{"-acme", false},
		{"", false},
		{longName(65), false},
	} {
		if got := validPublisherName(c.value); got != c.want {
			t.Errorf("validPublisherName(%q) = %v, want %v", c.value, got, c.want)
		}
	}
}

func longName(n int) string {
	name := make([]byte, n)
	for i := range name {
		name[i] = 'a'
	}
	return string(name)
}
