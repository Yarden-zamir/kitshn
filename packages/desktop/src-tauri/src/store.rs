// A random file name is the only public index. Each connection has an
// independent OS-protected key. Replacing the encrypted record is atomic.
use crate::{Login, Result};
use ring::{
    aead::*,
    rand::{SecureRandom, SystemRandom},
};
use std::{fs, io::Write, path::Path};
use uuid::Uuid;
const STORE: &str = "Cannot access protected storage. Unlock your account and retry.";
fn entry(id: Uuid) -> Result<keyring::Entry> {
    keyring::Entry::new("com.kitshn.desktop", &id.to_string()).map_err(|_| STORE.into())
}
fn key(raw: &[u8]) -> Result<LessSafeKey> {
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, raw).map_err(|_| STORE)?,
    ))
}
fn seal(id: Uuid, raw: &[u8], mut bytes: Vec<u8>) -> Result<Vec<u8>> {
    let mut nonce = [0; 12];
    SystemRandom::new().fill(&mut nonce).map_err(|_| STORE)?;
    key(raw)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(id.as_bytes()),
            &mut bytes,
        )
        .map_err(|_| STORE)?;
    bytes.extend(nonce);
    Ok(bytes)
}
fn open(id: Uuid, raw: &[u8], mut bytes: Vec<u8>) -> Result<Vec<u8>> {
    let n = bytes.len().checked_sub(12).ok_or(STORE)?;
    let (data, nonce) = bytes.split_at_mut(n);
    Ok(key(raw)?
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).map_err(|_| STORE)?,
            Aad::from(id.as_bytes()),
            data,
        )
        .map_err(|_| STORE)?
        .to_vec())
}
pub fn ids(dir: &Path) -> Result<Vec<Uuid>> {
    fs::create_dir_all(dir).map_err(|_| STORE)?;
    let mut ids = Vec::new();
    for file in fs::read_dir(dir).map_err(|_| STORE)? {
        if let Ok(id) = Uuid::parse_str(&file.map_err(|_| STORE)?.file_name().to_string_lossy()) {
            ids.push(id)
        }
    }
    Ok(ids)
}
pub fn load(dir: &Path, id: Uuid) -> Result<Login> {
    let raw = entry(id)?.get_secret().map_err(|_| STORE)?;
    let bytes = fs::read(dir.join(id.to_string())).map_err(|_| STORE)?;
    serde_json::from_slice(&open(id, &raw, bytes)?).map_err(|_| STORE.into())
}
pub fn save(dir: &Path, id: Uuid, login: &Login) -> Result<()> {
    let path = dir.join(id.to_string());
    let item = entry(id)?;
    let raw = if path.try_exists().map_err(|_| STORE)? {
        item.get_secret().map_err(|_| STORE)?
    } else {
        let mut raw = vec![0; 32];
        SystemRandom::new().fill(&mut raw).map_err(|_| STORE)?;
        item.set_secret(&raw).map_err(|_| STORE)?;
        raw
    };
    let bytes = seal(id, &raw, serde_json::to_vec(login).map_err(|_| STORE)?)?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| STORE)?;
    file.write_all(&bytes).map_err(|_| STORE)?;
    file.as_file().sync_all().map_err(|_| STORE)?;
    file.persist(path).map_err(|_| STORE)?;
    Ok(())
}
pub fn remove(dir: &Path, id: Uuid) -> Result<()> {
    fs::remove_file(dir.join(id.to_string())).map_err(|_| STORE)?;
    entry(id)?.delete_credential().map_err(|_| STORE.into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn connection_swap_truncation_and_tampering() {
        let id = Uuid::new_v4();
        let mut sealed = seal(id, &[0; 32], b"private".to_vec()).unwrap();
        assert_eq!(open(id, &[0; 32], sealed.clone()).unwrap(), b"private");
        assert!(open(Uuid::new_v4(), &[0; 32], sealed.clone()).is_err());
        assert!(open(id, &[1; 32], sealed.clone()).is_err());
        assert!(open(id, &[0; 32], vec![0; 5]).is_err());
        sealed[0] ^= 1;
        assert!(open(id, &[0; 32], sealed).is_err());
    }
}
