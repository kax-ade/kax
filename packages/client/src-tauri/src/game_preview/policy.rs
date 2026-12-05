use serde::{Deserialize, Serialize};
use tauri::Url;

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ControlCommand {
    Pause {
        schema_revision: String,
        paused: bool,
    },
    Rate {
        schema_revision: String,
        rate: u8,
    },
    Start {
        schema_revision: String,
        start_id: String,
        seed: u32,
    },
    Reset {
        schema_revision: String,
        seed: u32,
        clear_runtime_saves: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        save_scope: Option<SaveScope>,
    },
    SetValues {
        schema_revision: String,
        changes: Vec<ValueChange>,
    },
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveScope {
    pub id: String,
    pub revision: String,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ValueChange {
    pub id: String,
    pub value: serde_json::Value,
}
fn control_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}
impl ControlCommand {
    pub fn checked_json(&self) -> Result<serde_json::Value, String> {
        let schema = match self {
            Self::Pause {
                schema_revision, ..
            }
            | Self::Rate {
                schema_revision, ..
            }
            | Self::Start {
                schema_revision, ..
            }
            | Self::Reset {
                schema_revision, ..
            }
            | Self::SetValues {
                schema_revision, ..
            } => schema_revision,
        };
        if !control_id(schema) {
            return Err("Invalid Live schema revision".into());
        }
        match self {
            Self::Rate { rate, .. } if ![1, 2, 4].contains(rate) => {
                return Err("Unsupported simulation rate".into())
            }
            Self::Start { start_id, .. } if !control_id(start_id) => {
                return Err("Invalid named start".into())
            }
            Self::Reset {
                clear_runtime_saves,
                save_scope,
                ..
            } => {
                if *clear_runtime_saves != save_scope.is_some()
                    || save_scope
                        .as_ref()
                        .is_some_and(|scope| !control_id(&scope.id) || !control_id(&scope.revision))
                {
                    return Err("Confirm the exact runtime save scope".into());
                }
            }
            Self::SetValues { changes, .. } => {
                let mut ids = std::collections::HashSet::new();
                if changes.is_empty()
                    || changes.len() > 32
                    || changes.iter().any(|change| {
                        !control_id(&change.id)
                            || !ids.insert(&change.id)
                            || !(change.value.is_boolean()
                                || change
                                    .value
                                    .as_f64()
                                    .is_some_and(|n| n.is_finite() && n.abs() <= 1e9)
                                || change.value.as_str().is_some_and(|s| {
                                    !s.is_empty() && s.len() <= 640 && !s.contains('\0')
                                }))
                    })
                {
                    return Err("Invalid Live value changes".into());
                }
            }
            _ => {}
        }
        serde_json::to_value(self).map_err(|_| "Invalid Live control".into())
    }
}
#[cfg(any(target_os = "macos", windows))]
pub fn controls_script(request: &serde_json::Value) -> String {
    include_str!("controls.js").replace("__CADRE_CONTROL_REQUEST__", &request.to_string())
}
pub fn next_control_sequence(own: &mut u32, last: u64) -> Result<u32, String> {
    let last = u32::try_from(last)
        .ok()
        .filter(|last| *last <= 0x7fff_ffff)
        .ok_or("Invalid Live sequence")?;
    let next = (*own)
        .max(last)
        .checked_add(1)
        .filter(|next| *next <= 0x7fff_ffff)
        .ok_or("Play a fresh run before sending more Live commands")?;
    *own = next;
    Ok(next)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum InputAction {
    Key {
        key: String,
        pressed: bool,
    },
    Pointer {
        phase: PointerPhase,
        x: f64,
        y: f64,
        button: u8,
    },
    Reset {},
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PointerPhase {
    Down,
    Up,
    Move,
}

pub fn input_script(actions: &[InputAction]) -> Result<String, String> {
    if actions.is_empty() || actions.len() > 32 {
        return Err("Game input requires between 1 and 32 actions".into());
    }
    for action in actions {
        match action {
            InputAction::Key { key, .. }
                if !(matches!(
                    key.as_str(),
                    "ArrowUp"
                        | "ArrowDown"
                        | "ArrowLeft"
                        | "ArrowRight"
                        | "Enter"
                        | "Escape"
                        | "Space"
                ) || key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric()) =>
            {
                return Err("Unsupported game key".into())
            }
            InputAction::Pointer { x, y, button, .. }
                if !x.is_finite()
                    || !y.is_finite()
                    || !(0. ..=1.).contains(x)
                    || !(0. ..=1.).contains(y)
                    || *button > 2 =>
            {
                return Err("Invalid normalized game pointer".into())
            }
            _ => {}
        }
    }
    let json = serde_json::to_string(actions).map_err(|_| "Invalid game input")?;
    Ok(include_str!("input.js").replace("__CADRE_ACTIONS__", &json))
}

/// A bounded user-input tape captured by the native preview.  Timestamps are
/// informational: replay preserves event order, but never claims deterministic
/// timing or trusted game state.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum RecordedInput {
    Key {
        at_ms: u32,
        key: String,
        pressed: bool,
    },
    Pointer {
        at_ms: u32,
        phase: PointerPhase,
        x: f64,
        y: f64,
        button: u8,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputRecording {
    pub schema_version: u8,
    pub duration_ms: u32,
    pub complete: bool,
    pub events: Vec<RecordedInput>,
}

impl InputRecording {
    pub fn checked_json(&self) -> Result<serde_json::Value, String> {
        if self.schema_version != 1
            || self.duration_ms > 10_000
            || self.events.is_empty()
            || self.events.len() > 256
        {
            return Err("Invalid input recording bounds".into());
        }
        let mut previous = 0;
        for event in &self.events {
            let at = match event {
                RecordedInput::Key { at_ms, key, .. } => {
                    let supported = matches!(
                        key.as_str(),
                        "ArrowUp"
                            | "ArrowDown"
                            | "ArrowLeft"
                            | "ArrowRight"
                            | "Enter"
                            | "Escape"
                            | "Space"
                    ) || matches!(key.as_bytes(), [key] if key.is_ascii_alphanumeric());
                    if !supported {
                        return Err("Unsupported recorded game key".into());
                    }
                    *at_ms
                }
                RecordedInput::Pointer {
                    at_ms,
                    x,
                    y,
                    button,
                    ..
                } => {
                    if !x.is_finite()
                        || !y.is_finite()
                        || !(0. ..=1.).contains(x)
                        || !(0. ..=1.).contains(y)
                        || *button > 2
                    {
                        return Err("Invalid recorded game pointer".into());
                    }
                    *at_ms
                }
            };
            if at > self.duration_ms || at < previous {
                return Err("Recorded input timestamps are out of order".into());
            }
            previous = at;
        }
        let value = serde_json::to_value(self).map_err(|_| "Invalid input recording")?;
        if serde_json::to_vec(&value)
            .map_err(|_| "Invalid input recording")?
            .len()
            > 64 * 1024
        {
            return Err("Input recording is too large".into());
        }
        Ok(value)
    }
}

pub fn recording_replay_script(recording: &InputRecording) -> Result<String, String> {
    let json = recording.checked_json()?.to_string();
    Ok(include_str!("recording-replay.js").replace("__CADRE_RECORDING__", &json))
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Viewport {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}
impl Viewport {
    pub fn checked(self, width: f64, height: f64) -> Result<Self, String> {
        if ![self.x, self.y, self.width, self.height, width, height]
            .iter()
            .all(|n| n.is_finite() && n.abs() <= 1_000_000.)
            || self.width < 0.
            || self.height < 0.
        {
            return Err("Invalid preview bounds".into());
        }
        let x = self.x.max(0.).min(width.max(0.));
        let y = self.y.max(0.).min(height.max(0.));
        let right = (self.x + self.width).max(x).min(width.max(x));
        let bottom = (self.y + self.height).max(y).min(height.max(y));
        Ok(Self {
            x,
            y,
            width: (right - x).min(2048.),
            height: (bottom - y).min(2048.),
            visible: self.visible && right > x && bottom > y,
        })
    }
}

pub fn frozen_entry(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "Invalid native preview address")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none_or(|port| port == 0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url
            .path()
            .split('/')
            .filter(|part| !part.is_empty())
            .count()
            < 2
    {
        return Err("Invalid native preview address".into());
    }
    Ok(url)
}

pub fn may_navigate(entry: &Url, destination: &Url) -> bool {
    let mut destination = destination.clone();
    destination.set_fragment(None);
    &destination == entry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_control_sequences_cover_own_attempts_and_game_attempts_without_wrap() {
        let mut own = 0;
        assert_eq!(next_control_sequence(&mut own, 8).unwrap(), 9);
        assert_eq!(next_control_sequence(&mut own, 0).unwrap(), 10);
        assert_eq!(next_control_sequence(&mut own, 20).unwrap(), 21);
        assert!(next_control_sequence(&mut own, u64::MAX).is_err());
        assert!(next_control_sequence(&mut own, 0x7fff_ffff).is_err());
        own = 0x7fff_ffff;
        assert!(next_control_sequence(&mut own, 0).is_err());
    }

    #[test]
    fn live_controls_are_closed_bounded_and_do_not_accept_frame_sequences() {
        let good = [
            serde_json::json!({"kind":"pause","schemaRevision":"schema-1","paused":true}),
            serde_json::json!({"kind":"rate","schemaRevision":"schema-1","rate":4}),
            serde_json::json!({"kind":"start","schemaRevision":"schema-1","startId":"finish","seed":4294967295u32}),
            serde_json::json!({"kind":"reset","schemaRevision":"schema-1","seed":42,"clearRuntimeSaves":false}),
            serde_json::json!({"kind":"reset","schemaRevision":"schema-1","seed":42,"clearRuntimeSaves":true,"saveScope":{"id":"sample","revision":"v1"}}),
            serde_json::json!({"kind":"setValues","schemaRevision":"schema-1","changes":[{"id":"speed","value":2.5}]}),
        ];
        for value in good {
            let command: ControlCommand = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(command.checked_json().unwrap(), value);
            for field in ["sequence", "commandId", "script"] {
                let mut forged = value.clone();
                forged[field] = serde_json::json!("frame-chosen");
                assert!(serde_json::from_value::<ControlCommand>(forged).is_err());
            }
        }
        let bad = [
            serde_json::json!({"kind":"rate","schemaRevision":"schema-1","rate":8}),
            serde_json::json!({"kind":"pause","schemaRevision":"bad/revision","paused":true}),
            serde_json::json!({"kind":"reset","schemaRevision":"schema-1","seed":42,"clearRuntimeSaves":true}),
            serde_json::json!({"kind":"setValues","schemaRevision":"schema-1","changes":[{"id":"speed","value":2},{"id":"speed","value":3}]}),
            serde_json::json!({"kind":"setValues","schemaRevision":"schema-1","changes":[{"id":"speed","value":{}}]}),
        ];
        for value in bad {
            assert!(serde_json::from_value::<ControlCommand>(value)
                .unwrap()
                .checked_json()
                .is_err());
        }
    }

    #[test]
    fn only_the_frozen_loopback_entry_and_fragments_can_navigate() {
        let entry = frozen_entry("http://127.0.0.1:17498/secret/build/index.html").unwrap();
        for target in [
            entry.as_str(),
            "http://127.0.0.1:17498/secret/build/index.html#start",
        ] {
            assert!(may_navigate(&entry, &Url::parse(target).unwrap()));
        }
        for target in [
            "http://localhost:17498/secret/build/index.html",
            "http://127.0.0.1:17499/secret/build/index.html",
            "http://127.0.0.1:17498/secret/build/other.html",
            "http://127.0.0.1:17498/secret/build/index.html?x=1",
            "https://example.com/",
            "file:///tmp/game.html",
            "data:text/html,hello",
        ] {
            assert!(
                !may_navigate(&entry, &Url::parse(target).unwrap()),
                "{target}"
            );
        }
        for value in [
            "https://127.0.0.1:17498/a/b",
            "http://user@127.0.0.1:17498/a/b",
            "http://127.0.0.1:17498/a/b?x=1",
            "http://127.0.0.1/a/b",
            "http://localhost:17498/a/b",
            "file:///tmp/a/b",
        ] {
            assert!(frozen_entry(value).is_err(), "{value}");
        }
    }

    #[test]
    fn contract_input_rejects_code_unknown_fields_and_unbounded_actions() {
        let valid: Vec<InputAction> = serde_json::from_value(serde_json::json!([
            {"kind":"key","key":"ArrowLeft","pressed":true},
            {"kind":"pointer","phase":"down","x":0.2,"y":0.8,"button":0},
            {"kind":"reset"}
        ]))
        .unwrap();
        let script = input_script(&valid).unwrap();
        assert!(!script.contains("__CADRE_ACTIONS__"));
        assert!(script.contains("ArrowLeft"));
        assert!(input_script(&[]).is_err());
        assert!(input_script(&(0..33).map(|_| InputAction::Reset {}).collect::<Vec<_>>()).is_err());
        for value in [
            serde_json::json!({"kind":"key","key":"x');attack()","pressed":true}),
            serde_json::json!({"kind":"pointer","phase":"down","x":-0.1,"y":0.2,"button":0}),
        ] {
            let action: InputAction = serde_json::from_value(value).unwrap();
            assert!(input_script(&[action]).is_err());
        }
        assert!(serde_json::from_value::<InputAction>(
            serde_json::json!({"kind":"reset","script":"forged()"})
        )
        .is_err());
    }

    #[test]
    fn input_recordings_are_ordered_bounded_and_code_free() {
        let recording = InputRecording {
            schema_version: 1,
            duration_ms: 100,
            complete: true,
            events: vec![
                RecordedInput::Key {
                    at_ms: 10,
                    key: "ArrowLeft".into(),
                    pressed: true,
                },
                RecordedInput::Pointer {
                    at_ms: 50,
                    phase: PointerPhase::Up,
                    x: 0.25,
                    y: 0.75,
                    button: 0,
                },
            ],
        };
        let script = recording_replay_script(&recording).unwrap();
        assert!(!script.contains("__CADRE_RECORDING__"));
        assert!(script.contains("ArrowLeft"));
        for value in [
            InputRecording {
                duration_ms: 10_001,
                ..recording.clone()
            },
            InputRecording {
                events: vec![],
                ..recording.clone()
            },
            InputRecording {
                events: vec![RecordedInput::Key {
                    at_ms: 101,
                    key: "a".into(),
                    pressed: true,
                }],
                ..recording.clone()
            },
            InputRecording {
                events: vec![RecordedInput::Key {
                    at_ms: 2,
                    key: "x');attack()".into(),
                    pressed: true,
                }],
                ..recording.clone()
            },
        ] {
            assert!(value.checked_json().is_err());
        }
        let too_many = InputRecording {
            events: (0..257)
                .map(|at_ms| RecordedInput::Key {
                    at_ms,
                    key: "a".into(),
                    pressed: true,
                })
                .collect(),
            duration_ms: 10_000,
            ..recording
        };
        assert!(too_many.checked_json().is_err());
    }

    #[test]
    fn viewport_stays_within_host_and_has_a_pixel_budget() {
        let view = Viewport {
            x: -30.,
            y: 20.,
            width: 4000.,
            height: 4000.,
            visible: true,
        }
        .checked(300., 200.)
        .unwrap();
        assert_eq!(
            (view.x, view.y, view.width, view.height),
            (0., 20., 300., 180.)
        );
        let hidden = Viewport { x: 310., ..view }.checked(300., 200.).unwrap();
        assert!(!hidden.visible);
        assert!(Viewport {
            width: f64::NAN,
            ..view
        }
        .checked(300., 200.)
        .is_err());
        assert!(Viewport {
            height: -1.,
            ..view
        }
        .checked(300., 200.)
        .is_err());
        let large = Viewport {
            width: 10000.,
            height: 10000.,
            ..view
        }
        .checked(10000., 10000.)
        .unwrap();
        assert!(large.width * large.height <= 2048. * 2048.);
    }
}
