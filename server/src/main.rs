mod model;
mod release;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use model::{build_doc, import_folder, merge_entities, parse_doc, validate_doc};
use rand::distributions::Alphanumeric;
use rand::Rng;
use release::{build_release, sha256_hex, Signer};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::services::{ServeDir, ServeFile};

struct AppState {
    db: Mutex<Connection>,
    data_dir: PathBuf,
    signer: Signer,
    admin_password: String,
    rate: Mutex<HashMap<String, (i64, u32)>>,
}

struct Auth {
    role: String,
    actor: String,
    session: bool,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn rand_token(len: usize) -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(len)
        .map(char::from)
        .collect()
}

fn hash_token(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

fn err(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

fn db_err(e: rusqlite::Error) -> Response {
    err(StatusCode::INTERNAL_SERVER_ERROR, &format!("database error: {}", e))
}

fn internal(msg: String) -> Response {
    err(StatusCode::INTERNAL_SERVER_ERROR, &msg)
}

fn rate_key(headers: &HeaderMap, bucket: &str) -> String {
    let ip = headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-forwarded-for"))
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .unwrap_or("local")
        .trim()
        .to_string();
    format!("{}:{}", bucket, ip)
}

async fn check_rate(state: &Arc<AppState>, headers: &HeaderMap, bucket: &str, limit: u32) -> Result<(), Response> {
    let key = rate_key(headers, bucket);
    let mut map = state.rate.lock().await;
    let now = now();
    let entry = map.entry(key).or_insert((now, 0));
    if now - entry.0 >= 60 {
        *entry = (now, 0);
    }
    entry.1 += 1;
    if entry.1 > limit {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded"));
    }
    Ok(())
}

fn get_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let mut kv = part.trim().splitn(2, '=');
        if kv.next() == Some(name) {
            return kv.next().map(|s| s.to_string());
        }
    }
    None
}

async fn authenticate(headers: &HeaderMap, state: &Arc<AppState>) -> Result<Auth, Response> {
    let token = if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        auth.strip_prefix("Bearer ").map(|s| s.trim().to_string())
    } else {
        get_cookie(headers, "iqs_session")
    };
    let Some(token) = token else {
        return Err(err(StatusCode::UNAUTHORIZED, "missing credentials"));
    };
    let hash = hash_token(&token);
    let conn = state.db.lock().await;
    let device: Option<(String, String, i64)> = conn
        .query_row(
            "SELECT id, role, revoked FROM devices WHERE token_hash = ?1",
            params![hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
        )
        .optional()
        .map_err(db_err)?;
    if let Some((id, role, revoked)) = device {
        if revoked == 0 {
            return Ok(Auth { role, actor: format!("device:{}", id), session: false });
        }
    }
    let session: Option<(String, i64)> = conn
        .query_row(
            "SELECT role, expires_at FROM sessions WHERE token_hash = ?1",
            params![hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_err)?;
    if let Some((role, expires_at)) = session {
        if expires_at > now() {
            return Ok(Auth { role, actor: "admin".into(), session: true });
        }
    }
    Err(err(StatusCode::UNAUTHORIZED, "invalid credentials"))
}

fn check_csrf(auth: &Auth, headers: &HeaderMap) -> Result<(), Response> {
    if auth.session
        && headers
            .get("x-iq-csrf")
            .and_then(|v| v.to_str().ok())
            != Some("1")
    {
        return Err(err(StatusCode::FORBIDDEN, "missing csrf header"));
    }
    Ok(())
}

fn audit(conn: &Connection, actor: &str, action: &str, detail: &str) {
    let _ = conn.execute(
        "INSERT INTO audit(actor, action, detail, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![actor, action, detail, now()],
    );
}

fn current_version(conn: &Connection) -> Result<i64, rusqlite::Error> {
    conn.query_row("SELECT COALESCE(MAX(id), 0) FROM working_versions", [], |row| row.get(0))
}

fn load_doc(conn: &Connection, version: i64) -> Result<Value, rusqlite::Error> {
    let text: String = conn.query_row(
        "SELECT doc FROM working_versions WHERE id = ?1",
        params![version],
        |row| row.get(0),
    )?;
    serde_json::from_str(&text).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
}

fn store_doc(conn: &Connection, doc: &Value, message: &str, actor: &str) -> Result<i64, String> {
    let text = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO working_versions(doc, message, actor, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![text, message, actor, now()],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

fn latest_release(conn: &Connection, channel: &str) -> Result<Option<(String, String)>, rusqlite::Error> {
    conn.query_row(
        "SELECT r.id, r.manifest FROM channels c JOIN releases r ON r.id = c.release_id WHERE c.channel = ?1",
        params![channel],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
}

fn release_manifest(conn: &Connection, release_id: &str) -> Result<Option<(String, String)>, rusqlite::Error> {
    conn.query_row(
        "SELECT id, manifest FROM releases WHERE id = ?1",
        params![release_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
}

#[derive(Deserialize)]
struct LoginBody {
    password: String,
}

async fn login(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<LoginBody>) -> Response {
    if let Err(r) = check_rate(&state, &headers, "login", 10).await {
        return r;
    }
    let mut ok = body.password.len() == state.admin_password.len();
    let a = body.password.as_bytes();
    let b = state.admin_password.as_bytes();
    let mut diff = 0u8;
    if a.len() == b.len() {
        for i in 0..a.len() {
            diff |= a[i] ^ b[i];
        }
        ok = diff == 0;
    }
    if !ok {
        return err(StatusCode::UNAUTHORIZED, "invalid password");
    }
    let token = rand_token(48);
    let expires = now() + 7 * 24 * 3600;
    {
        let conn = state.db.lock().await;
        if let Err(e) = conn.execute(
            "INSERT INTO sessions(token_hash, role, device_id, expires_at) VALUES (?1, 'admin', NULL, ?2)",
            params![hash_token(&token), expires],
        ) {
            return db_err(e);
        }
    }
    let cookie = format!(
        "iqs_session={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}",
        token,
        7 * 24 * 3600
    );
    let mut resp = Json(json!({ "ok": true, "role": "admin" })).into_response();
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, v);
    }
    resp
}

async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(token) = get_cookie(&headers, "iqs_session") {
        let conn = state.db.lock().await;
        let _ = conn.execute("DELETE FROM sessions WHERE token_hash = ?1", params![hash_token(&token)]);
    }
    let mut resp = Json(json!({ "ok": true })).into_response();
    resp.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("iqs_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"),
    );
    resp
}

async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    match authenticate(&headers, &state).await {
        Ok(auth) => Json(json!({ "role": auth.role, "actor": auth.actor })).into_response(),
        Err(r) => r,
    }
}

#[derive(Deserialize)]
struct PairCreateBody {
    #[serde(default = "default_role")]
    role: String,
}

fn default_role() -> String {
    "contributor".into()
}

async fn create_pair(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<PairCreateBody>) -> Response {
    if let Err(r) = check_rate(&state, &headers, "pair-admin", 20).await {
        return r;
    }
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    if let Err(r) = check_csrf(&auth, &headers) {
        return r;
    }
    let role = match body.role.as_str() {
        "contributor" | "admin" => body.role,
        _ => return err(StatusCode::BAD_REQUEST, "invalid role"),
    };
    let code = format!("{}-{}", rand_token(4).to_uppercase(), rand_token(4).to_uppercase());
    let expires = now() + 600;
    {
        let conn = state.db.lock().await;
        if let Err(e) = conn.execute(
            "INSERT INTO pair_codes(code_hash, role, expires_at, used) VALUES (?1, ?2, ?3, 0)",
            params![hash_token(&code), role, expires],
        ) {
            return db_err(e);
        }
        audit(&conn, &auth.actor, "pair.create", &role);
    }
    Json(json!({ "code": code, "role": role, "expires_in": 600 })).into_response()
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    name: String,
}

async fn pair_device(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<PairBody>) -> Response {
    if let Err(r) = check_rate(&state, &headers, "pair", 10).await {
        return r;
    }
    let code_hash = hash_token(&body.code.trim().to_uppercase());
    let conn = state.db.lock().await;
    let row: Option<(String, i64, i64)> = match conn
        .query_row(
            "SELECT role, expires_at, used FROM pair_codes WHERE code_hash = ?1",
            params![code_hash],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
    {
        Ok(r) => r,
        Err(e) => return db_err(e),
    };
    let Some((role, expires_at, used)) = row else {
        return err(StatusCode::UNAUTHORIZED, "invalid pairing code");
    };
    if used != 0 || expires_at < now() {
        return err(StatusCode::UNAUTHORIZED, "expired pairing code");
    }
    let token = rand_token(64);
    let device_id = rand_token(12);
    let _ = conn.execute("UPDATE pair_codes SET used = 1 WHERE code_hash = ?1", params![hash_token(&body.code.trim().to_uppercase())]);
    if let Err(e) = conn.execute(
        "INSERT INTO devices(id, name, role, token_hash, created_at, revoked) VALUES (?1, ?2, ?3, ?4, ?5, 0)",
        params![device_id, body.name, role, hash_token(&token), now()],
    ) {
        return db_err(e);
    }
    audit(&conn, &format!("device:{}", device_id), "pair", &role);
    Json(json!({ "device_id": device_id, "token": token, "role": role })).into_response()
}

async fn meta(State(state): State<Arc<AppState>>) -> Response {
    let conn = state.db.lock().await;
    let version = current_version(&conn).unwrap_or(0);
    let mut channels = serde_json::Map::new();
    for ch in ["stable", "beta", "dev"] {
        if let Ok(Some((id, manifest))) = latest_release(&conn, ch) {
            if let Ok(m) = serde_json::from_str::<Value>(&manifest) {
                channels.insert(ch.to_string(), json!({ "release_id": id, "quest_version": m.get("quest_version"), "created_at": m.get("created_at") }));
            }
        }
    }
    Json(json!({
        "server": "iqquests",
        "schema": 1,
        "public_key": state.signer.public_base64(),
        "public_key_alg": "RSA-SHA256",
        "working_version": version,
        "channels": channels
    }))
    .into_response()
}

async fn health() -> Response {
    Json(json!({ "ok": true })).into_response()
}

async fn pull(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    let _ = auth;
    let conn = state.db.lock().await;
    let version = match current_version(&conn) {
        Ok(v) => v,
        Err(e) => return db_err(e),
    };
    let doc = match load_doc(&conn, version) {
        Ok(d) => d,
        Err(e) => return db_err(e),
    };
    Json(json!({ "version": version, "doc": doc })).into_response()
}

async fn working(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    let conn = state.db.lock().await;
    let version = match current_version(&conn) {
        Ok(v) => v,
        Err(e) => return db_err(e),
    };
    let doc = match load_doc(&conn, version) {
        Ok(d) => d,
        Err(e) => return db_err(e),
    };
    Json(json!({ "version": version, "doc": doc })).into_response()
}

#[derive(Deserialize)]
struct PushBody {
    base_version: i64,
    message: String,
    doc: Value,
    #[serde(default)]
    channel: Option<String>,
}

async fn push(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<PushBody>) -> Response {
    if let Err(r) = check_rate(&state, &headers, "push", 30).await {
        return r;
    }
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if let Err(r) = check_csrf(&auth, &headers) {
        return r;
    }
    let admin = auth.role == "admin";
    let warnings = match validate_doc(&body.doc) {
        Ok(w) => w,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let conn = state.db.lock().await;
    let server_version = match current_version(&conn) {
        Ok(v) => v,
        Err(e) => return db_err(e),
    };
    let base_doc = if body.base_version <= 0 {
        None
    } else {
        match load_doc(&conn, body.base_version) {
            Ok(d) => Some(d),
            Err(_) => return err(StatusCode::CONFLICT, "unknown base_version"),
        }
    };
    let server_doc = match load_doc(&conn, server_version) {
        Ok(d) => d,
        Err(e) => return db_err(e),
    };
    let merged_doc = if server_version == body.base_version || body.base_version == 0 && server_version == 0 {
        body.doc.clone()
    } else if body.base_version > server_version {
        return err(StatusCode::CONFLICT, "base_version is ahead of server");
    } else {
        let Some(base_doc) = base_doc else { return err(StatusCode::CONFLICT, "missing base snapshot") };
        let (b, c, s) = match (parse_doc(&base_doc), parse_doc(&body.doc), parse_doc(&server_doc)) {
            (Ok(b), Ok(c), Ok(s)) => (b, c, s),
            _ => return err(StatusCode::BAD_REQUEST, "invalid quest document"),
        };
        match merge_entities(&b, &c, &s, admin) {
            Ok(merged) => match build_doc(&merged) {
                Ok(d) => d,
                Err(e) => return err(StatusCode::BAD_REQUEST, &e),
            },
            Err(conflicts) => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "conflict", "conflicts": conflicts, "version": server_version })),
                )
                    .into_response();
            }
        }
    };
    let version = match store_doc(&conn, &merged_doc, &body.message, &auth.actor) {
        Ok(v) => v,
        Err(e) => return internal(e),
    };
    let requested_channel = body.channel.as_deref().unwrap_or(if admin { "stable" } else { "beta" });
    let channel = if admin && matches!(requested_channel, "stable" | "beta" | "dev") {
        requested_channel
    } else {
        "beta"
    };
    let release = match build_release(&state.data_dir, &state.signer, version, &merged_doc, channel, &auth.actor, &body.message) {
        Ok(r) => r,
        Err(e) => return internal(e),
    };
    let (release_id, manifest) = release;
    let manifest_text = match serde_json::to_string(&manifest) {
        Ok(t) => t,
        Err(e) => return internal(e.to_string()),
    };
    if let Err(e) = conn.execute(
        "INSERT OR REPLACE INTO releases(id, channel, version, manifest, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![release_id, channel, version, manifest_text, now(), auth.actor],
    ) {
        return db_err(e);
    }
    if let Err(e) = conn.execute(
        "INSERT OR REPLACE INTO channels(channel, release_id) VALUES (?1, ?2)",
        params![channel, release_id],
    ) {
        return db_err(e);
    }
    audit(&conn, &auth.actor, "push", &format!("version={} release={} channel={}", version, release_id, channel));
    Json(json!({
        "version": version,
        "doc": merged_doc,
        "release_id": release_id,
        "channel": channel,
        "manifest": manifest,
        "warnings": warnings
    }))
    .into_response()
}

#[derive(Deserialize)]
struct EditBody {
    base_version: i64,
    message: String,
    doc: Value,
    #[serde(default)]
    publish: bool,
    #[serde(default)]
    channel: Option<String>,
}

async fn edit_working(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<EditBody>) -> Response {
    if let Err(r) = check_rate(&state, &headers, "edit", 120).await {
        return r;
    }
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    if let Err(r) = check_csrf(&auth, &headers) {
        return r;
    }
    let warnings = match validate_doc(&body.doc) {
        Ok(w) => w,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e),
    };
    let conn = state.db.lock().await;
    let server_version = match current_version(&conn) {
        Ok(v) => v,
        Err(e) => return db_err(e),
    };
    if body.base_version != server_version {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "stale version", "version": server_version })),
        )
            .into_response();
    }
    let version = match store_doc(&conn, &body.doc, &body.message, &auth.actor) {
        Ok(v) => v,
        Err(e) => return internal(e),
    };
    let mut release_id = None;
    let mut channel_out = None;
    if body.publish {
        let channel = match body.channel.as_deref() {
            Some("stable") | Some("beta") | Some("dev") => body.channel.clone().unwrap(),
            _ => "stable".to_string(),
        };
        let (rid, manifest) = match build_release(&state.data_dir, &state.signer, version, &body.doc, &channel, &auth.actor, &body.message) {
            Ok(r) => r,
            Err(e) => return internal(e),
        };
        let manifest_text = match serde_json::to_string(&manifest) {
            Ok(t) => t,
            Err(e) => return internal(e.to_string()),
        };
        if let Err(e) = conn.execute(
            "INSERT OR REPLACE INTO releases(id, channel, version, manifest, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![rid, channel, version, manifest_text, now(), auth.actor],
        ) {
            return db_err(e);
        }
        if let Err(e) = conn.execute(
            "INSERT OR REPLACE INTO channels(channel, release_id) VALUES (?1, ?2)",
            params![channel, rid],
        ) {
            return db_err(e);
        }
        audit(&conn, &auth.actor, "publish", &format!("version={} release={} channel={}", version, rid, channel));
        release_id = Some(rid);
        channel_out = Some(channel);
    }
    audit(&conn, &auth.actor, "edit", &format!("version={} {}", version, body.message));
    Json(json!({
        "version": version,
        "release_id": release_id,
        "channel": channel_out,
        "warnings": warnings
    }))
    .into_response()
}

#[derive(Deserialize)]
struct BuildReleaseBody {
    #[serde(default = "default_channel")]
    channel: String,
    #[serde(default)]
    notes: String,
    version: Option<i64>,
}

fn default_channel() -> String {
    "stable".into()
}

async fn publish_release(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<BuildReleaseBody>) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    if let Err(r) = check_csrf(&auth, &headers) {
        return r;
    }
    if !matches!(body.channel.as_str(), "stable" | "beta" | "dev") {
        return err(StatusCode::BAD_REQUEST, "invalid channel");
    }
    let conn = state.db.lock().await;
    let version = match body.version {
        Some(v) => v,
        None => match current_version(&conn) {
            Ok(v) => v,
            Err(e) => return db_err(e),
        },
    };
    let doc = match load_doc(&conn, version) {
        Ok(d) => d,
        Err(e) => return db_err(e),
    };
    let (rid, manifest) = match build_release(&state.data_dir, &state.signer, version, &doc, &body.channel, &auth.actor, &body.notes) {
        Ok(r) => r,
        Err(e) => return internal(e),
    };
    let manifest_text = match serde_json::to_string(&manifest) {
        Ok(t) => t,
        Err(e) => return internal(e.to_string()),
    };
    if let Err(e) = conn.execute(
        "INSERT OR REPLACE INTO releases(id, channel, version, manifest, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![rid, body.channel, version, manifest_text, now(), auth.actor],
    ) {
        return db_err(e);
    }
    if let Err(e) = conn.execute(
        "INSERT OR REPLACE INTO channels(channel, release_id) VALUES (?1, ?2)",
        params![body.channel, rid],
    ) {
        return db_err(e);
    }
    audit(&conn, &auth.actor, "publish", &format!("version={} release={} channel={}", version, rid, body.channel));
    Json(json!({ "release_id": rid, "channel": body.channel, "manifest": manifest })).into_response()
}

async fn promote_release(State(state): State<Arc<AppState>>, headers: HeaderMap, Path(id): Path<String>, Json(body): Json<Value>) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    if let Err(r) = check_csrf(&auth, &headers) {
        return r;
    }
    let channel = body.get("channel").and_then(|v| v.as_str()).unwrap_or("stable");
    if !matches!(channel, "stable" | "beta" | "dev") {
        return err(StatusCode::BAD_REQUEST, "invalid channel");
    }
    let conn = state.db.lock().await;
    if let Err(e) = conn.execute(
        "INSERT OR REPLACE INTO channels(channel, release_id) VALUES (?1, ?2)",
        params![channel, id],
    ) {
        return db_err(e);
    }
    audit(&conn, &auth.actor, "promote", &format!("release={} channel={}", id, channel));
    Json(json!({ "ok": true, "release_id": id, "channel": channel })).into_response()
}

async fn list_releases(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    let conn = state.db.lock().await;
    let mut stmt = match conn.prepare("SELECT id, channel, version, created_at, created_by FROM releases ORDER BY version DESC, created_at DESC") {
        Ok(s) => s,
        Err(e) => return db_err(e),
    };
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "channel": row.get::<_, String>(1)?,
            "version": row.get::<_, i64>(2)?,
            "created_at": row.get::<_, i64>(3)?,
            "created_by": row.get::<_, String>(4)?
        }))
    });
    let items: Vec<Value> = match rows {
        Ok(r) => r.filter_map(|x| x.ok()).collect(),
        Err(e) => return db_err(e),
    };
    Json(json!({ "releases": items })).into_response()
}

async fn audit_list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    if auth.role != "admin" {
        return err(StatusCode::FORBIDDEN, "admin role required");
    }
    let conn = state.db.lock().await;
    let mut stmt = match conn.prepare("SELECT actor, action, detail, created_at FROM audit ORDER BY id DESC LIMIT 200") {
        Ok(s) => s,
        Err(e) => return db_err(e),
    };
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "actor": row.get::<_, String>(0)?,
            "action": row.get::<_, String>(1)?,
            "detail": row.get::<_, String>(2)?,
            "created_at": row.get::<_, i64>(3)?
        }))
    });
    let items: Vec<Value> = match rows {
        Ok(r) => r.filter_map(|x| x.ok()).collect(),
        Err(e) => return db_err(e),
    };
    Json(json!({ "events": items })).into_response()
}

async fn get_channel(State(state): State<Arc<AppState>>, Path(channel): Path<String>) -> Response {
    if !matches!(channel.as_str(), "stable" | "beta" | "dev") {
        return err(StatusCode::NOT_FOUND, "unknown channel");
    }
    let conn = state.db.lock().await;
    match latest_release(&conn, &channel) {
        Ok(Some((_, manifest))) => match serde_json::from_str::<Value>(&manifest) {
            Ok(v) => ([(header::CACHE_CONTROL, "public, max-age=30")], Json(v)).into_response(),
            Err(e) => internal(e.to_string()),
        },
        Ok(None) => err(StatusCode::NOT_FOUND, "channel has no release"),
        Err(e) => db_err(e),
    }
}

async fn get_release_manifest(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let conn = state.db.lock().await;
    match release_manifest(&conn, &id) {
        Ok(Some((_, manifest))) => match serde_json::from_str::<Value>(&manifest) {
            Ok(v) => ([(header::CACHE_CONTROL, "public, max-age=31536000, immutable")], Json(v)).into_response(),
            Err(e) => internal(e.to_string()),
        },
        Ok(None) => err(StatusCode::NOT_FOUND, "release not found"),
        Err(e) => db_err(e),
    }
}

async fn get_release_snapshot(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return err(StatusCode::BAD_REQUEST, "invalid release id");
    }
    let conn = state.db.lock().await;
    match release_manifest(&conn, &id) {
        Ok(Some(_)) => {}
        Ok(None) => return err(StatusCode::NOT_FOUND, "release not found"),
        Err(e) => return db_err(e),
    }
    drop(conn);
    let path = state.data_dir.join("releases").join(&id).join("snapshot.zip");
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/zip".to_string()),
                (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_string()),
            ],
            Bytes::from(bytes),
        )
            .into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, &format!("snapshot unavailable: {}", e)),
    }
}

async fn validate_endpoint(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let auth = match authenticate(&headers, &state).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    let _ = auth;
    let doc = body.get("doc").cloned().unwrap_or(body);
    match validate_doc(&doc) {
        Ok(warnings) => Json(json!({ "ok": true, "warnings": warnings })).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, &e),
    }
}

fn init_db(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS working_versions (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             doc TEXT NOT NULL,
             message TEXT NOT NULL,
             actor TEXT NOT NULL,
             created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS releases (
             id TEXT PRIMARY KEY,
             channel TEXT NOT NULL,
             version INTEGER NOT NULL,
             manifest TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             created_by TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS channels (
             channel TEXT PRIMARY KEY,
             release_id TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS devices (
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             role TEXT NOT NULL,
             token_hash TEXT NOT NULL UNIQUE,
             created_at INTEGER NOT NULL,
             revoked INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS pair_codes (
             code_hash TEXT PRIMARY KEY,
             role TEXT NOT NULL,
             expires_at INTEGER NOT NULL,
             used INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS sessions (
             token_hash TEXT PRIMARY KEY,
             role TEXT NOT NULL,
             device_id TEXT,
             expires_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS audit (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             actor TEXT NOT NULL,
             action TEXT NOT NULL,
             detail TEXT NOT NULL,
             created_at INTEGER NOT NULL
         );",
    )
}

fn parse_args() -> (Option<PathBuf>, Option<PathBuf>, bool) {
    let mut import = None;
    let mut resources = None;
    let mut force = false;
    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--import" => import = args.next().map(PathBuf::from),
            "--resources" => resources = args.next().map(PathBuf::from),
            "--force-import" => force = true,
            _ => {}
        }
    }
    (import, resources, force)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = PathBuf::from(env::var("IQQUESTS_DATA_DIR").unwrap_or_else(|_| "data".into()));
    let web_dir = PathBuf::from(env::var("IQQUESTS_WEB_DIR").unwrap_or_else(|_| "web".into()));
    let bind: SocketAddr = env::var("IQQUESTS_BIND")
        .unwrap_or_else(|_| "127.0.0.1:8090".into())
        .parse()?;
    let admin_password = env::var("IQQUESTS_ADMIN_PASSWORD").unwrap_or_else(|_| {
        eprintln!("WARNING: IQQUESTS_ADMIN_PASSWORD not set; using development password 'admin'");
        "admin".into()
    });
    std::fs::create_dir_all(&data_dir)?;
    let conn = Connection::open(data_dir.join("iqquests.db"))?;
    init_db(&conn)?;
    let signer = Signer::load_or_create(&data_dir).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    let state = Arc::new(AppState {
        db: Mutex::new(conn),
        data_dir: data_dir.clone(),
        signer,
        admin_password,
        rate: Mutex::new(HashMap::new()),
    });

    let (import_dir, resources_dir, force) = parse_args();
    if let Some(dir) = import_dir {
        let conn = state.db.lock().await;
        let current = current_version(&conn)?;
        if current == 0 || force {
            let doc = import_folder(&dir).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let warnings = validate_doc(&doc).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            for w in warnings {
                eprintln!("import warning: {}", w);
            }
            if let Some(res) = resources_dir {
                if res.is_dir() {
                    let target = data_dir.join("resources");
                    std::fs::create_dir_all(&target)?;
                    for entry in walkdir::WalkDir::new(&res).into_iter().filter_map(|e| e.ok()) {
                        if entry.file_type().is_file() {
                            let rel = entry.path().strip_prefix(&res)?;
                            let dest = target.join(rel);
                            if let Some(p) = dest.parent() {
                                std::fs::create_dir_all(p)?;
                            }
                            std::fs::copy(entry.path(), dest)?;
                        }
                    }
                }
            }
            let version = store_doc(&conn, &doc, "import", "import").map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let (rid, manifest) = build_release(&data_dir, &state.signer, version, &doc, "stable", "import", "import")
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            conn.execute(
                "INSERT OR REPLACE INTO releases(id, channel, version, manifest, created_at, created_by) VALUES (?1, 'stable', ?2, ?3, ?4, 'import')",
                params![rid, version, serde_json::to_string(&manifest)?, now()],
            )?;
            conn.execute("INSERT OR REPLACE INTO channels(channel, release_id) VALUES ('stable', ?1)", params![rid])?;
            println!("Imported version {} as release {}", version, rid);
        }
    }
    if env::var("IQQUESTS_IMPORT_ONLY").as_deref() == Ok("1") {
        return Ok(());
    }

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/v1/meta", get(meta))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/me", get(me))
        .route("/api/auth/pair", post(pair_device))
        .route("/api/admin/pair", post(create_pair))
        .route("/api/v1/quests/pull", get(pull))
        .route("/api/v1/quests/working", get(working))
        .route("/api/v1/quests/push", post(push))
        .route("/api/v1/quests/edit", post(edit_working))
        .route("/api/v1/quests/validate", post(validate_endpoint))
        .route("/api/v1/releases", get(list_releases))
        .route("/api/v1/releases/build", post(publish_release))
        .route("/api/v1/releases/{id}/promote", post(promote_release))
        .route("/api/v1/audit", get(audit_list))
        .route("/quests/channels/{channel}", get(get_channel))
        .route("/quests/releases/{id}/manifest.json", get(get_release_manifest))
        .route("/quests/releases/{id}/snapshot", get(get_release_snapshot))
        .fallback_service(
            ServeDir::new(&web_dir).not_found_service(ServeFile::new(web_dir.join("index.html"))),
        )
        .layer(RequestBodyLimitLayer::new(64 * 1024 * 1024))
        .with_state(state.clone());

    println!("iqquests listening on {}", bind);
    let listener = tokio::net::TcpListener::bind(bind).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
