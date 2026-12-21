# Deploying the Artham HR App to a cloud VM (Azure or AWS)

Plain Linux VM, no containers. The app is a single Node process with a SQLite file and an encrypted file store, so
the VM's disk is the database: it needs backups and must never be a shared or ephemeral disk.

## 1. VM and network

- Ubuntu 22.04/24.04 LTS, 2 vCPU / 4 GB is plenty. Node **24** (the app uses `node:sqlite`; minimum 22.13).
- Firewall / security group: allow **443** (and 80 for certificate issue) from the internet or, better, only from the
  office IP range / VPN. **Do not open the app port (3000).** SSH (22) only from known addresses, key-based login.
- A DNS name (for example `hr.<company-domain>`) pointing at the VM.

## 2. Install

```bash
sudo adduser --system --group --home /opt/artham-hr hrapp
sudo apt-get install -y git caddy         # Node 24 from NodeSource or nvm, system-wide
sudo -u hrapp git clone https://github.com/Artham-Finance/unmaze-HR.git /opt/artham-hr/app
cd /opt/artham-hr/app && sudo -u hrapp npm ci --omit=dev=false   # tsx is needed to run
```

## 3. Configuration (`/opt/artham-hr/app/.env`, mode 600, owner hrapp)

```
NODE_ENV=production
PORT=3000
TRUST_PROXY=1
DATA_DIR=/opt/artham-hr/data
DATA_KEY=<openssl rand -base64 32>
AUDIT_KEY=<openssl rand -base64 32>
SESSION_IDLE_MINUTES=15
SESSION_ABSOLUTE_HOURS=8
COMPANY_TZ=Asia/Kolkata
```

- `DATA_KEY` / `AUDIT_KEY` are **required** in production and must be stored somewhere safe outside the VM as well
  (password manager / Key Vault / Secrets Manager). Lose them and the encrypted files and the audit chain are unreadable.
- Keep `.env` and the data folder out of git (already ignored).

## 4. Run as a service (`/etc/systemd/system/artham-hr.service`)

```
[Unit]
Description=Artham HR App
After=network.target

[Service]
User=hrapp
WorkingDirectory=/opt/artham-hr/app
EnvironmentFile=/opt/artham-hr/app/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning --import tsx src/server.ts
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/opt/artham-hr/data

[Install]
WantedBy=multi-user.target
```

`sudo systemctl enable --now artham-hr`

## 5. HTTPS (Caddy, `/etc/caddy/Caddyfile`)

```
hr.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Caddy gets and renews the certificate automatically. The app is told `TRUST_PROXY=1`, so cookies are marked secure.

## 6. First data

Decision needed before go-live:

- **Fresh start**: run `npm run seed` once on the VM (sample data) or import the real employee database with
  `npm run import:employees`, then create HR users and force password changes.
- **Move today's data from the PC**: copy `hr.sqlite`, its `files/` folder and the **keys it was written with** to the
  VM data folder. The data on the PC was written with the local development keys in `data/dev-keys.json`, so those
  exact key values must be placed in `DATA_KEY` / `AUDIT_KEY`, otherwise existing files and the audit chain will not
  verify. Transfer over SSH/SCP only, never by email or chat, then delete the copies on the PC if it is no longer the
  system of record. Afterwards run `npm run verify-audit`.

## 7. Backups and checks

- Nightly snapshot of `/opt/artham-hr/data` (cloud disk snapshot or encrypted copy to a separate storage account).
  The app also writes `data/backups/` before each bulk upload; those are on the same disk, so they are not a backup.
- After each deploy: `npm test`, `npm run verify-audit`, check `/healthz` returns `ok`, sign in.
- Update: `git pull && npm ci && sudo systemctl restart artham-hr`.
