//! `packages/protocol/src/providers.ts`, hand-ported — the built-in **provider descriptors**
//! (Stage 4 of `docs/superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md`).
//!
//! A descriptor is everything CADRE knows about one agent integration: its label, its drivers
//! (Claude's SDK host, its Preview-gated PTY wrapper and its transcript mirror are three drivers of
//! **one** provider), the executable it launches, the endpoint variable it reads, the capabilities
//! the UI and the daemon branch on, and its model aliases. The `binding` module's per-vendor tables
//! (`vendor_modes`, `endpoint_env`, the refusal label, `plan` support) now read this table, and the
//! daemon resolves its default spawn driver and its mirror driver from it rather than from ad-hoc
//! matches.
//!
//! # Why this is hand-written
//!
//! For the reason [`crate::builtin_models`] is: it is a data table, and the zod → JSON Schema →
//! Rust pipeline carries shapes, not rows. The *shape* is generated — [`to_wire`] produces the
//! generated [`ProviderDescriptor`] — and the rows are fenced: the TypeScript table is emitted
//! verbatim as `schema/generated/providers.json`, and `tests/providers_fresh.rs` compares
//! [`descriptor`] for every vendor against those bytes. Editing only this file fails the build;
//! the change belongs in `providers.ts`, then `pnpm --filter @cadre/protocol generate`, then here.
//!
//! # Where a third-party provider plugs in
//!
//! Not here. Built-ins are keyed by the closed [`Vendor`] enum, and that enum stays closed. A
//! Stage 6 provider package describes itself with the same wire [`ProviderDescriptor`] (advertised
//! on `MachineProvider.descriptor`) under a namespaced `providerId`, and its `daemon` driver maps to
//! a supervised worker rather than to a compiled adapter. The daemon-side seam is the driver id:
//! `cadred::adapters::tail_adapter` and `cadre_daemon::registry::default_adapter_id` already resolve
//! *driver ids from a descriptor*, so a registry that also holds dynamic descriptors only has to add
//! entries to the lookup, not new `match` arms.
//!
//! [`to_wire`]: BuiltinProvider::to_wire

use std::collections::BTreeMap;

use crate::generated::{
    ProviderCapabilities, ProviderCliVersion, ProviderDescriptor, ProviderDriver,
    ProviderDriverKind, ProviderDriverRuntime, ProviderExecutableSpec, ProviderModelCatalog,
    SessionMode, Vendor,
};

/// What a driver is for. The wire's open [`ProviderDriverKind`], closed here because a built-in
/// table only ever names kinds this build knows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DriverKind {
    /// Executes a conversation CADRE starts or adopts.
    Session,
    /// Reads a vendor transcript for discovery. Never spawnable.
    Mirror,
}

/// One way a built-in provider runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinDriver {
    /// The adapter id — what `AgentAdapter::id` returns and `session.spawn`'s `adapter` names.
    pub id: &'static str,
    pub kind: DriverKind,
    /// The mode a session driver executes in; `None` for a mirror.
    pub mode: Option<SessionMode>,
    /// `false` for a driver whose code is retained but deliberately not registered (D9's gate).
    pub enabled: bool,
    /// How this driver executes; `None` means `daemon` (legacy compiled-in / mirror).
    pub runtime: Option<ProviderDriverRuntime>,
    /// Relative binary path under `bin/` when `runtime == Some(ProviderDriverRuntime::Native)`.
    pub entry: Option<&'static str>,
}

/// The capability flags a built-in claims. See `ProviderCapabilities` in `providers.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)] // a table of independent yes/no facts, mirrored from TS
pub struct BuiltinCapabilities {
    pub sets_model: bool,
    pub requeries_mcp: bool,
    pub plan_mode: bool,
    /// The vendor routes approvals to a reviewer of its own, so `PermissionMode::Auto` is offerable.
    pub auto_approval: bool,
    pub branching: bool,
    pub fork_needs_same_folder: bool,
    pub rewind_caveat: bool,
    pub reads_settings_file: bool,
    pub app_server_restart: bool,
    pub prompt_enhancement: bool,
}

/// One built-in provider. Mirrors `BuiltinProviderDescriptor` in `providers.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinProvider {
    pub vendor: Vendor,
    /// The UI's name (`Gemini`).
    pub label: &'static str,
    /// The name a refusal sentence spells (`Gemini CLI`).
    pub product_name: &'static str,
    pub experimental: bool,
    pub new_chat: bool,
    pub drivers: &'static [BuiltinDriver],
    /// The command a person types.
    pub command: &'static str,
    /// The `CADRE_*_PATH` override the resolver reads.
    pub env_var: &'static str,
    pub install_url: &'static str,
    pub login_command: &'static str,
    pub endpoint_env: &'static str,
    pub capabilities: BuiltinCapabilities,
    pub model_aliases: &'static [(&'static str, &'static str)],
    pub long_context: &'static [&'static str],
    /// The oldest CLI build supported, where one is recorded.
    pub cli_minimum: Option<&'static str>,
    /// The arguments that make the CLI update itself in place; empty for a vendor with none.
    pub cli_update: &'static [&'static str],
}

const CLAUDE: BuiltinProvider = BuiltinProvider {
    vendor: Vendor::Claude,
    label: "Claude",
    product_name: "Claude",
    experimental: false,
    new_chat: true,
    drivers: &[
        BuiltinDriver {
            id: "claude",
            kind: DriverKind::Session,
            mode: Some(SessionMode::Sdk),
            enabled: true,
            runtime: Some(ProviderDriverRuntime::Native),
            entry: Some("bin/cadre-provider-claude"),
        },
        // D9's Preview gate: retained, not registered. Re-enabling it is this flag (and the
        // registration line in `cadred::adapters`).
        BuiltinDriver {
            id: "claude-pty",
            kind: DriverKind::Session,
            mode: Some(SessionMode::Pty),
            enabled: false,
            runtime: None,
            entry: None,
        },
        BuiltinDriver {
            id: "claude-tail",
            kind: DriverKind::Mirror,
            mode: None,
            enabled: true,
            runtime: None,
            entry: None,
        },
    ],
    command: "claude",
    env_var: "CADRE_CLAUDE_PATH",
    install_url: "https://docs.claude.com/en/docs/claude-code/setup",
    login_command: "claude auth login",
    endpoint_env: "ANTHROPIC_BASE_URL",
    capabilities: BuiltinCapabilities {
        sets_model: true,
        requeries_mcp: false,
        plan_mode: true,
        auto_approval: true,
        branching: true,
        fork_needs_same_folder: true,
        rewind_caveat: true,
        reads_settings_file: true,
        app_server_restart: false,
        prompt_enhancement: true,
    },
    model_aliases: &[],
    long_context: &[],
    cli_minimum: Some("2.1.218"),
    cli_update: &["update"],
};

const CODEX: BuiltinProvider = BuiltinProvider {
    vendor: Vendor::Codex,
    label: "Codex",
    product_name: "Codex",
    experimental: false,
    new_chat: true,
    drivers: &[
        BuiltinDriver {
            id: "codex-app-server",
            kind: DriverKind::Session,
            mode: Some(SessionMode::Sdk),
            enabled: true,
            runtime: Some(ProviderDriverRuntime::Native),
            entry: Some("bin/cadre-provider-codex"),
        },
        BuiltinDriver {
            id: "codex-tail",
            kind: DriverKind::Mirror,
            mode: None,
            enabled: true,
            runtime: None,
            entry: None,
        },
    ],
    command: "codex",
    env_var: "CADRE_CODEX_PATH",
    install_url: "https://github.com/openai/codex",
    login_command: "codex login",
    endpoint_env: "OPENAI_BASE_URL",
    capabilities: BuiltinCapabilities {
        sets_model: false,
        requeries_mcp: true,
        plan_mode: false,
        auto_approval: true,
        branching: true,
        fork_needs_same_folder: false,
        rewind_caveat: false,
        reads_settings_file: true,
        app_server_restart: true,
        prompt_enhancement: true,
    },
    model_aliases: &[],
    long_context: &[],
    cli_minimum: Some("0.173.0"),
    cli_update: &["update"],
};

const GEMINI: BuiltinProvider = BuiltinProvider {
    vendor: Vendor::Gemini,
    label: "Antigravity",
    product_name: "Antigravity CLI",
    experimental: true,
    new_chat: true,
    drivers: &[
        BuiltinDriver {
            id: "gemini-acp",
            kind: DriverKind::Session,
            mode: Some(SessionMode::Acp),
            enabled: true,
            runtime: Some(ProviderDriverRuntime::Native),
            entry: Some("bin/cadre-provider-gemini"),
        },
        BuiltinDriver {
            id: "gemini-tail",
            kind: DriverKind::Mirror,
            mode: None,
            enabled: true,
            runtime: None,
            entry: None,
        },
    ],
    command: "agy",
    env_var: "CADRE_GEMINI_PATH",
    install_url: "https://antigravity.google/docs/getting-started",
    login_command: "agy",
    endpoint_env: "GOOGLE_GEMINI_BASE_URL",
    capabilities: BuiltinCapabilities {
        sets_model: false,
        requeries_mcp: false,
        plan_mode: false,
        auto_approval: false,
        branching: false,
        fork_needs_same_folder: false,
        rewind_caveat: false,
        reads_settings_file: false,
        app_server_restart: false,
        prompt_enhancement: false,
    },
    model_aliases: &[],
    long_context: &[],
    cli_minimum: None,
    cli_update: &["update"],
};

/// The built-in descriptor for `vendor`. Exhaustive, so a new `Vendor` variant does not compile
/// until it has one.
#[must_use]
pub fn descriptor(vendor: Vendor) -> &'static BuiltinProvider {
    match vendor {
        Vendor::Claude => &CLAUDE,
        Vendor::Codex => &CODEX,
        Vendor::Gemini => &GEMINI,
    }
}

/// The built-in vendor a provider id names, or `None` for any id this build has no driver for.
#[must_use]
pub fn builtin_vendor(provider_id: &str) -> Option<Vendor> {
    crate::binding::VENDORS
        .into_iter()
        .find(|vendor| crate::binding::vendor_wire_name(*vendor) == provider_id)
}

impl BuiltinProvider {
    /// The modes this provider's **enabled** session drivers execute in, in driver order.
    #[must_use]
    pub fn modes(&self) -> Vec<SessionMode> {
        self.drivers
            .iter()
            .filter(|d| d.kind == DriverKind::Session && d.enabled)
            .filter_map(|d| d.mode)
            .collect()
    }

    /// The session driver for `mode`, **enabled or not** — "what is that driver called", which a
    /// test double needs even for a gated driver.
    #[must_use]
    pub fn session_driver(&self, mode: SessionMode) -> Option<&'static str> {
        self.drivers
            .iter()
            .find(|d| d.kind == DriverKind::Session && d.mode == Some(mode))
            .map(|d| d.id)
    }

    /// The driver a spawn naming no adapter resolves to: the first enabled session driver.
    ///
    /// # Panics
    ///
    /// Never for a built-in: every one has an enabled session driver, which
    /// `every_provider_has_a_default_driver` asserts.
    #[must_use]
    pub fn default_driver(&self) -> &'static str {
        self.drivers
            .iter()
            .find(|d| d.kind == DriverKind::Session && d.enabled)
            .map(|d| d.id)
            .expect("every built-in provider has an enabled session driver")
    }

    /// The enabled mirror driver, or `None` for a provider that writes no transcript to tail.
    #[must_use]
    pub fn mirror_driver(&self) -> Option<&'static str> {
        self.drivers
            .iter()
            .find(|d| d.kind == DriverKind::Mirror && d.enabled)
            .map(|d| d.id)
    }

    /// The wire form, as a daemon advertises it on `MachineProvider.descriptor`.
    #[must_use]
    pub fn to_wire(&self) -> ProviderDescriptor {
        let c = self.capabilities;
        ProviderDescriptor {
            provider_id: crate::binding::vendor_wire_name(self.vendor).to_owned(),
            label: self.label.to_owned(),
            product_name: self.product_name.to_owned(),
            experimental: Some(self.experimental),
            new_chat: Some(self.new_chat),
            drivers: self
                .drivers
                .iter()
                .map(|d| ProviderDriver {
                    id: d.id.to_owned(),
                    kind: match d.kind {
                        DriverKind::Session => ProviderDriverKind::Session,
                        DriverKind::Mirror => ProviderDriverKind::Mirror,
                    },
                    mode: d
                        .mode
                        .map(|mode| crate::binding::mode_wire_name(mode).to_owned()),
                    enabled: d.enabled,
                    runtime: d.runtime,
                    entry: d.entry.map(str::to_owned),
                })
                .collect(),
            executable: Some(ProviderExecutableSpec {
                command: self.command.to_owned(),
                env_var: self.env_var.to_owned(),
            }),
            install_url: Some(self.install_url.to_owned()),
            login_command: Some(self.login_command.to_owned()),
            endpoint_env: Some(self.endpoint_env.to_owned()),
            capabilities: ProviderCapabilities {
                sets_model: Some(c.sets_model),
                requeries_mcp: Some(c.requeries_mcp),
                plan_mode: Some(c.plan_mode),
                auto_approval: Some(c.auto_approval),
                branching: Some(c.branching),
                fork_needs_same_folder: Some(c.fork_needs_same_folder),
                rewind_caveat: Some(c.rewind_caveat),
                reads_settings_file: Some(c.reads_settings_file),
                app_server_restart: Some(c.app_server_restart),
                prompt_enhancement: Some(c.prompt_enhancement),
            },
            models: Some(ProviderModelCatalog {
                aliases: Some(
                    self.model_aliases
                        .iter()
                        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                        .collect::<BTreeMap<_, _>>(),
                ),
                long_context: Some(self.long_context.iter().map(|s| (*s).to_owned()).collect()),
            }),
            cli_version: self.cli_minimum.map(|minimum| ProviderCliVersion {
                minimum: Some(minimum.to_owned()),
            }),
            cli_update: (!self.cli_update.is_empty())
                .then(|| self.cli_update.iter().map(|s| (*s).to_owned()).collect()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::binding::VENDORS;

    #[test]
    fn every_provider_has_a_default_driver_and_its_id_is_its_vendor() {
        for vendor in VENDORS {
            let d = descriptor(vendor);
            assert_eq!(d.vendor, vendor);
            assert!(!d.default_driver().is_empty());
            assert_eq!(
                d.to_wire().provider_id,
                crate::binding::vendor_wire_name(vendor)
            );
        }
    }

    #[test]
    fn resolves_the_same_driver_ids_the_old_matches_did() {
        assert_eq!(descriptor(Vendor::Claude).default_driver(), "claude");
        assert_eq!(
            descriptor(Vendor::Codex).default_driver(),
            "codex-app-server"
        );
        assert_eq!(descriptor(Vendor::Gemini).default_driver(), "gemini-acp");
        assert_eq!(
            descriptor(Vendor::Claude).mirror_driver(),
            Some("claude-tail")
        );
        assert_eq!(
            descriptor(Vendor::Codex).mirror_driver(),
            Some("codex-tail")
        );
        assert_eq!(
            descriptor(Vendor::Gemini).mirror_driver(),
            Some("gemini-tail")
        );
        assert_eq!(
            descriptor(Vendor::Claude).session_driver(SessionMode::Pty),
            Some("claude-pty")
        );
    }

    #[test]
    fn a_gated_driver_contributes_no_mode() {
        assert_eq!(descriptor(Vendor::Claude).modes(), vec![SessionMode::Sdk]);
        assert_eq!(descriptor(Vendor::Codex).modes(), vec![SessionMode::Sdk]);
        assert_eq!(descriptor(Vendor::Gemini).modes(), vec![SessionMode::Acp]);
    }
}
