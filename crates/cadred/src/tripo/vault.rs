//! No plaintext fallback. Tests inject an in-memory vault and never touch Keychain.
use super::{fail, Result};
pub(super) trait Vault: Send + Sync {
    fn read(&self) -> Result<Option<Vec<u8>>>;
    fn write(&self, value: Option<&[u8]>) -> Result<()>;
}
pub(super) struct Keychain(pub String);
#[cfg(target_os = "macos")]
impl Vault for Keychain {
    fn read(&self) -> Result<Option<Vec<u8>>> {
        match security_framework::passwords::get_generic_password("ai.cadre.tripo", &self.0) {
            Ok(value) => Ok(Some(value)),
            Err(e) if e.code() == -25300 => Ok(None),
            Err(_) => Err(fail(
                "TRIPO_VAULT",
                "Unlock macOS Keychain to connect your Tripo account.",
            )),
        }
    }
    fn write(&self, value: Option<&[u8]>) -> Result<()> {
        use security_framework::passwords::{delete_generic_password, set_generic_password};
        let result = match value {
            Some(value) => set_generic_password("ai.cadre.tripo", &self.0, value),
            None => delete_generic_password("ai.cadre.tripo", &self.0),
        };
        result.or_else(|e| if value.is_none() && e.code() == -25300 {Ok(())} else {Err(e)})
            .map_err(|_| fail("TRIPO_VAULT", "Unlock macOS Keychain to save or forget the Tripo session. No plaintext copy was written."))
    }
}
#[cfg(not(target_os = "macos"))]
impl Vault for Keychain {
    fn read(&self) -> Result<Option<Vec<u8>>> {
        let _ = &self.0;
        Err(fail(
            "TRIPO_PLATFORM",
            "Tripo membership sign-in currently requires the local macOS desktop.",
        ))
    }
    fn write(&self, _: Option<&[u8]>) -> Result<()> {
        self.read().map(|_| ())
    }
}
