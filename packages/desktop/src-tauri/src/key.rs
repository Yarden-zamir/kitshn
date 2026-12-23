use crate::{Result, VERIFY};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Serialize, Deserialize, Clone)]
pub struct Device {
    pub algorithm: String,
    pub spki: String,
    reference: String,
}
impl Device {
    pub fn fingerprint(&self) -> String {
        B64.encode(Sha256::digest(
            serde_json::to_vec(&[&self.algorithm, &self.spki]).unwrap(),
        ))
    }
    pub fn create() -> Result<Self> {
        let (algorithm, spki, reference) = platform::create()?;
        Ok(Self {
            algorithm: algorithm.into(),
            spki: B64.encode(spki),
            reference,
        })
    }
    pub fn sign(&self, nonce: &str) -> Result<String> {
        let challenge: [u8; 32] = B64
            .decode(nonce)
            .map_err(|_| VERIFY)?
            .try_into()
            .map_err(|_| VERIFY)?;
        Ok(B64.encode(platform::sign(&self.reference, &challenge)?))
    }
    pub fn remove(&self) -> Result<()> {
        platform::remove(&self.reference)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    extern "C" {
        fn kitshn_enclave(
            key: *const u8,
            size: usize,
            nonce: *const u8,
            out: *mut u8,
            capacity: usize,
        ) -> usize;
    }
    pub fn create() -> Result<(&'static str, Vec<u8>, String)> {
        let mut out = [0; 2048];
        // Swift checks the buffer capacity and returns DER P-256 SPKI (91 bytes) then wrapped material.
        let n = unsafe {
            kitshn_enclave(
                std::ptr::null(),
                0,
                std::ptr::null(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        if n <= 91 {
            return Err(VERIFY.into());
        }
        Ok(("ES256", out[..91].to_vec(), B64.encode(&out[91..n])))
    }
    pub fn sign(reference: &str, nonce: &[u8; 32]) -> Result<Vec<u8>> {
        let key = B64.decode(reference).map_err(|_| VERIFY)?;
        let mut out = [0; 64];
        let n = unsafe {
            kitshn_enclave(
                key.as_ptr(),
                key.len(),
                nonce.as_ptr(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        if n != 64 {
            return Err(VERIFY.into());
        }
        Ok(out.to_vec())
    }
    pub fn remove(_: &str) -> Result<()> {
        Ok(())
    } // Clearing wrapped material retires the key.
}

#[cfg(windows)]
mod platform {
    use super::*;
    use windows::{
        core::HSTRING,
        Security::{Credentials::*, Cryptography::CryptographicBuffer},
        Storage::Streams::DataReader,
    };
    fn bytes(buffer: windows::Storage::Streams::IBuffer) -> windows::core::Result<Vec<u8>> {
        let mut data = vec![0; buffer.Length()? as usize];
        DataReader::FromBuffer(&buffer)?.ReadBytes(&mut data)?;
        Ok(data)
    }
    pub fn create() -> Result<(&'static str, Vec<u8>, String)> {
        let name = format!("Kitshn-{}", uuid::Uuid::new_v4());
        let request = || -> windows::core::Result<_> {
            let result = KeyCredentialManager::RequestCreateAsync(
                &HSTRING::from(name.as_str()),
                KeyCredentialCreationOption::FailIfExists,
            )?
            .get()?;
            bytes(
                result
                    .Credential()?
                    .RetrievePublicKeyWithDefaultBlobType()?,
            )
        };
        match request() {
            Ok(spki) => Ok(("RS256", spki, name)),
            Err(_) => {
                let _ = remove(&name);
                Err(VERIFY.into())
            }
        }
    }
    pub fn sign(reference: &str, nonce: &[u8; 32]) -> Result<Vec<u8>> {
        let request = || -> windows::core::Result<_> {
            let key = KeyCredentialManager::OpenAsync(&HSTRING::from(reference))?
                .get()?
                .Credential()?;
            let result = key
                .RequestSignAsync(&CryptographicBuffer::CreateFromByteArray(nonce)?)?
                .get()?;
            bytes(result.Result()?)
        };
        request().map_err(|_| VERIFY)
    }
    pub fn remove(reference: &str) -> Result<()> {
        KeyCredentialManager::DeleteAsync(&HSTRING::from(reference))
            .and_then(|task| task.get())
            .map_err(|_| VERIFY)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fingerprint_and_bad_challenge() {
        let key = Device {
            algorithm: "ES256".into(),
            spki: "abc".into(),
            reference: "unused".into(),
        };
        assert_eq!(
            key.fingerprint(),
            "4rdI8hatH7_8pQReiwhB9oUC1l5bshbozjLGTXIwlRE"
        );
        assert!(key.sign("abc").is_err());
    }
}
