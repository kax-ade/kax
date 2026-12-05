//! Declarative profile composition (`cadre.profile.toml` + `profile.patch.toml`).
//!
//! Inspired by DeepSeek Harness's `cordis.yml` profiles and `--patch` overlays: product modes
//! (`minimal`, `dev`, `game-studio`, `gear-zero`) are pure plugin assembly presets, never
//! conditional branches inside the microkernel.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Built-in named profiles shipped with CADRE.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BuiltinProfile {
    /// Smallest usable machine: core UI summary + enabled agent providers only.
    Minimal,
    /// Standard developer workstation: `minimal` + Git + GitHub.
    Dev,
    /// Game & 3D development: `dev` + Godot, Blender/3D Previewer, Asset Studio, Game Build/Export/Preview, Unreal.
    GameStudio,
    /// Full Gear Zero product bundle: `game-studio` + Gear Zero plugins.
    GearZero,
}

impl BuiltinProfile {
    /// Parse a profile name (`minimal`, `dev`, `game-studio`, `gear-zero`).
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "minimal" => Some(Self::Minimal),
            "dev" | "standard" | "default" => Some(Self::Dev),
            "game-studio" | "game_studio" | "gamestudio" => Some(Self::GameStudio),
            "gear-zero" | "gear_zero" | "gearzero" => Some(Self::GearZero),
            _ => None,
        }
    }

    /// Default plugin ids enabled by this built-in profile.
    #[must_use]
    pub fn default_plugins(self) -> Vec<&'static str> {
        let mut out = vec!["cadre.core", "cadre.claude", "cadre.codex", "cadre.gemini"];
        if matches!(self, Self::Minimal) {
            return out;
        }
        out.extend(["cadre.git-panel", "cadre.github"]);
        if matches!(self, Self::Dev) {
            return out;
        }
        out.extend([
            "cadre.3d-previewer",
            "cadre.asset-studio",
            "cadre.game-build",
            "cadre.game-design",
            "cadre.game-export",
            "cadre.game-preview",
            "cadre.godot-play",
            "cadre.ui-studio",
        ]);
        if matches!(self, Self::GameStudio) {
            return out;
        }
        out.extend([
            "cadre.gear-zero-assets",
            "cadre.gear-zero-help",
            "cadre.gear-zero-sync",
        ]);
        out
    }
}

/// Declarative TOML overlay file (`cadre.profile.toml` or `~/.cadre/profile.patch.toml`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfilePatch {
    /// Optional base built-in profile name (`minimal`, `dev`, `game-studio`, `gear-zero`).
    #[serde(default)]
    pub extends: Option<String>,
    /// Plugin ids to enable on top of the base profile.
    #[serde(default)]
    pub enable: Vec<String>,
    /// Plugin ids to disable even if the base profile enables them.
    #[serde(default)]
    pub disable: Vec<String>,
    /// Extra local plugin directories to mount (dev overrides, keyed by plugin id).
    #[serde(default)]
    pub local_plugins: BTreeMap<String, PathBuf>,
}

/// Resolved plugin activation plan produced by layering a base profile and zero or more patches.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedProfile {
    pub name: String,
    pub enabled_plugins: BTreeSet<String>,
    pub local_plugins: BTreeMap<String, PathBuf>,
}

/// Errors parsing a declarative profile TOML file.
#[derive(Debug, thiserror::Error)]
pub enum ProfileError {
    #[error("unknown built-in profile `{0}`")]
    UnknownProfile(String),
    #[error("failed to read profile `{path}`: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("invalid profile TOML: {0}")]
    Toml(#[from] toml::de::Error),
}

impl ResolvedProfile {
    /// Resolve from a base built-in profile plus ordered [`ProfilePatch`] layers.
    ///
    /// # Errors
    ///
    /// Fails if any patch names an unknown `extends` base profile.
    pub fn compose(base: BuiltinProfile, patches: &[ProfilePatch]) -> Result<Self, ProfileError> {
        let mut active_base = base;
        for patch in patches {
            if let Some(extends) = &patch.extends {
                active_base = BuiltinProfile::parse(extends)
                    .ok_or_else(|| ProfileError::UnknownProfile(extends.clone()))?;
            }
        }
        let mut enabled: BTreeSet<String> = active_base
            .default_plugins()
            .into_iter()
            .map(str::to_owned)
            .collect();
        let mut local_plugins = BTreeMap::new();
        for patch in patches {
            for id in &patch.enable {
                enabled.insert(id.clone());
            }
            for id in &patch.disable {
                enabled.remove(id);
            }
            for (id, path) in &patch.local_plugins {
                local_plugins.insert(id.clone(), path.clone());
            }
        }
        Ok(Self {
            name: format!("{active_base:?}").to_ascii_lowercase(),
            enabled_plugins: enabled,
            local_plugins,
        })
    }

    /// Parse one TOML patch file from disk.
    ///
    /// # Errors
    ///
    /// Fails on I/O or TOML parse error.
    pub fn load_patch_file(path: &Path) -> Result<ProfilePatch, ProfileError> {
        let text = std::fs::read_to_string(path).map_err(|source| ProfileError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        Ok(toml::from_str(&text)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composes_builtin_profile_with_toml_patch_overlays() {
        let patch: ProfilePatch = toml::from_str(
            r#"
            extends = "minimal"
            enable = ["cadre.godot-play", "acme.custom"]
            disable = ["cadre.codex"]

            [local_plugins]
            "acme.custom" = "../my-plugins/acme-custom"
            "#,
        )
        .unwrap();
        let resolved = ResolvedProfile::compose(BuiltinProfile::Dev, &[patch]).unwrap();
        assert!(resolved.enabled_plugins.contains("cadre.core"));
        assert!(resolved.enabled_plugins.contains("cadre.claude"));
        assert!(resolved.enabled_plugins.contains("cadre.godot-play"));
        assert!(resolved.enabled_plugins.contains("acme.custom"));
        assert!(!resolved.enabled_plugins.contains("cadre.codex"));
        assert!(!resolved.enabled_plugins.contains("cadre.git-panel"));
        assert_eq!(
            resolved.local_plugins["acme.custom"],
            PathBuf::from("../my-plugins/acme-custom")
        );
    }
}
