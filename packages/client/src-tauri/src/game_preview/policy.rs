use serde::{Deserialize, Serialize};
use tauri::Url;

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
#[derive(Debug, Deserialize, Serialize)]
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
                if !matches!(
                    key.as_str(),
                    "ArrowUp"
                        | "ArrowDown"
                        | "ArrowLeft"
                        | "ArrowRight"
                        | "Enter"
                        | "Escape"
                        | "Space"
                ) && !(key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric()) =>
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
