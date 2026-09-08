use super::*;
use std::io::Read;

pub const LANGUAGES: &[&str] = &["zh", "en", "zh-Hant", "es", "ja", "ko"];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Presentation {
    pub title: String,
    pub language: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub localized_titles: BTreeMap<String, String>,
}

impl Presentation {
    pub fn validate(&mut self) -> Result<()> {
        self.title = self.title.trim().into();
        self.description = self.description.trim().into();
        if self.title.is_empty()
            || self.title.chars().count() > 40
            || !LANGUAGES.contains(&self.language.as_str())
            || self.description.chars().count() > 2000
        {
            return Err(fail(
                "PRESENTATION",
                "请填写正式名称（最多 40 字）、语言和玩法简介（最多 2000 字）。",
            ));
        }
        for (language, title) in &mut self.localized_titles {
            *title = title.trim().into();
            if !LANGUAGES.contains(&language.as_str())
                || title.is_empty()
                || title.chars().count() > 40
            {
                return Err(fail("PRESENTATION", "本地化名称或语言无效。"));
            }
        }
        self.localized_titles
            .insert(self.language.clone(), self.title.clone());
        Ok(())
    }
}

fn read(root: &Path, name: &str) -> String {
    let Ok(path) = project::contained(root, name) else {
        return String::new();
    };
    let mut value = String::new();
    if let Ok(file) = std::fs::File::open(path) {
        let _ = file.take(128 * 1024).read_to_string(&mut value);
    }
    value
}

fn language(title: &str) -> &'static str {
    if title
        .chars()
        .any(|c| ('\u{3040}'..='\u{30ff}').contains(&c))
    {
        "ja"
    } else if title
        .chars()
        .any(|c| ('\u{ac00}'..='\u{d7af}').contains(&c))
    {
        "ko"
    } else if title
        .chars()
        .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
    {
        "zh"
    } else {
        "en"
    }
}

pub fn detect(root: &Path) -> Presentation {
    let godot = read(root, "project.godot");
    let mut title = godot
        .lines()
        .filter_map(|line| line.trim().split_once('='))
        .find(|(key, _)| key.trim() == "config/name")
        .and_then(|(_, value)| serde_json::from_str::<String>(value.trim()).ok())
        .unwrap_or_default();
    if title.is_empty() {
        let html = read(root, "index.html");
        let lower = html.to_ascii_lowercase();
        if let Some(start) = lower.find("<title") {
            if let Some(end) = lower[start..].find("</title>") {
                if let Some(open) = lower[start..start + end].find('>') {
                    title = html[start + open + 1..start + end]
                        .trim()
                        .replace("&amp;", "&")
                        .replace("&quot;", "\"")
                        .replace("&#39;", "'")
                        .replace("&lt;", "<")
                        .replace("&gt;", ">");
                }
            }
        }
    }
    let package: Value = serde_json::from_str(&read(root, "package.json")).unwrap_or(Value::Null);
    if title.is_empty() {
        title = package["productName"].as_str().unwrap_or_default().into();
    }
    let readme = read(root, "README.md");
    let heading = readme
        .lines()
        .find_map(|line| line.strip_prefix("# "))
        .unwrap_or_default();
    let names: Vec<&str> = heading
        .split(['·', '|'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if title.is_empty() {
        title = names.first().copied().unwrap_or_default().into();
    }
    title = title.chars().take(40).collect();
    let mut localized_titles = BTreeMap::new();
    // A bilingual heading is an explicit known name, not an automatic translation.
    if names.contains(&title.as_str()) {
        for name in names {
            if name.chars().count() <= 40 {
                localized_titles.insert(language(name).into(), name.into());
            }
        }
    }
    let description = readme
        .split("\n\n")
        .map(str::trim)
        .find(|p| !p.is_empty() && !p.starts_with(['#', '!', '-', '`', '|', '<']))
        .unwrap_or_else(|| package["description"].as_str().unwrap_or_default())
        .chars()
        .take(2000)
        .collect();
    Presentation {
        language: language(&title).into(),
        title,
        description,
        localized_titles,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn official_godot_and_bilingual_names_win_over_folder() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("project.godot"),
            "[application]\nconfig/name=\"鱼塘小馆\"\n",
        )
        .unwrap();
        std::fs::write(
            root.path().join("README.md"),
            "# 鱼塘小馆 · Pond & Plate\n\n钓鱼、做菜。\n",
        )
        .unwrap();
        let p = detect(root.path());
        assert_eq!(p.title, "鱼塘小馆");
        assert_eq!(p.localized_titles["en"], "Pond & Plate");
        assert_eq!(p.description, "钓鱼、做菜。");
    }
    #[test]
    fn web_application_title_and_missing_name() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(detect(root.path()).title, "");
        std::fs::write(
            root.path().join("index.html"),
            "<TITLE data-app='yes'>Pond &amp; Plate</TITLE>",
        )
        .unwrap();
        assert_eq!(detect(root.path()).title, "Pond & Plate");
    }
}
