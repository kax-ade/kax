package config

import (
	"strings"
	"testing"
)

func TestTheMachineQuotaIsReadAndHasNoOffSwitch(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil || cfg.MaxMachinesPerAccount != 0 {
		t.Fatalf("unset quota: %v, %v; want 0 (the route's default)", cfg, err)
	}
	env := minimalEnv()
	env[EnvMaxMachinesPerAccount] = "3"
	if cfg, err := Load(envOf(env)); err != nil || cfg.MaxMachinesPerAccount != 3 {
		t.Fatalf("quota 3: %v, %v", cfg, err)
	}
	for _, bad := range []string{"0", "-1", "lots"} {
		env[EnvMaxMachinesPerAccount] = bad
		if _, err := Load(envOf(env)); err == nil || !strings.Contains(err.Error(), EnvMaxMachinesPerAccount) {
			t.Errorf("%q: %v, want a refusal naming the variable", bad, err)
		}
	}
}
