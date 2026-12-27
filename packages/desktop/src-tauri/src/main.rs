#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod key;
mod store;
mod transport;

use key::Device;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
    AppHandle, Manager,
};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Mutex;
use transport::*;
use uuid::Uuid;

/// The text that the person reads: one of ours, or the reason that kitshn sent.
type Result<T> = std::result::Result<T, std::borrow::Cow<'static, str>>;
const INVALID: &str = "Kitshn could not confirm this request. Refresh and review it again.";
const RECONNECT: &str = "Session ended. Reconnect to the same account.";
const LINK: &str = "Link your trusted device to this session in Manage access.";
const VERIFY: &str = "Device verification did not finish. Try again or verify in the browser.";
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct Identity {
    origin: String,
    installation: String,
    member: String,
    email: String,
    kind: String,
}
impl Identity {
    fn validate(&self, site: &str, expected: Option<&Identity>) -> Result<()> {
        if self.kind != "person"
            || self.origin != site
            || self.member.is_empty()
            || self.email.is_empty()
            || self.installation.is_empty()
            || expected.is_some_and(|old| old != self)
        {
            return Err(
                "Different account or installation. Your saved connection is unchanged.".into(),
            );
        }
        Ok(())
    }
}
#[derive(Serialize, Deserialize, Clone)]
struct Login {
    person: Identity,
    signing_out: bool,
    token: String,
    handle: String,
    expires_at: u64,
    key: Option<Device>,
    version: Uuid,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: Uuid,
    #[serde(flatten)]
    person: Identity,
    version: Uuid,
    expires_at: u64,
    fingerprint: Option<String>,
}
impl Login {
    fn account(&self, id: Uuid) -> Account {
        Account {
            id,
            person: self.person.clone(),
            version: self.version,
            expires_at: self.expires_at,
            fingerprint: self.key.as_ref().map(Device::fingerprint),
        }
    }
}
struct Desktop {
    dir: PathBuf,
    homes: PathBuf,
    locks: Mutex<HashMap<Uuid, std::sync::Arc<Mutex<()>>>>,
    sockets: Mutex<HashMap<Uuid, (Uuid, tauri::async_runtime::JoinHandle<()>)>>,
}
impl Desktop {
    async fn watch(&self, id: Uuid, login: &Login, app: AppHandle) {
        let mut tasks = self.sockets.lock().await;
        if tasks.get(&id).is_some_and(|(v, _)| *v == login.version) {
            return;
        }
        if let Some((_, task)) = tasks.remove(&id) {
            task.abort()
        }
        let connection = login.clone();
        tasks.insert(
            id,
            (
                login.version,
                tauri::async_runtime::spawn(async move {
                    let duration =
                        Duration::from_millis(connection.expires_at.saturating_sub(now()));
                    let _ = tokio::time::timeout(duration, listen(&connection, &app, id)).await;
                }),
            ),
        );
    }
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Answer {
    request_id: String,
    row_id: String,
    nonce: String,
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    without: Option<String>,
}
fn review(inbox: &Inbox, reviewed: &Request, response: &Answer) -> Result<()> {
    if response.request_id == reviewed.id
        && reviewed.expires_at > now()
        && inbox.requests.contains(reviewed)
        && reviewed.rows.iter().any(|r| {
            !r.answered
                && r.id == response.row_id
                && r.nonce.as_ref() == Some(&response.nonce)
                && r.actions.contains(&response.action)
        })
    {
        Ok(())
    } else {
        Err(INVALID.into())
    }
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Refresh,
    Reconnect,
    SignOut,
    Prepare,
    CancelKey,
    Enroll {
        fingerprint: String,
    },
    Bind {
        fingerprint: String,
    },
    Revoking {
        kind: String,
        target: String,
    },
    Revoke {
        kind: String,
        target: String,
        seen: Option<String>,
        again: Option<bool>,
    },
    Disown {
        request: String,
    },
    Respond {
        reviewed: Box<Request>,
        response: Answer,
    },
}
#[derive(Deserialize)]
struct Challenge {
    nonce: String,
    purpose: String,
    expires: u64,
}
impl Login {
    async fn sign(
        &self,
        purpose: String,
        response: Option<&Answer>,
        requirement: Option<&str>,
    ) -> Result<Value> {
        let key = self.key.clone().ok_or(VERIFY)?;
        let mut body = json!({
            "purpose": purpose, "response": response,
            "key": {"algorithm": key.algorithm, "spki": key.spki}
        });
        if let Some(id) = requirement {
            body["requirement"] = json!(id);
        }
        let c: Challenge = self.call("challenge", body).await?;
        if c.purpose != purpose || c.expires <= now() || c.expires > self.expires_at {
            return Err(INVALID.into());
        }
        let nonce = c.nonce.clone();
        let signature = tauri::async_runtime::spawn_blocking(move || key.sign(&nonce))
            .await
            .map_err(|_| VERIFY)??;
        if c.expires <= now() {
            return Err(INVALID.into());
        }
        let mut proof =
            json!({"nonce":c.nonce,"purpose":purpose,"signature":signature,"response":response});
        if let Some(id) = requirement {
            proof["requirement"] = json!(id);
        }
        Ok(proof)
    }
}
#[tauri::command]
fn browser(origin: String, request: Option<String>) -> Result<()> {
    browse(&origin, request.as_deref())
}
fn enabled() -> Result<()> {
    if cfg!(feature = "identity") {
        Ok(())
    } else {
        Err("Desktop connections are disabled in this build. Open Kitshn in your browser.".into())
    }
}
#[tauri::command]
async fn accounts(state: tauri::State<'_, Desktop>) -> Result<(Vec<Account>, usize)> {
    enabled()?;
    let mut connections = Vec::new();
    let mut unavailable = 0;
    for id in store::ids(&state.dir)? {
        match store::load(&state.dir, id) {
            Ok(l) => connections.push(l.account(id)),
            Err(_) => unavailable += 1,
        }
    }
    Ok((connections, unavailable))
}
async fn authenticate(state: &Desktop, site: &str, old: Option<&Login>) -> Result<Login> {
    let token = login(&state.homes, site).await?;
    let c: Capabilities = post(site, &token, None, "capabilities", json!({"version":1,"device":if cfg!(windows) {"Kitshn Desktop on Windows"} else {"Kitshn Desktop on a Mac"}})).await?;
    c.person.validate(site, old.map(|o| &o.person))?;
    if c.expires_at <= now() || c.handle.is_empty() {
        return Err(RECONNECT.into());
    }
    Ok(Login {
        signing_out: false,
        person: c.person,
        token,
        handle: c.handle,
        expires_at: c.expires_at,
        key: old.and_then(|o| o.key.clone()),
        version: Uuid::new_v4(),
    })
}
#[tauri::command]
async fn connect(state: tauri::State<'_, Desktop>, site: String) -> Result<Account> {
    enabled()?;
    let site = origin(&site)?;
    let l = authenticate(&state, &site, None).await?;
    let id = Uuid::new_v4();
    store::save(&state.dir, id, &l)?;
    Ok(l.account(id))
}
// One fixed authenticated endpoint. The authority reconstructs the exact edit and
// requires the review binding before commit. Never accept a URL from the webview.
#[tauri::command]
async fn temporary(
    state: tauri::State<'_, Desktop>,
    id: Uuid,
    version: Uuid,
    body: Value,
) -> Result<Value> {
    enabled()?;
    let lock = state.locks.lock().await.entry(id).or_default().clone();
    let _guard = lock.lock().await;
    let l = store::load(&state.dir, id)?;
    if l.version != version || l.signing_out || l.expires_at <= now() {
        return Err(RECONNECT.into());
    }
    let inbox = l.snapshot().await?;
    if inbox.bound.is_some() && inbox.bound != l.key.as_ref().map(Device::fingerprint) {
        return Err(RECONNECT.into());
    }
    l.call("temporary", body).await
}
#[tauri::command]
async fn act(
    app: AppHandle,
    state: tauri::State<'_, Desktop>,
    id: Uuid,
    version: Uuid,
    action: Action,
) -> Result<Option<Snapshot>> {
    enabled()?;
    let lock = state.locks.lock().await.entry(id).or_default().clone();
    let _guard = lock.lock().await;
    let mut l = store::load(&state.dir, id)?;
    if l.version != version {
        return Err(RECONNECT.into());
    }
    if l.signing_out || matches!(action, Action::SignOut) {
        // A lost reply or restart may only resume logout for this login handle.
        if !l.signing_out {
            l.signing_out = true;
            store::save(&state.dir, id, &l)?;
        }
        if let Some((_, task)) = state.sockets.lock().await.remove(&id) {
            task.abort()
        }
        // After Access expiry the server no longer accepts this assertion or any handle bound to it.
        if l.expires_at > now() {
            l.commit("logout", json!({}))
                .await
                .map_err(|_| "Sign-out is pending. Refresh to retry with the original account.")?;
        }
        if let Some(key) = &l.key {
            key.remove()?
        }
        store::remove(&state.dir, id)?;
        return Ok(None);
    }
    if matches!(action, Action::Reconnect) {
        l = authenticate(&state, &l.person.origin, Some(&l)).await?;
    }
    let inbox = l.snapshot().await?;
    let fingerprint = l.key.as_ref().map(Device::fingerprint);
    let mut notice = None;
    let mut question = None;
    if inbox.bound.is_some() && inbox.bound != fingerprint {
        return Err(RECONNECT.into());
    }
    match action {
        Action::Refresh | Action::Reconnect => {
            if matches!(action, Action::Reconnect) {
                store::save(&state.dir, id, &l)?
            }
            state.watch(id, &l, app).await;
            return Ok(Some(Snapshot {
                account: l.account(id),
                inbox,
                notice: None,
                question: None,
            }));
        }
        Action::Prepare if l.key.is_none() => {
            l.key = Some(
                tauri::async_runtime::spawn_blocking(Device::create)
                    .await
                    .map_err(|_| VERIFY)??,
            );
            if let Err(e) = store::save(&state.dir, id, &l) {
                let _ = l.key.unwrap().remove();
                return Err(e);
            }
        }
        Action::CancelKey
            if !inbox
                .devices
                .iter()
                .any(|d| Some(&d.id) == fingerprint.as_ref()) =>
        {
            l.key.take().ok_or(INVALID)?.remove()?;
            store::save(&state.dir, id, &l)?;
        }
        Action::Enroll { fingerprint: fp }
            if Some(&fp) == fingerprint.as_ref() && inbox.bound.is_none() =>
        {
            let proof = l.sign(format!("register-native:{fp}"), None, None).await?;
            #[derive(Deserialize)]
            struct Review {
                review: String,
            }
            let review: Review = l.call("enroll", proof).await?;
            let mut url = reqwest::Url::parse(&l.person.origin).map_err(|_| INVALID)?;
            url.set_path("/op/passkey/identity/desktop");
            url.query_pairs_mut().append_pair("review", &review.review);
            open::that(url.as_str()).map_err(|_| VERIFY)?;
        }
        Action::Bind { fingerprint: fp }
            if Some(&fp) == fingerprint.as_ref()
                && inbox.bound.is_none()
                && inbox.devices.iter().any(|d| d.id == fp) =>
        {
            l.commit("bind", l.sign(format!("bind:{fp}"), None, None).await?)
                .await?;
        }
        Action::Revoking { kind, target } => {
            inbox.lists(&kind, &target)?;
            let question = match l
                .call::<Value>("revoking", json!({"kind":kind,"target":target}))
                .await
            {
                Ok(question) => Some(question),
                Err(error) if error == UNSUPPORTED => None,
                Err(error) => return Err(error),
            };
            return Ok(Some(Snapshot {
                account: l.account(id),
                inbox,
                notice: None,
                question,
            }));
        }
        Action::Revoke {
            kind,
            target,
            seen,
            again,
        } => {
            inbox.lists(&kind, &target)?;
            #[derive(Deserialize)]
            struct Done {
                accepted: bool,
                message: Option<String>,
                question: Option<Value>,
            }
            let mut body = json!({"kind":kind,"target":target});
            if let Some(seen) = seen {
                body["seen"] = seen.into();
            }
            if let Some(again) = again {
                body["again"] = again.into();
            }
            let done: Done = l.call("revoke", body).await?;
            if !done.accepted && done.question.is_none() {
                return Err(INVALID.into());
            }
            notice = done.message;
            question = done.question;
        }
        Action::Disown { request } => {
            if !inbox.requests.iter().any(|r| r.id == request) {
                return Err(INVALID.into());
            }
            #[derive(Deserialize)]
            struct Done {
                message: String,
            }
            let done: Done = l.call("disown", json!({"requestId":request})).await?;
            notice = Some(done.message);
        }
        Action::Respond { reviewed, response } => {
            review(&inbox, &reviewed, &response)?;
            if response.action == "verify"
                && inbox.bound.is_none()
                && inbox
                    .devices
                    .iter()
                    .any(|d| Some(&d.id) == fingerprint.as_ref())
            {
                return Err(LINK.into());
            }
            let body = match response.action.as_str() {
                "approve" | "deny" => {
                    // The own share of the person can ask for a verification before they answer.
                    #[derive(Deserialize)]
                    struct Needed {
                        requirements: Vec<Need>,
                    }
                    #[derive(Deserialize)]
                    struct Need {
                        id: String,
                    }
                    let needed: Needed =
                        l.call("requirements", json!({"response":response})).await?;
                    if !needed.requirements.is_empty() && inbox.bound.is_none() {
                        return Err(LINK.into());
                    }
                    for need in needed.requirements {
                        let purpose = format!("key:{}", inbox.bound.as_ref().ok_or(VERIFY)?);
                        let proof = l.sign(purpose, Some(&response), Some(&need.id)).await?;
                        l.commit("respond", proof).await?;
                    }
                    json!({"response":response})
                }
                "verify" => {
                    l.sign(
                        format!("key:{}", inbox.bound.ok_or(VERIFY)?),
                        Some(&response),
                        None,
                    )
                    .await?
                }
                _ => return Err(INVALID.into()),
            };
            l.commit("respond", body).await?;
        }
        _ => return Err(INVALID.into()),
    }
    Ok(Some(Snapshot {
        account: l.account(id),
        inbox: match (l.snapshot().await, notice.clone()) {
            (Ok(inbox), _) => inbox,
            // It worked and ended this login too, so its own words say more than "signed out".
            (Err(_), Some(done)) => return Err(done.into()),
            (Err(error), None) => return Err(error),
        },
        notice,
        question,
    }))
}

#[tauri::command]
fn notify(app: AppHandle) -> Result<()> {
    enabled()?;
    app.notification()
        .builder()
        .title("Kitshn")
        .body("Open your inbox to review a request.")
        .show()
        .map_err(|_| "System notifications are unavailable.".into())
}
fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            accounts, connect, act, temporary, browser, notify
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let root = app.path().app_local_data_dir()?;
            let homes = root.join("logins");
            if homes.exists() {
                std::fs::remove_dir_all(&homes)?
            }
            std::fs::create_dir_all(&homes)?;
            app.manage(Desktop {
                dir: root.join("connections"),
                homes,
                locks: Mutex::default(),
                sockets: Mutex::default(),
            });
            let handle = app.handle().clone();
            app.notification().on_action(move |_| show(&handle))?;
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Kitshn")
            .inner_size(440., 620.)
            .min_inner_size(340., 400.)
            .disable_drag_drop_handler()
            .on_navigation(|url| {
                matches!(
                    url.as_str(),
                    "tauri://localhost/index.html"
                        | "tauri://localhost/"
                        | "http://tauri.localhost/index.html"
                        | "http://tauri.localhost/"
                )
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()?;
            let handle = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = handle.hide();
                }
            });
            let inbox = MenuItem::with_id(app, "inbox", "Open inbox", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Kitshn", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&inbox, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "inbox" => show(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Cannot start Kitshn Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_person_only() {
        let mut p = Identity {
            kind: "person".into(),
            email: "a@example.org".into(),
            member: "m".into(),
            origin: "https://home.example".into(),
            installation: "i".into(),
        };
        let site = p.origin.clone();
        assert!(p.validate(&site, None).is_ok());
        let old = p.clone();
        p.member = "other".into();
        assert!(p.validate(&site, Some(&old)).is_err());
        p.kind = "machine".into();
        assert!(p.validate(&site, None).is_err());
        assert!(old.validate("https://another.example", None).is_err());
    }
}
#[test]
fn review_rejects_changes_and_duplicate_answers() {
    let request = json!({"id":"r","installation":"i","caller":"c","op":"run","target":"t","text":"review",
        "names":{"caller":"Kim","target":"Trip planner"},
        "effects":["before"],"expiresAt":now()+60000,"state":"pending",
        "rows":[{"id":"a","kind":"approval","label":"review","answered":false,"actions":["approve"],"nonce":"n"}]});
    let mut inbox:Inbox=serde_json::from_value(json!({
        "person":{"origin":"https://home.example","installation":"i","member":"m","email":"a@example.org","kind":"person"},
        "requests":[request],"devices":[],"temporary":[],"sessions":[],
        "token":"must not reach renderer"
    })).unwrap();
    assert!(!serde_json::to_string(&inbox)
        .unwrap()
        .contains("must not reach renderer"));
    let shown = serde_json::to_value(&inbox.requests[0]).unwrap();
    assert_eq!(shown["names"]["target"], "Trip planner");
    let reviewed = inbox.requests[0].clone();
    let mut answer = Answer {
        request_id: "r".into(),
        row_id: "a".into(),
        nonce: "n".into(),
        action: "approve".into(),
    };
    assert!(review(&inbox, &reviewed, &answer).is_ok());
    answer.nonce = "wrong".into();
    assert!(review(&inbox, &reviewed, &answer).is_err());
    answer.nonce = "n".into();
    let mut changed = request;
    changed["effects"] = json!(["after"]);
    inbox.requests[0] = serde_json::from_value(changed).unwrap();
    assert!(review(&inbox, &reviewed, &answer).is_err());
    inbox.requests[0] = reviewed.clone();
    inbox.requests[0].rows[0].answered = true;
    assert!(review(&inbox, &reviewed, &answer).is_err());
    inbox.requests.clear();
    assert!(review(&inbox, &reviewed, &answer).is_err());
}
