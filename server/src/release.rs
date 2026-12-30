use crate::model::{gzip_doc, validate_doc, write_snapshot_zip};
use base64::Engine;
use rsa::pkcs1v15::SigningKey;
use rsa::pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey};
use rsa::signature::{SignatureEncoding, Signer as _};
use rsa::RsaPrivateKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Signer {
    key: RsaPrivateKey,
    pub public_der: Vec<u8>,
}

impl Signer {
    pub fn load_or_create(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        let key_path = data_dir.join("signing_key.pk8");
        let key = if key_path.is_file() {
            let der = fs::read(&key_path).map_err(|e| e.to_string())?;
            RsaPrivateKey::from_pkcs8_der(&der).map_err(|e| e.to_string())?
        } else {
            let mut rng = rand::rngs::OsRng;
            let key = RsaPrivateKey::new(&mut rng, 2048).map_err(|e| e.to_string())?;
            let der = key.to_pkcs8_der().map_err(|e| e.to_string())?;
            fs::write(&key_path, der.as_bytes()).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
            }
            key
        };
        let public_der = key
            .to_public_key()
            .to_public_key_der()
            .map_err(|e| e.to_string())?
            .as_bytes()
            .to_vec();
        Ok(Self { key, public_der })
    }

    pub fn public_base64(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(&self.public_der)
    }

    pub fn sign_payload(&self, payload: &str) -> String {
        let signing = SigningKey::<Sha256>::new(self.key.clone());
        let sig = signing.sign(payload.as_bytes());
        base64::engine::general_purpose::STANDARD.encode(sig.to_bytes())
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn payload_string(
    schema: i64,
    release_id: &str,
    channel: &str,
    quest_version: i64,
    snapshot_sha256: &str,
    snapshot_size: i64,
    quest_doc_sha256: &str,
    created_at: i64,
    min_mod_version: &str,
) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}",
        schema,
        release_id,
        channel,
        quest_version,
        snapshot_sha256,
        snapshot_size,
        quest_doc_sha256,
        created_at,
        min_mod_version
    )
}

pub fn build_release(
    data_dir: &Path,
    signer: &Signer,
    version: i64,
    doc: &Value,
    channel: &str,
    _created_by: &str,
    notes: &str,
) -> Result<(String, Value), String> {
    validate_doc(doc)?;
    let gz = gzip_doc(doc)?;
    let quest_doc_sha = sha256_hex(&gz);
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let resources = data_dir.join("resources");
    let resources_arg = if resources.is_dir() { Some(resources.as_path()) } else { None };
    let release_id = format!("r{:06}", version);
    let rel_dir = data_dir.join("releases").join(&release_id);
    let snapshot_path = rel_dir.join("snapshot.zip");
    write_snapshot_zip(&snapshot_path, &gz, resources_arg)?;
    let snapshot_bytes = fs::read(&snapshot_path).map_err(|e| e.to_string())?;
    let snapshot_sha = sha256_hex(&snapshot_bytes);
    let snapshot_size = snapshot_bytes.len() as i64;
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let schema = 1i64;
    let min_mod_version = "3.8.86";
    let payload = payload_string(
        schema,
        &release_id,
        channel,
        version,
        &snapshot_sha,
        snapshot_size,
        &quest_doc_sha,
        created_at,
        min_mod_version,
    );
    let signature = signer.sign_payload(&payload);
    let manifest = json!({
        "schema": schema,
        "release_id": release_id,
        "channel": channel,
        "quest_version": version,
        "created_at": created_at,
        "min_mod_version": min_mod_version,
        "quest_doc_sha256": quest_doc_sha,
        "snapshot_sha256": snapshot_sha,
        "snapshot_size": snapshot_size,
        "snapshot_url": format!("/quests/releases/{}/snapshot", release_id),
        "notes": notes,
        "signature": signature
    });
    let _ = fs::write(rel_dir.join("manifest.json"), serde_json::to_vec(&manifest).map_err(|e| e.to_string())?);
    Ok((release_id, manifest))
}
