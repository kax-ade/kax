package registry

import (
	"strings"
	"testing"
)

func TestLoadConfigReadsTrustedPublishing(t *testing.T) {
	t.Parallel()
	off, err := LoadConfig(envMap(minimal()))
	if err != nil {
		t.Fatal(err)
	}
	if len(off.TrustedPublishers) != 0 || off.OIDCAudience != DefaultOIDCAudience {
		t.Fatalf("unset: publishers %v, audience %q; want off and %q",
			off.TrustedPublishers, off.OIDCAudience, DefaultOIDCAudience)
	}

	env := minimal()
	env[EnvTrustedPublishers] = "cadre=DASHUIBOJI/gear-cadre-plugins/.github/workflows/plugins.yml@refs/heads/main"
	env[EnvOIDCAudience] = "https://relay.example.com"
	on, err := LoadConfig(envMap(env))
	if err != nil {
		t.Fatal(err)
	}
	if len(on.TrustedPublishers) != 1 || on.TrustedPublishers[0].Workflow != ".github/workflows/plugins.yml" ||
		on.OIDCAudience != "https://relay.example.com" {
		t.Fatalf("got %+v, audience %q", on.TrustedPublishers, on.OIDCAudience)
	}
	if line := on.String(); !strings.Contains(line,
		"trusted-publishers=cadre=DASHUIBOJI/gear-cadre-plugins/.github/workflows/plugins.yml@refs/heads/main") {
		t.Errorf("the startup line does not name the grant: %s", line)
	}

	for name, bad := range map[string]map[string]string{
		"a malformed grant":        {EnvTrustedPublishers: "cadre=AlayaGear/x@refs/heads/*"},
		"the user audience reused": {EnvOIDCAudience: DefaultUserAudience},
	} {
		t.Run(name, func(t *testing.T) {
			env := minimal()
			for k, v := range bad {
				env[k] = v
			}
			if _, err := LoadConfig(envMap(env)); err == nil {
				t.Fatal("accepted")
			}
		})
	}
}
