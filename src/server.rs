//! HTTP server exposing the feeds.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{MethodRouter, get},
};
use jiff::Timestamp;
use serde::Deserialize;

use crate::{
    App,
    feed::{Feed, Feeds},
};

pub fn router(app: Arc<App>) -> Router {
    let limiter = Arc::new(RateLimiter::default());

    Router::new()
        .route("/", get(combined))
        .route("/trip-updates", single(|feeds| &feeds.trip_updates, Format::Protobuf))
        .route("/trip-updates.json", single(|feeds| &feeds.trip_updates, Format::Json))
        .route("/vehicle-positions", single(|feeds| &feeds.vehicle_positions, Format::Protobuf))
        .route("/vehicle-positions.json", single(|feeds| &feeds.vehicle_positions, Format::Json))
        .route("/service-alerts", single(|feeds| &feeds.service_alerts, Format::Protobuf))
        .route("/service-alerts.json", single(|feeds| &feeds.service_alerts, Format::Json))
        .with_state(app)
        .layer(middleware::from_fn_with_state(limiter, rate_limit))
}

type SharedApp = State<Arc<App>>;

fn single(select: fn(&Feeds) -> &Feed, format: Format) -> MethodRouter<Arc<App>> {
    get(async move |State(app): SharedApp, headers: HeaderMap| respond(select(&app.feeds()), format, &headers))
}

#[derive(Clone, Copy)]
enum Format {
    Protobuf,
    Json,
}

#[derive(Deserialize)]
struct CombinedQuery {
    format: Option<String>,
}

async fn combined(State(app): SharedApp, Query(query): Query<CombinedQuery>, headers: HeaderMap) -> Response {
    let format = if query.format.as_deref() == Some("json") { Format::Json } else { Format::Protobuf };
    respond(&app.feeds().all, format, &headers)
}

fn respond(feed: &Feed, format: Format, headers: &HeaderMap) -> Response {
    let last_modified = [(header::LAST_MODIFIED, http_date(feed.timestamp))];
    let known = headers.get(header::IF_MODIFIED_SINCE).and_then(|date| parse_http_date(date.to_str().ok()?));
    if known.is_some_and(|known| feed.timestamp <= known) {
        return (StatusCode::NOT_MODIFIED, last_modified).into_response();
    }

    let (content_type, body) = match format {
        Format::Protobuf => ("application/octet-stream", feed.protobuf.clone()),
        Format::Json => ("application/json", feed.json.clone()),
    };
    (last_modified, [(header::CONTENT_TYPE, content_type)], body).into_response()
}

/// Formats a Unix timestamp as an HTTP date.
fn http_date(timestamp: i64) -> String {
    let timestamp = Timestamp::from_second(timestamp).unwrap_or(Timestamp::UNIX_EPOCH);
    timestamp.strftime("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn parse_http_date(input: &str) -> Option<i64> {
    Some(jiff::fmt::rfc2822::parse(input).ok()?.timestamp().as_second())
}

// --- Rate limiting

const WINDOW: Duration = Duration::from_secs(5);
const LIMIT: u32 = 5;

/// Fixed-window limiter, by client, method and path.
#[derive(Default)]
struct RateLimiter {
    windows: Mutex<HashMap<String, (Instant, u32)>>,
}

impl RateLimiter {
    /// Counts a hit; returns the hits in the current window and the time until it resets.
    fn hit(&self, key: String, now: Instant) -> (u32, Duration) {
        let mut windows = self.windows.lock().unwrap();
        windows.retain(|_, (started_at, _)| now.duration_since(*started_at) < WINDOW);
        let (started_at, hits) = windows.entry(key).or_insert((now, 0));
        *hits += 1;
        (*hits, WINDOW - now.duration_since(*started_at))
    }
}

async fn rate_limit(State(limiter): State<Arc<RateLimiter>>, request: Request, next: Next) -> Response {
    let client = request.headers().get("CF-Connecting-IP").and_then(|ip| ip.to_str().ok()).unwrap_or_default();
    let key = format!("{client}_{}_{}", request.method(), request.uri().path());
    let (hits, reset) = limiter.hit(key, Instant::now());
    let reset = HeaderValue::from(reset.as_secs_f64().ceil() as u64);

    let limited = hits > LIMIT;
    let mut response = if limited {
        let body = serde_json::json!({ "code": 429, "message": "Too many requests, please try again later." });
        (StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response()
    } else {
        next.run(request).await
    };

    let headers = response.headers_mut();
    headers.insert("ratelimit-policy", HeaderValue::from_static("5;w=5"));
    headers.insert("ratelimit-limit", HeaderValue::from(LIMIT));
    headers.insert("ratelimit-remaining", HeaderValue::from(LIMIT.saturating_sub(hits)));
    headers.insert("ratelimit-reset", reset.clone());
    if limited {
        headers.insert(header::RETRY_AFTER, reset);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_resets_after_the_window() {
        let limiter = RateLimiter::default();
        let start = Instant::now();
        for hits in 1..=6 {
            assert_eq!(limiter.hit("a".into(), start).0, hits);
        }
        assert_eq!(limiter.hit("b".into(), start).0, 1);
        assert_eq!(limiter.hit("a".into(), start + WINDOW).0, 1);
    }

    #[test]
    fn http_dates_round_trip() {
        assert_eq!(http_date(784_111_777), "Sun, 06 Nov 1994 08:49:37 GMT");
        assert_eq!(parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"), Some(784_111_777));
        assert_eq!(parse_http_date("yesterday"), None);
    }
}
