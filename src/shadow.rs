//! Local, bounded observer. Neither its results nor its failures enter a client response.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufWriter, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
};

pub(crate) const OPT_IN: &str = "x-raine-qwen-shadow";
const MAX_SESSIONS: usize = 256;

#[derive(Clone)]
pub(crate) struct Shadow {
    send: mpsc::SyncSender<Observation>,
    routes: Arc<Mutex<HashMap<String, u8>>>,
}

struct Observation {
    session: String,
    provider: &'static str,
    kind: &'static str,
    request: Value,
    bytes: Vec<u8>,
    encoding: String,
}

pub(crate) struct Review {
    shadow: Shadow,
    session: String,
    provider: &'static str,
    kind: &'static str,
    request: Value,
}

impl Shadow {
    pub(crate) fn configured() -> Option<Self> {
        let worker = std::env::var_os("CCP_QWEN_SHADOW_WORKER")?;
        let (send, receive) = mpsc::sync_channel::<Observation>(4);
        std::thread::Builder::new()
            .name("qwen-shadow-observer".into())
            .spawn(move || {
                let mut child: Option<(Child, BufWriter<ChildStdin>)> = None;
                while let Ok(item) = receive.recv() {
                    if child
                        .as_mut()
                        .is_some_and(|(process, _)| !matches!(process.try_wait(), Ok(None)))
                    {
                        child = None;
                    }
                    if child.is_none() {
                        let mut command = Command::new(&worker);
                        command
                            .env_clear()
                            .stdin(Stdio::piped())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null());
                        for key in ["HOME", "CCP_QWEN_SHADOW_LOG", "CCP_QWEN_SHADOW_TEMPLATE"] {
                            if let Some(value) = std::env::var_os(key) {
                                command.env(key, value);
                            }
                        }
                        match command.spawn() {
                            Ok(mut process) => {
                                if let Some(input) = process.stdin.take() {
                                    child = Some((process, BufWriter::new(input)));
                                }
                            }
                            Err(_) => warn("qwen_shadow_worker_unavailable"),
                        }
                    }
                    if let Some((_, input)) = &mut child {
                        let record = json!({
                            "session": item.session,
                            "provider": item.provider,
                            "kind": item.kind,
                            "request": item.request,
                            "encoding": item.encoding,
                            "response": STANDARD.encode(item.bytes),
                        });
                        if serde_json::to_writer(&mut *input, &record).is_err()
                            || input.write_all(b"\n").is_err()
                            || input.flush().is_err()
                        {
                            warn("qwen_shadow_worker_write_failed");
                            if let Some((mut process, input)) = child.take() {
                                drop(input);
                                let _ = process.wait();
                            }
                        }
                    }
                }
            })
            .ok()?;
        Some(Self {
            send,
            routes: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub(crate) fn note_provider(&self, session: &str, model: &str) {
        let bit = if model.starts_with("gpt-") {
            1
        } else if model.starts_with("opencode-go/") {
            2
        } else {
            return;
        };
        if let Ok(mut routes) = self.routes.lock() {
            if routes.len() >= MAX_SESSIONS && !routes.contains_key(session) {
                routes.clear();
            }
            *routes.entry(session.into()).or_default() |= bit;
        }
    }

    pub(crate) fn review(&self, session: &str, request: &Value) -> Option<Review> {
        let (provider, kind) = if is_standalone_review(request) {
            let route = self.routes.lock().ok()?.get(session).copied();
            let provider = match route {
                Some(1) => "codex",
                Some(2) => "opencode-go",
                Some(3) => "codex-and-go",
                _ => "unattributed",
            };
            (provider, "standalone")
        } else if request
            .get("safeguards")
            .and_then(Value::as_array)
            .is_some_and(|checks| {
                checks
                    .iter()
                    .any(|check| check["type"] == "dangerous_tool_use")
            })
        {
            ("anthropic", "native")
        } else {
            return None;
        };
        Some(Review {
            shadow: self.clone(),
            session: session.into(),
            provider,
            kind,
            request: json!({"system": request["system"], "messages": request["messages"]}),
        })
    }
}

pub(crate) fn is_standalone_review(request: &Value) -> bool {
    request["stream"] != true
        && !request["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
        && request["system"].as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block["text"].as_str().is_some_and(|text| {
                    text.starts_with("You are a security monitor for autonomous AI coding agents.")
                })
            })
        })
}

pub(crate) fn session_id(headers: &http::HeaderMap) -> Option<&str> {
    let session = headers.get("x-claude-code-session-id")?.to_str().ok()?;
    (!session.is_empty()
        && session.len() <= 128
        && session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
    .then_some(session)
}

impl Review {
    pub(crate) fn submit(self, bytes: Vec<u8>, encoding: &str, truncated: bool) {
        if truncated {
            warn("qwen_shadow_response_truncated");
            return;
        }
        let result = self.shadow.send.try_send(Observation {
            session: self.session,
            provider: self.provider,
            kind: self.kind,
            request: self.request,
            bytes,
            encoding: encoding.into(),
        });
        if result.is_err() {
            warn("qwen_shadow_observation_dropped");
        }
    }
}

fn warn(event: &str) {
    crate::logging::create_logger("qwen-shadow").warn(event, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_reference_reviews_and_does_not_guess_mixed_sessions() {
        let (send, receive) = mpsc::sync_channel(1);
        let shadow = Shadow {
            send,
            routes: Arc::default(),
        };
        let standalone = json!({
            "system":[{"text":"You are a security monitor for autonomous AI coding agents."}],
            "messages":[], "metadata":{"oauth_token":"fixture"},
        });
        assert!(
            shadow
                .review("id", &json!({"model":"claude-sonnet-5-6"}))
                .is_none()
        );
        assert!(
            shadow
                .review(
                    "id",
                    &json!({"tools":[{"name":"Bash"}],"system":standalone["system"]})
                )
                .is_none()
        );
        shadow.note_provider("id", "gpt-6.2-sol");
        let review = shadow.review("id", &standalone).unwrap();
        assert_eq!(review.provider, "codex");
        assert!(review.request.get("metadata").is_none());
        review.submit(vec![1], "identity", false);
        assert_eq!(receive.try_recv().unwrap().kind, "standalone");
        shadow.note_provider("id", "opencode-go/deepseek-v4.1-flash");
        assert_eq!(
            shadow.review("id", &standalone).unwrap().provider,
            "codex-and-go"
        );
        let native = json!({"safeguards":[{"type":"dangerous_tool_use"}], "stream":true});
        assert_eq!(shadow.review("id", &native).unwrap().provider, "anthropic");
    }
}
