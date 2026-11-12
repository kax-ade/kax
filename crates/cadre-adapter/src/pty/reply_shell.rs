//! Host-selected shell argv for an explicitly requested reply command. Windows follows Gear
//! Zero's Git Bash / PowerShell preference; neither the working folder nor PATH chooses it.

use std::collections::BTreeMap;
use std::io;

use crate::path_search::Platform;

fn value<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
        .filter(|value| !value.is_empty())
}

fn absolute_windows(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !path.contains(['\0', '\r', '\n'])
        && !path.split(['\\', '/']).any(|part| part == "..")
}

pub(super) fn command_shell(
    platform: Platform,
    env: &BTreeMap<String, String>,
    override_shell: Option<&str>,
    command: &str,
    exists: &dyn Fn(&str) -> bool,
) -> io::Result<(String, Vec<String>)> {
    if platform != Platform::Windows {
        let shell = override_shell
            .map(str::to_owned)
            .unwrap_or_else(|| super::shell::default_shell_for(platform, env));
        return Ok((shell, vec!["-c".into(), command.into()]));
    }
    let shell = if let Some(shell) = override_shell {
        shell.to_owned()
    } else {
        let program_files = value(env, "ProgramFiles").unwrap_or(r"C:\Program Files");
        let mut candidates = vec![format!(
            r"{}\Git\bin\bash.exe",
            program_files.trim_end_matches(['\\', '/'])
        )];
        if let Some(local) = value(env, "LOCALAPPDATA") {
            candidates.push(format!(
                r"{}\Programs\Git\bin\bash.exe",
                local.trim_end_matches(['\\', '/'])
            ));
        }
        candidates
            .into_iter()
            .find(|path| absolute_windows(path) && exists(path))
            .unwrap_or_else(|| {
                let root = value(env, "SystemRoot").unwrap_or(r"C:\Windows");
                format!(
                    r"{}\System32\WindowsPowerShell\v1.0\powershell.exe",
                    root.trim_end_matches(['\\', '/'])
                )
            })
    };
    if !absolute_windows(&shell) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "reply command shell must have an absolute Windows drive path",
        ));
    }
    let name = shell
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let args = match name.as_str() {
        "bash.exe" | "sh.exe" | "zsh.exe" => vec!["--login".into(), "-c".into(), command.into()],
        "powershell.exe" | "pwsh.exe" => vec![
            "-NoLogo".into(),
            "-NoProfile".into(),
            "-Command".into(),
            command.into(),
        ],
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "reply commands require Git Bash or PowerShell on Windows",
            ))
        }
    };
    Ok((shell, args))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_uses_machine_git_then_user_git_then_system_powershell() {
        let env = BTreeMap::from([
            ("PROGRAMFILES".into(), r"D:\Apps".into()),
            ("localappdata".into(), r"C:\Users\<you>\Local".into()),
            ("SYSTEMROOT".into(), r"D:\Windows".into()),
            ("ComSpec".into(), r"C:\repo\cmd.exe".into()),
            ("SHELL".into(), r"C:\repo\bash.exe".into()),
        ]);
        let line = r#"printf '%s' 'quotes & | > % ! 雪'"#;
        for (available, expected) in [
            (
                vec![
                    r"D:\Apps\Git\bin\bash.exe",
                    r"C:\Users\<you>\Local\Programs\Git\bin\bash.exe",
                ],
                r"D:\Apps\Git\bin\bash.exe",
            ),
            (
                vec![r"C:\Users\<you>\Local\Programs\Git\bin\bash.exe"],
                r"C:\Users\<you>\Local\Programs\Git\bin\bash.exe",
            ),
            (
                vec![],
                r"D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            ),
        ] {
            let (file, args) = command_shell(Platform::Windows, &env, None, line, &|p| {
                available.contains(&p)
            })
            .unwrap();
            assert_eq!(file, expected);
            assert_eq!(
                args.last().unwrap(),
                line,
                "command text remains one exact argv item"
            );
            assert_eq!(
                args[args.len() - 2],
                if available.is_empty() {
                    "-Command"
                } else {
                    "-c"
                }
            );
        }
    }

    #[test]
    fn windows_refuses_ambiguous_shells_and_never_searches_cwd_or_path() {
        for shell in [
            r"bash.exe",
            r"C:\repo\tool.cmd",
            r"C:\repo\cmd.exe",
            r"C:\repo\other.exe",
            r"C:\repo\..\bash.exe",
        ] {
            assert!(command_shell(
                Platform::Windows,
                &BTreeMap::new(),
                Some(shell),
                "echo hello",
                &|_| true
            )
            .is_err());
        }
        let (file, args) = command_shell(
            Platform::Windows,
            &BTreeMap::new(),
            Some(r"D:\Tools\pwsh.exe"),
            "exit 23",
            &|_| false,
        )
        .unwrap();
        assert_eq!(file, r"D:\Tools\pwsh.exe");
        assert_eq!(args, ["-NoLogo", "-NoProfile", "-Command", "exit 23"]);
        let bad = BTreeMap::from([("SystemRoot".into(), "relative".into())]);
        assert!(command_shell(Platform::Windows, &bad, None, "echo hello", &|_| false).is_err());
    }

    #[test]
    fn posix_keeps_the_host_shell_and_command_argv() {
        let env = BTreeMap::from([("SHELL".into(), "/bin/zsh".into())]);
        assert_eq!(
            command_shell(Platform::Posix, &env, None, "exit 7", &|_| false).unwrap(),
            ("/bin/zsh".into(), vec!["-c".into(), "exit 7".into()])
        );
    }
}
