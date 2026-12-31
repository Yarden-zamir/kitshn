use crate::{now, Account, Identity, Login, Result, INVALID, RECONNECT};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::Path, time::Duration};
use tokio::time::timeout;

const BAD_ORIGIN: &str = "Enter the exact HTTPS origin, such as https://home.example.org.";
const LOGIN: &str = "Access login did not finish. Retry or open Kitshn in your browser.";
const OFFLINE: &str = "Cannot reach Kitshn. Check your connection and refresh before acting.";
const CHANGED: &str = "This review has changed. Refresh before acting.";
/// This kitshn does not know the route.
pub const UNSUPPORTED: &str = "Desktop is unavailable here. Open Kitshn in your browser.";
const HANDLE: &str = "Kitshn-Login";
/// `CLIENT_HEADER` and `CLIENT_VERSION` of packages/core/src/commands.ts.
const CLIENT: (&str, &str) = ("Kitshn-Client", "desktop/3");
pub fn origin(input: &str) -> Result<String> {
    let url = Url::parse(input).map_err(|_| BAD_ORIGIN)?;
    let canonical = url.origin().ascii_serialization();
    if url.scheme() != "https"
        || url.domain().is_none()
        || !(input == canonical || input == format!("{canonical}/"))
    {
        return Err(BAD_ORIGIN.into());
    }
    Ok(canonical)
}
pub fn browse(site: &str, request: Option<&str>) -> Result<()> {
    let mut url = Url::parse(&origin(site)?).map_err(|_| BAD_ORIGIN)?;
    if let Some(id) = request {
        if id.is_empty() || id == "." || id == ".." {
            return Err(INVALID.into());
        }
        url.path_segments_mut()
            .map_err(|_| INVALID)?
            .push("ask")
            .push(id);
        url.query_pairs_mut().append_pair("request", "1");
    }
    open::that(url.as_str()).map_err(|_| "Could not open the system browser.".into())
}
fn isolated(binary: &Path, home: &Path, site: &str) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(binary);
    c.args(["access", "login", "--no-verbose", "--auto-close", site])
        .env_clear()
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("APPDATA", home)
        .env("LOCALAPPDATA", home)
        .env("XDG_CONFIG_HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .current_dir(home)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        for k in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(v) = std::env::var_os(k) {
                c.env(k, v);
            }
        }
        c.creation_flags(0x08000000);
    }
    c
}
pub async fn login(root: &Path, site: &str) -> Result<String> {
    let exe = std::env::current_exe().map_err(|_| LOGIN)?;
    let binary = exe.with_file_name(if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    });
    access(&binary, root, site).await
}

async fn access(binary: &Path, root: &Path, site: &str) -> Result<String> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let home = builder.tempdir_in(root).map_err(|_| LOGIN)?;
    let output = timeout(
        Duration::from_secs(180),
        isolated(binary, home.path(), site).output(),
    )
    .await
    .map_err(|_| LOGIN)?
    .map_err(|_| LOGIN)?;
    home.close().map_err(|_| LOGIN)?;
    if !output.status.success() {
        return Err(LOGIN.into());
    }
    let jwt = std::str::from_utf8(&output.stdout)
        .map_err(|_| LOGIN)?
        .trim();
    if jwt.split('.').count() != 3
        || !jwt.split('.').all(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
    {
        return Err(LOGIN.into());
    }
    Ok(jwt.to_string())
}
pub async fn post<T: serde::de::DeserializeOwned>(
    site: &str,
    token: &str,
    handle: Option<&str>,
    op: &str,
    body: Value,
) -> Result<T> {
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| OFFLINE)?;
    let mut request = client
        .post(format!("{}/api/identity/{op}", origin(site)?))
        .header("cf-access-token", token)
        .header(CLIENT.0, CLIENT.1)
        .json(&body);
    if let Some(h) = handle {
        request = request.header(HANDLE, h)
    }
    let mut response = request.send().await.map_err(|_| OFFLINE)?;
    let status = response.status().as_u16();
    match status {
        200 | 403 | 409 => (),
        401 | 300..=399 => return Err(RECONNECT.into()),
        404 => return Err(UNSUPPORTED.into()),
        410 => return Err(CHANGED.into()),
        _ => return Err(OFFLINE.into()),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| OFFLINE)? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err(INVALID.into());
        }
        bytes.extend(chunk);
    }
    if status != 200 {
        return Err(reason(&bytes)
            .unwrap_or_else(|| (if status == 403 { RECONNECT } else { CHANGED }).into()));
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID.into())
}
/// The sentence with which kitshn refused, and what to do next.
fn reason(bytes: &[u8]) -> Option<std::borrow::Cow<'static, str>> {
    let body: Value = serde_json::from_slice(bytes).ok()?;
    let message = body["error"]["message"].as_str()?;
    Some(match body["error"]["next"].as_str() {
        Some(next) => format!("{message} {next}").into(),
        None => message.to_owned().into(),
    })
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub person: Identity,
    pub expires_at: u64,
    pub handle: String,
}
#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: String,
    pub installation: String,
    caller: String,
    origin_device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    login: Option<Value>,
    op: String,
    target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    names: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ran: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    why: Option<String>,
    text: String,
    effects: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<Value>,
    pub expires_at: u64,
    state: String,
    pub rows: Vec<Row>,
}
#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    kind: String,
    label: String,
    pub answered: bool,
    valid_until: Option<u64>,
    pub actions: Vec<String>,
    pub nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    without: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    label: String,
    pub expires_at: Option<u64>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inbox {
    person: Identity,
    pub requests: Vec<Request>,
    pub sessions: Vec<Grant>,
    pub devices: Vec<Grant>,
    pub bound: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub account: Account,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    /// What the person reads before they sign a login out. Missing from an older installation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<Value>,
    #[serde(flatten)]
    pub inbox: Inbox,
}
#[derive(Deserialize)]
pub struct Ack {
    pub accepted: bool,
}
impl Inbox {
    /// The person can only revoke what this login just listed.
    pub fn lists(&self, kind: &str, target: &str) -> Result<()> {
        let options = match kind {
            "devices" => &self.devices,
            "sessions" => &self.sessions,
            _ => return Err(INVALID.into()),
        };
        if options.iter().any(|g| g.id == target) {
            Ok(())
        } else {
            Err(INVALID.into())
        }
    }
}
impl Login {
    pub async fn call<T: serde::de::DeserializeOwned>(&self, op: &str, body: Value) -> Result<T> {
        post(
            &self.person.origin,
            &self.token,
            Some(&self.handle),
            op,
            body,
        )
        .await
    }
    pub async fn commit(&self, op: &str, body: Value) -> Result<()> {
        if self.call::<Ack>(op, body).await?.accepted {
            Ok(())
        } else {
            Err(INVALID.into())
        }
    }
    pub async fn snapshot(&self) -> Result<Inbox> {
        if self.expires_at <= now() {
            return Err(RECONNECT.into());
        }
        let mut inbox: Inbox = self.call("inbox", serde_json::json!({})).await?;
        if self.person != inbox.person
            || inbox
                .requests
                .iter()
                .any(|r| r.installation != self.person.installation)
        {
            return Err(INVALID.into());
        }
        inbox.requests.retain(|r| {
            r.state == "pending"
                && r.expires_at > now()
                && r.rows
                    .iter()
                    .any(|row| !row.answered && !row.actions.is_empty())
        });
        Ok(inbox)
    }
}
pub async fn listen(login: &Login, app: &tauri::AppHandle, id: uuid::Uuid) {
    use futures_util::StreamExt;
    use tauri::Emitter;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
    let refresh = || {
        let _ = app.emit_to("main", "refresh", id);
    };
    let mut delay = 2;
    while login.expires_at > now() {
        let Ok(mut request) = format!("wss://{}/api/identity/events", &login.person.origin[8..])
            .into_client_request()
        else {
            return;
        };
        let (Ok(jwt), Ok(handle)) = (login.token.parse(), login.handle.parse()) else {
            return;
        };
        request.headers_mut().insert("cf-access-token", jwt);
        request.headers_mut().insert("kitshn-login", handle);
        if let Ok(Ok((mut socket, _))) =
            timeout(Duration::from_secs(15), connect_async(request)).await
        {
            refresh();
            while let Some(Ok(frame)) = socket.next().await {
                if frame.is_close() {
                    break;
                }
                if frame.is_text() || frame.is_binary() {
                    refresh();
                    delay = 2;
                    tokio::time::sleep(Duration::from_millis(500)).await
                }
            }
            refresh();
        }
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(60);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_refusal_shows_the_reason_of_kitshn() {
        let body = br#"{"error":{"code":"refused","reason":"paused","message":"kitshn is paused.","next":"Resume it."}}"#;
        assert_eq!(reason(body).unwrap(), "kitshn is paused. Resume it.");
        assert_eq!(
            reason(br#"{"error":{"message":"Gone.","next":null}}"#).unwrap(),
            "Gone."
        );
        assert!(reason(br#"{"error":"unavailable"}"#).is_none());
        assert!(reason(b"<html>").is_none());
    }
    #[test]
    fn exact_site() {
        assert_eq!(
            origin("https://home.example/").unwrap(),
            "https://home.example"
        );
        for site in [
            "http://home.example",
            "https://user@home.example",
            "https://home.example/?secret",
            "https://home.example/#x",
            "https://home.example/../",
            "https://home.example\\@evil",
            "file:///tmp",
        ] {
            assert!(origin(site).is_err())
        }
    }
    #[test]
    fn environment_is_per_login() {
        let c = isolated(
            Path::new("/example"),
            Path::new("/fresh"),
            "https://home.example",
        );
        for name in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "XDG_CONFIG_HOME",
        ] {
            assert!(c
                .as_std()
                .get_envs()
                .any(|(key, value)| key == name && value == Some(std::ffi::OsStr::new("/fresh"))));
        }
    }
}

#[cfg(all(test, unix))]
#[tokio::test(flavor = "current_thread")]
async fn concurrent_logins_and_failed_exchange_clear_private_caches() {
    use std::{fs, os::unix::fs::PermissionsExt};
    let fixture = tempfile::tempdir().unwrap();
    let binary = fixture.path().join("mock-access");
    let homes = fixture.path().join("homes");
    fs::create_dir(&homes).unwrap();
    fs::write(
        &binary,
        r#"#!/bin/sh
set -eu
test "$1 $2 $3 $4" = "access login --no-verbose --auto-close"
test "$HOME" = "$USERPROFILE"
mkdir "$HOME/.cloudflared"
printf "synthetic" > "$HOME/.cloudflared/token"
case "$5" in
 https://a.example) echo a.fake.jwt ;;
 https://b.example) echo b.fake.jwt ;;
 *) echo "malformed" ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    let (a, b) = tokio::join!(
        access(&binary, &homes, "https://a.example"),
        access(&binary, &homes, "https://b.example")
    );
    assert_eq!(a.unwrap(), "a.fake.jwt");
    assert_eq!(b.unwrap(), "b.fake.jwt");
    assert!(access(&binary, &homes, "https://bad.example")
        .await
        .is_err());
    assert_eq!(fs::read_dir(&homes).unwrap().count(), 0);
}
