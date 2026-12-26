use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::token_store::StoredAuth;

pub(super) struct NativeCodexAuth {
    executable: PathBuf,
    codex_home: PathBuf,
    home: PathBuf,
}

#[derive(Deserialize)]
struct NativeAuthFile {
    auth_mode: String,
    tokens: NativeTokens,
}

#[derive(Deserialize)]
struct NativeTokens {
    access_token: String,
    account_id: String,
}

#[derive(Deserialize)]
struct TokenExpiry {
    exp: u64,
}

impl NativeCodexAuth {
    pub(super) fn from_env() -> anyhow::Result<Option<Self>> {
        let Some(executable) = std::env::var_os("CCP_CODEX_NATIVE_CLI") else {
            return Ok(None);
        };
        let executable = PathBuf::from(executable);
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .context("HOME is required for native Codex authentication")?;
        let codex_home = std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"));
        ensure!(
            executable.is_absolute() && home.is_absolute() && codex_home.is_absolute(),
            "Native Codex authentication requires absolute paths"
        );
        Ok(Some(Self {
            executable,
            codex_home,
            home,
        }))
    }

    pub(super) fn load(&self) -> anyhow::Result<StoredAuth> {
        const MAX_AUTH_BYTES: u64 = 128 * 1024;
        let file = File::open(self.codex_home.join("auth.json"))
            .context("Cannot open the native Codex login file")?;
        let metadata = file
            .metadata()
            .context("Cannot inspect the native Codex login file")?;
        ensure!(
            metadata.is_file(),
            "Native Codex login must be a regular file"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            ensure!(
                metadata.permissions().mode() & 0o077 == 0,
                "Native Codex login file must have private permissions"
            );
        }
        let mut bytes = Vec::new();
        file.take(MAX_AUTH_BYTES + 1)
            .read_to_end(&mut bytes)
            .context("Cannot read the native Codex login file")?;
        ensure!(
            bytes.len() as u64 <= MAX_AUTH_BYTES,
            "Native Codex login file is too large"
        );
        let auth: NativeAuthFile = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("Invalid native Codex login file"))?;
        ensure!(
            auth.auth_mode == "chatgpt",
            "Native Codex must be signed in with ChatGPT"
        );
        ensure!(
            !auth.tokens.account_id.is_empty(),
            "Native Codex login has no account ID"
        );
        let expiry = auth
            .tokens
            .access_token
            .split('.')
            .nth(1)
            .and_then(|payload| URL_SAFE_NO_PAD.decode(payload).ok())
            .and_then(|payload| serde_json::from_slice::<TokenExpiry>(&payload).ok())
            .and_then(|claims| claims.exp.checked_mul(1000))
            .context("Cannot read expiration of the native Codex access token")?;
        Ok(StoredAuth {
            access: auth.tokens.access_token,
            refresh: String::new(),
            expires: expiry,
            account_id: Some(auth.tokens.account_id),
        })
    }

    pub(super) async fn refresh(&self) -> anyhow::Result<StoredAuth> {
        tokio::time::timeout(Duration::from_secs(30), self.refresh_via_cli())
            .await
            .context("Native Codex login refresh timed out")??;
        self.load()
    }

    async fn refresh_via_cli(&self) -> anyhow::Result<()> {
        let mut paths = vec![
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ];
        if let Some(directory) = self.executable.parent() {
            paths.insert(0, directory.to_path_buf());
        }
        let mut child = Command::new(&self.executable)
            .args(["app-server", "--listen", "stdio://"])
            .current_dir(&self.codex_home)
            .env_clear()
            .env("HOME", &self.home)
            .env("CODEX_HOME", &self.codex_home)
            .env("PATH", std::env::join_paths(paths)?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("Cannot start the native Codex app server")?;
        let mut input = child
            .stdin
            .take()
            .context("Missing Codex app server input")?;
        let mut output = BufReader::new(
            child
                .stdout
                .take()
                .context("Missing Codex app server output")?,
        )
        .lines();
        for request in [
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"raine","version":env!("CARGO_PKG_VERSION")}}}),
            json!({"method":"initialized"}),
            json!({"id":2,"method":"account/read","params":{"refreshToken":true}}),
        ] {
            input
                .write_all(format!("{request}\n").as_bytes())
                .await
                .context("Cannot write to the native Codex app server")?;
            let Some(id) = request.get("id") else {
                continue;
            };
            loop {
                let line = output
                    .next_line()
                    .await
                    .context("Cannot read the native Codex app server reply")?
                    .context("Native Codex app server exited before replying")?;
                let Ok(reply) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if reply.get("id") != Some(id) {
                    continue;
                }
                let result = reply
                    .get("result")
                    .context("Native Codex app server rejected the request")?;
                if id == 2 {
                    ensure!(
                        result.pointer("/account/type").and_then(Value::as_str) == Some("chatgpt"),
                        "Native Codex app server did not return a ChatGPT login"
                    );
                }
                break;
            }
        }
        drop(input);
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn write_fixture(path: &std::path::Path, content: &str, mode: u32) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[tokio::test]
    async fn reads_native_auth_and_delegates_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let auth_path = dir.path().join("auth.json");
        let executable = dir.path().join("codex");
        let old = "header.eyJleHAiOjF9.signature";
        let fixture = json!({
            "auth_mode": "chatgpt",
            "tokens": {"access_token":old,"account_id":"fixture","refresh_token":"must-stay-native"}
        });
        write_fixture(&auth_path, &fixture.to_string(), 0o644);
        let native = NativeCodexAuth {
            executable: executable.clone(),
            codex_home: dir.path().to_path_buf(),
            home: dir.path().to_path_buf(),
        };
        assert!(native.load().is_err());
        write_fixture(&auth_path, &fixture.to_string(), 0o600);
        let before = native.load().unwrap();
        assert_eq!(before.access, old);
        assert!(before.refresh.is_empty());

        write_fixture(
            &executable,
            r#"#!/bin/sh
set -eu
[ "$1 $2 $3" = "app-server --listen stdio://" ]
read -r init
case "$init" in *'"method":"initialize"'*) ;; *) exit 1 ;; esac
echo '{"id":1,"result":{}}'
read -r initialized
case "$initialized" in *'"method":"initialized"'*) ;; *) exit 1 ;; esac
read -r refresh
case "$refresh" in *'"method":"account/read","params":{"refreshToken":true}'*) ;; *) exit 1 ;; esac
umask 077
echo '{"auth_mode":"chatgpt","tokens":{"access_token":"header.eyJleHAiOjJ9.signature","account_id":"fixture"}}' > "$CODEX_HOME/auth.json"
echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}'
"#,
            0o700,
        );
        let after = native.refresh().await.unwrap();
        assert_eq!(after.expires, 2000);
        assert_eq!(after.account_id.as_deref(), Some("fixture"));
        assert_ne!(before.access, after.access);
        assert!(after.refresh.is_empty());
    }
}
