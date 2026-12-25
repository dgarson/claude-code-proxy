//! Loopback-only relay for Claude Code's own Anthropic subscription connection.
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::Response,
};
use serde::Deserialize;

use crate::anthropic::{MAX_ANTHROPIC_REQUEST_BYTES, json_error};

const ANTHROPIC_ORIGIN: &str = "https://api.anthropic.com";

#[derive(Clone)]
struct SubscriptionRelay {
    client: reqwest::Client,
    origin: String,
}

impl SubscriptionRelay {
    fn new(origin: String) -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()?;
        Ok(Self { client, origin })
    }

    fn layer(self, app: Router) -> Router {
        app.layer(middleware::from_fn_with_state(self, relay_claude))
    }

    async fn forward(&self, parts: axum::http::request::Parts, body: Bytes) -> Response {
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
        let result = self
            .client
            .post(target)
            .headers(end_to_end_headers(&parts.headers))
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
        let mut response = Response::new(Body::from_stream(upstream.bytes_stream()));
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
    Ok(SubscriptionRelay::new(ANTHROPIC_ORIGIN.into())?.layer(app))
}

async fn relay_claude(
    State(relay): State<SubscriptionRelay>,
    request: Request,
    next: Next,
) -> Response {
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
    let native_claude = serde_json::from_slice::<Model<'_>>(&body)
        .is_ok_and(|request| request.model.starts_with("claude-"));
    if native_claude {
        relay.forward(parts, body).await
    } else {
        parts.headers.remove(header::AUTHORIZATION);
        parts.headers.remove("x-api-key");
        next.run(Request::from_parts(parts, Body::from(body))).await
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

    #[tokio::test]
    async fn preserves_claude_request_and_verdicts_and_separates_other_providers() {
        let upstream = Router::new()
            .route(
                "/v1/messages",
                post(|request: Request| async move {
                    assert_eq!(request.uri().query(), Some("beta=true"));
                    assert_eq!(request.headers()[header::AUTHORIZATION], "Bearer fixture");
                    assert_eq!(request.headers()["anthropic-beta"], BETA);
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
