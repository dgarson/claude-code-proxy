//! Loopback-only relay for Claude Code's own Anthropic subscription connection.
use crate::shadow::{self, Review, Shadow};
use crate::traffic::{
    MAX_SSE_CAPTURE_BYTES, TrafficCapture, TrafficCaptureOptions, create_traffic_capture,
    full_request_capture_enabled,
};
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::Response,
};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::Read;
use uuid::Uuid;

use crate::anthropic::{MAX_ANTHROPIC_REQUEST_BYTES, json_error};

const ANTHROPIC_ORIGIN: &str = "https://api.anthropic.com";

#[derive(Clone)]
struct SubscriptionRelay {
    client: reqwest::Client,
    origin: String,
    shadow: Option<Shadow>,
}

impl SubscriptionRelay {
    fn new(origin: String) -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()?;
        Ok(Self {
            client,
            origin,
            shadow: None,
        })
    }

    fn layer(self, app: Router) -> Router {
        app.layer(middleware::from_fn_with_state(self, relay_claude))
    }

    async fn forward(
        &self,
        parts: axum::http::request::Parts,
        body: Bytes,
        capture: Option<TrafficCapture>,
        shadow: Option<Review>,
    ) -> Response {
        let bearer = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split_once(' '))
            .is_some_and(|(kind, token)| kind.eq_ignore_ascii_case("bearer") && !token.is_empty());
        if !bearer || parts.headers.contains_key("x-api-key") {
            return json_error(
                StatusCode::UNAUTHORIZED,
                "authentication_error",
                "Sign in to Claude Code with your subscription and leave ANTHROPIC_API_KEY unset",
            );
        }
        let target = format!("{}{}", self.origin, parts.uri.path_and_query().unwrap());
        let headers = end_to_end_headers(&parts.headers);
        let mut standalone = false;
        if let Some(capture) = &capture {
            capture.write_full_request(
                "022-full-upstream-request",
                "POST",
                &target,
                &headers,
                &body,
            );
            if let Ok(payload) = serde_json::from_slice::<Value>(&body) {
                standalone = shadow::is_standalone_review(&payload);
                capture.write_json("020-upstream-request", &payload);
            }
        }
        let result = self
            .client
            .post(target)
            .headers(headers)
            .body(body)
            .send()
            .await;
        let Ok(upstream) = result else {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "api_error",
                "Anthropic connection failed",
            );
        };
        let status = upstream.status();
        let headers = end_to_end_headers(upstream.headers());
        let shadow = shadow.filter(|_| status.is_success());
        let mut response = if capture.is_some() || shadow.is_some() {
            if let Some(capture) = &capture {
                capture.write_json("030-upstream-response-headers", &json!({
                "status": status.as_u16(),
                "headers": headers.iter().filter_map(|(name, value)| value.to_str().ok().map(|value| (name.as_str(), value))).collect::<std::collections::BTreeMap<_, _>>(),
                }));
            }
            let mut tap = VerdictCapture {
                capture,
                shadow,
                body: Vec::new(),
                truncated: false,
                encoding: headers.get(header::CONTENT_ENCODING).cloned(),
                standalone,
            };
            Response::new(Body::from_stream(upstream.bytes_stream().map(
                move |chunk| {
                    if let Ok(bytes) = &chunk {
                        tap.extend(bytes);
                    }
                    chunk
                },
            )))
        } else {
            Response::new(Body::from_stream(upstream.bytes_stream()))
        };
        *response.status_mut() = status;
        *response.headers_mut() = headers;
        response
    }
}

pub(crate) fn attach(app: Router, address: std::net::SocketAddr) -> anyhow::Result<Router> {
    if std::env::var("CCP_CLAUDE_SUBSCRIPTION_PASSTHROUGH").as_deref() != Ok("1") {
        return Ok(app);
    }
    anyhow::ensure!(
        address.ip().to_canonical().is_loopback(),
        "Claude subscription passthrough requires a loopback listener"
    );
    let mut relay = SubscriptionRelay::new(ANTHROPIC_ORIGIN.into())?;
    relay.shadow = Shadow::configured();
    Ok(relay.layer(app))
}

async fn relay_claude(
    State(relay): State<SubscriptionRelay>,
    mut request: Request,
    next: Next,
) -> Response {
    let opted_in = request
        .headers_mut()
        .remove(shadow::OPT_IN)
        .is_some_and(|header| header.as_bytes() == b"1");
    if request.method() != Method::POST
        || !matches!(
            request.uri().path(),
            "/v1/messages" | "/v1/messages/count_tokens"
        )
    {
        return next.run(request).await;
    }

    let (mut parts, body) = request.into_parts();
    let Ok(body) = to_bytes(body, MAX_ANTHROPIC_REQUEST_BYTES).await else {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
            "Request body exceeded the size limit",
        );
    };
    #[derive(Deserialize)]
    struct Model<'a> {
        model: &'a str,
    }
    let model = serde_json::from_slice::<Model<'_>>(&body)
        .ok()
        .map(|request| request.model);
    let native_claude = model.is_some_and(|model| model.starts_with("claude-"));
    let review = if opted_in
        && body.len() <= 4 * 1024 * 1024
        && parts.uri.path() == "/v1/messages"
        && let Some(worker) = &relay.shadow
        && let Some(session) = shadow::session_id(&parts.headers)
    {
        if native_claude {
            serde_json::from_slice::<Value>(&body)
                .ok()
                .and_then(|request| worker.review(session, &request))
        } else {
            if let Some(model) = model {
                worker.note_provider(session, model);
            }
            None
        }
    } else {
        None
    };
    let capture = if native_claude || full_request_capture_enabled() {
        create_traffic_capture(TrafficCaptureOptions {
            req_id: Uuid::new_v4().to_string(),
            session_id: parts
                .headers
                .get("x-claude-code-session-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            session_seq: None,
            provider: Some(
                if native_claude {
                    "anthropic"
                } else {
                    "gateway-client"
                }
                .into(),
            ),
            state_dir_override: None,
        })
    } else {
        None
    };
    if let Some(capture) = &capture {
        capture.write_full_request(
            "005-full-incoming-request",
            "POST",
            &parts.uri.to_string(),
            &parts.headers,
            &body,
        );
    }
    if native_claude {
        relay.forward(parts, body, capture, review).await
    } else {
        parts.headers.remove(header::AUTHORIZATION);
        parts.headers.remove("x-api-key");
        next.run(Request::from_parts(parts, Body::from(body))).await
    }
}

// Observe a bounded copy. The stream sent to Claude Code is unchanged.
struct VerdictCapture {
    capture: Option<TrafficCapture>,
    shadow: Option<Review>,
    body: Vec<u8>,
    truncated: bool,
    encoding: Option<header::HeaderValue>,
    standalone: bool,
}

impl VerdictCapture {
    fn extend(&mut self, bytes: &[u8]) {
        let room = MAX_SSE_CAPTURE_BYTES.saturating_sub(self.body.len());
        self.truncated |= bytes.len() > room;
        self.body.extend_from_slice(&bytes[..bytes.len().min(room)]);
    }
}

fn decode_capture(body: &[u8], encoding: &str) -> std::io::Result<Vec<u8>> {
    let reader: Box<dyn Read + '_> = match encoding {
        "identity" | "" => return Ok(body.to_vec()),
        "gzip" => Box::new(flate2::read::MultiGzDecoder::new(body)),
        "br" => Box::new(brotli_decompressor::Decompressor::new(body, 4096)),
        _ => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "unsupported content encoding",
            ));
        }
    };
    let mut decoded = Vec::new();
    reader
        .take(MAX_SSE_CAPTURE_BYTES as u64 + 1)
        .read_to_end(&mut decoded)?;
    Ok(decoded)
}

impl Drop for VerdictCapture {
    fn drop(&mut self) {
        let encoding = self
            .encoding
            .as_ref()
            .and_then(|value| value.to_str().ok())
            .unwrap_or("identity");
        let Some(capture) = self.capture.take() else {
            if let Some(shadow) = self.shadow.take() {
                shadow.submit(std::mem::take(&mut self.body), encoding, self.truncated);
            }
            return;
        };
        if let Some(shadow) = self.shadow.take() {
            shadow.submit(self.body.clone(), encoding, self.truncated);
        }
        let (decoded, decoded_ok) = match decode_capture(&self.body, encoding) {
            Ok(mut bytes) => {
                self.truncated |= bytes.len() > MAX_SSE_CAPTURE_BYTES;
                bytes.truncate(MAX_SSE_CAPTURE_BYTES);
                (bytes, true)
            }
            Err(_) => (Vec::new(), false),
        };
        let frames = if let Ok(payload) = serde_json::from_slice::<Value>(&decoded) {
            vec![payload]
        } else {
            crate::anthropic::sse::parse_sse_events(&decoded)
                .into_iter()
                .filter_map(|frame| serde_json::from_str(&frame.data).ok())
                .collect()
        };
        let verdicts: Vec<_> = frames
            .iter()
            .flat_map(|value| [Some(value), value.get("delta"), value.get("message")])
            .flatten()
            .filter_map(|value| value.get("safeguard_results"))
            .collect();
        let event_types: Vec<_> = frames
            .iter()
            .filter_map(|value| value.get("type"))
            .collect();
        let tool_use_ids: Vec<_> = frames
            .iter()
            .flat_map(|value| {
                value
                    .get("content_block")
                    .into_iter()
                    .chain(
                        value
                            .get("content")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten(),
                    )
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                    .filter_map(|block| block.get("id"))
            })
            .collect();
        let standalone_response: Vec<_> = frames
            .iter()
            .filter(|_| self.standalone)
            .flat_map(|value| {
                value
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|block| block.get("text"))
            })
            .collect();
        capture.write_json(
            "034-safeguard-results",
            &json!({
                "tool_use_ids": tool_use_ids, "safeguard_results": verdicts,
                "standalone_classifier_response": standalone_response,
                "encoding": encoding, "decoded": decoded_ok, "truncated": self.truncated,
                "event_types": event_types,
            }),
        );
    }
}

fn end_to_end_headers(source: &HeaderMap) -> HeaderMap {
    let nominated: Vec<_> = source
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(',').map(str::trim))
        .collect();
    let mut headers = HeaderMap::new();
    for (name, value) in source {
        let name_str = name.as_str();
        if matches!(
            name_str,
            "connection"
                | "keep-alive"
                | "proxy-connection"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "host"
                | "content-length"
        ) || nominated
            .iter()
            .any(|entry| entry.eq_ignore_ascii_case(name_str))
        {
            continue;
        }
        headers.append(name, value.clone());
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use tower::ServiceExt;

    const BETA: &str = "dangerous-tool-use-2026-09-03";
    const INPUT: &str = r#"{
      "model": "claude-opus-5-6", "stream": true,
      "messages": [{"role":"assistant","content":[{"type":"thinking","thinking":"fixture","signature":""}]}],
      "safeguards": [{"type":"dangerous_tool_use","classifier_context":{"v":1}}]
    }"#;
    const STREAM: &str = concat!(
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_fixture\",\"name\":\"Bash\",\"input\":{}}}\n\n",
        "event: message_delta\ndata: {\"type\":\"message_delta\",\"safeguard_results\":[{\"type\":\"dangerous_tool_use\",\"status\":{\"type\":\"available\",\"tool_uses\":{\"toolu_fixture\":{\"type\":\"evaluated\",\"outcome\":\"not_flagged\"}}}}]}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    );

    #[test]
    fn captured_stream_retains_tool_ids_and_safety_verdict() {
        let path = tempfile::tempdir().unwrap();
        {
            let mut tap = VerdictCapture {
                capture: Some(crate::traffic::test_capture(path.path().to_path_buf())),
                shadow: None,
                body: Vec::new(),
                truncated: false,
                encoding: None,
                standalone: false,
            };
            for bytes in STREAM.as_bytes().chunks(17) {
                tap.extend(bytes);
            }
        }
        let saved: Value = serde_json::from_slice(
            &std::fs::read(path.path().join("001-034-safeguard-results.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["tool_use_ids"], json!(["toolu_fixture"]));
        assert_eq!(
            saved["safeguard_results"][0][0]["status"]["tool_uses"]["toolu_fixture"]["outcome"],
            "not_flagged"
        );
        assert_eq!(saved["truncated"], false);
    }

    #[test]
    fn decodes_capture_copies_for_gzip_and_brotli() {
        use std::io::Write;
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gzip.write_all(b"{}").unwrap();
        let first = gzip.finish().unwrap();
        assert_eq!(decode_capture(&first, "gzip").unwrap(), b"{}");
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gzip.write_all(b"[]").unwrap();
        assert_eq!(
            decode_capture(&[first, gzip.finish().unwrap()].concat(), "gzip").unwrap(),
            b"{}[]"
        );
        let brotli = hex::decode("8b00807b7d03").unwrap();
        assert_eq!(decode_capture(&brotli, "br").unwrap(), b"{}");
    }

    #[tokio::test]
    async fn preserves_claude_request_and_verdicts_and_separates_other_providers() {
        let upstream = Router::new()
            .route(
                "/v1/messages",
                post(|request: Request| async move {
                    assert_eq!(request.uri().query(), Some("beta=true"));
                    assert_eq!(request.headers()[header::AUTHORIZATION], "Bearer fixture");
                    assert_eq!(request.headers()["anthropic-beta"], BETA);
                    assert!(!request.headers().contains_key(shadow::OPT_IN));
                    assert!(!request.headers().contains_key("x-hop-fixture"));
                    assert_eq!(to_bytes(request.into_body(), 8192).await.unwrap(), INPUT);
                    (
                        [
                            (header::CONTENT_TYPE, "text/event-stream"),
                            ("request-id".try_into().unwrap(), "req_fixture"),
                        ],
                        STREAM,
                    )
                }),
            )
            .route(
                "/v1/messages/count_tokens",
                post(|request: Request| async move {
                    assert_eq!(request.headers()[header::AUTHORIZATION], "Bearer fixture");
                    assert_eq!(to_bytes(request.into_body(), 8192).await.unwrap(), INPUT);
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(header::LOCATION, "/must-not-follow")],
                        "fixture redirect",
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

        let translated = Router::new().route(
            "/v1/messages",
            post(|request: Request| async move {
                assert!(!request.headers().contains_key(header::AUTHORIZATION));
                assert!(!request.headers().contains_key(shadow::OPT_IN));
                let body = to_bytes(request.into_body(), 8192).await.unwrap();
                String::from_utf8(body.to_vec()).unwrap()
            }),
        );
        let app = SubscriptionRelay::new(origin).unwrap().layer(translated);
        let messages = |path: &str, body: String| {
            Request::builder()
                .method("POST")
                .uri(path)
                .header(header::AUTHORIZATION, "Bearer fixture")
                .header("anthropic-beta", BETA)
                .header(shadow::OPT_IN, "1")
                .header(header::CONNECTION, "x-hop-fixture")
                .header("x-hop-fixture", "discard")
                .body(Body::from(body))
                .unwrap()
        };

        let response = app
            .clone()
            .oneshot(messages("/v1/messages?beta=true", INPUT.into()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["request-id"], "req_fixture");
        assert_eq!(to_bytes(response.into_body(), 8192).await.unwrap(), STREAM);

        let response = app
            .clone()
            .oneshot(messages("/v1/messages/count_tokens", INPUT.into()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(response.headers()[header::LOCATION], "/must-not-follow");

        for id in [
            "gpt-6.2-sol",
            "opencode-go/deepseek-v4.1-flash",
            "opencode-go/claude-haiku-5-5",
        ] {
            let other = INPUT.replace("claude-opus-5-6", id);
            let response = app
                .clone()
                .oneshot(messages("/v1/messages", other.clone()))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(to_bytes(response.into_body(), 8192).await.unwrap(), other);
        }

        let response = app
            .oneshot(
                Request::post("/v1/messages")
                    .header("x-api-key", "fixture-api-key")
                    .body(Body::from(INPUT))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        server.abort();
    }
}
