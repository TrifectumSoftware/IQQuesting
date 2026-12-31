# IQQuesting Quest Service

Rust service for the quest database, push/pull workflow, signed release distribution and web dashboard.

## Run locally

```bash
cd server
IQQUESTS_ADMIN_PASSWORD=admin \
IQQUESTS_DATA_DIR=/tmp/iqquests-data \
IQQUESTS_WEB_DIR=$PWD/web \
IQQUESTS_BIND=127.0.0.1:8091 \
./target/debug/iqquests-server \
  --import ~/Projects/IQ-Edition-Pack/content/IQ-Edition-Pack/config/betterquesting/DefaultQuests \
  --resources ~/Projects/IQ-Edition-Pack/content/IQ-Edition-Pack/config/betterquesting/resources
```

Dashboard: `http://127.0.0.1:8091/`

## In-game developer flow

- Admin creates a pairing code in the dashboard/API:
  `POST /api/admin/pair {"role":"contributor"}` with admin session cookie.
- Developer pairs: `/bq_admin quests pair <code> [name]`
- Pull latest: `/bq_admin quests pull`
- Edit locally in the normal quest editor.
- Push to origin: `/bq_admin quests push [message]`
- Check/apply player update: `/bq_admin quests check`, `/bq_admin quests apply`
- Roll back remote snapshot: `/bq_admin quests rollback`
- Status: `/bq_admin quests status`

## Distribution

- `GET /quests/channels/{stable|beta|dev}`
- `GET /quests/releases/{id}/manifest.json`
- `GET /quests/releases/{id}/snapshot`
- Manifests are RSA-SHA256 signed; the mod verifies the signature with `remote.Public Key` in `config/betterquesting.cfg`.
- On world start the mod checks the configured channel before loading default quests, verifies hashes/signature, backs up the previous snapshot and applies the new one atomically.

## Deployment (MSI)

`server/deploy/install.sh` builds a release binary, installs it under `/opt/server-projects/iqquests`, creates a low-priority systemd service (`CPUQuota=80%`, `MemoryMax=512M`), and prints the Caddy/Cloudflare routing step.

```bash
IQQUESTS_ADMIN_PASSWORD='...' \
IQQUESTS_IMPORT_DIR='/path/to/DefaultQuests' \
IQQUESTS_RESOURCES_DIR='/path/to/resources' \
server/deploy/install.sh
```

Public key for pack config is served by `GET /api/v1/meta` and also saved in `data/signing_key.pk8` (keep the private key backed up and private).
