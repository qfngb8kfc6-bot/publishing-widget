# Database backups and restore

Supabase Free has no backups. The **Database backup** workflow (`.github/workflows/db-backup.yml`) runs every
night at **03:00 UTC** (and whenever you start it by hand). It:

1. dumps the production database's `public` schema (every app table, including `schema_migrations`) with
   `pg_dump` 17 in compressed custom format, without owners or grants;
2. refuses the backup if `pg_dump` fails, the dump is empty, a core table is missing, or `publishers` /
   `schema_migrations` have no rows;
3. encrypts it with gpg (symmetric, AES256) using your passphrase, checks that it decrypts, and deletes the
   unencrypted copy;
4. uploads the encrypted file and its SHA-256 checksum as a workflow artifact, **kept for 14 days**.

The script is `scripts/db-backup.sh`. Nothing secret is ever printed: GitHub masks both secrets, and the workflow
also masks every part of the connection string (user, password, host).

> This repository is public. Its workflow logs are public, and logged-in GitHub users can download its artifacts.
> That is why only the encrypted file is uploaded, and why the passphrase must be long and random. Without the
> passphrase, a backup is unreadable — to anyone, including you.

## 1. One-time setup: two repository secrets

In GitHub, open **Settings → Secrets and variables → Actions → New repository secret**
(https://github.com/qfngb8kfc6-bot/publishing-widget/settings/secrets/actions) and add:

### `SUPABASE_DB_URL`

The **Session pooler** connection string of the production Supabase project:

1. Supabase dashboard → your production project → **Connect** (top bar).
2. Choose **Session pooler** (not "Direct connection", not "Transaction pooler").
3. Copy the URI. It looks like
   `postgresql://postgres.<project-ref>:[YOUR-PASSWORD]@aws-0-<region>.pooler.supabase.com:5432/postgres`.
4. Replace `[YOUR-PASSWORD]` with the database password. If the password contains characters such as `@ : / ? # %`,
   URL-encode them (for example `@` → `%40`).

Why the Session pooler: GitHub's runners only have IPv4, and Supabase's direct connection host is IPv6-only on Free.
The Transaction pooler (port 6543) does not suit `pg_dump`. If Render's `DATABASE_URL` is already the Session pooler
URI, you can paste the same value.

Don't reset the database password just for this: a reset also breaks Render's `DATABASE_URL` until you update it.

### `BACKUP_PASSPHRASE`

A long random passphrase (the script refuses anything under 20 characters). Generate one on your Mac:

```bash
openssl rand -base64 32
```

**Save it in your password manager before adding it to GitHub.** GitHub never shows a secret again, and every
backup needs it to be decrypted. If you ever change it, keep the old one until the older backups have expired
(14 days).

## 2. Run it and check

- The schedule only runs from `main`, so it starts after this change is merged.
- To run it now: **Actions → Database backup → Run workflow** (branch `main`).
- A good run ends with `db-backup: dump ok: N tables, N rows, … bytes` and an artifact named
  `db-backup-<date>` on the run's summary page.
- A failed scheduled run is emailed to you by GitHub (default notification settings) and shows a red ✗ in Actions.
- GitHub pauses scheduled workflows in a public repository after 60 days without any commits. If that happens,
  Actions shows a banner on the workflow: click **Enable workflow**.
- Try a restore (section 3) into a scratch Supabase project once after setup, and then every few months.

## 3. Restore

These steps restore into a **new, empty Supabase project**. Never restore on top of the production database: the
restore expects empty tables and stops at the first conflict.

### 3.1 Tools (once, on your Mac)

```bash
brew install postgresql@17 gnupg
```

```bash
echo 'export PATH="$(brew --prefix postgresql@17)/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
```

```bash
pg_restore --version
```

The last command must say 17 or higher: a dump made by `pg_dump` 17 cannot be read by older versions.

### 3.2 Download the backup

1. GitHub → **Actions → Database backup** → open the run you want (the latest green one, or the last one before
   the problem happened).
2. Under **Artifacts**, click `db-backup-<date>`. A zip file downloads.
3. Unzip it into a new folder and open a terminal there:

```bash
mkdir -p ~/restore && cd ~/restore && unzip ~/Downloads/db-backup-*.zip
```

You now have `publishing-widget-db-<date>.dump.gpg` and `publishing-widget-db-<date>.dump.gpg.sha256`.

### 3.3 Check and decrypt

```bash
shasum -a 256 -c publishing-widget-db-*.dump.gpg.sha256
```

It must print `OK`. Then decrypt (gpg asks for `BACKUP_PASSPHRASE`):

```bash
gpg --output restore.dump --decrypt publishing-widget-db-*.dump.gpg
```

A wrong passphrase ends with `decryption failed: Bad session key` and writes nothing. Look inside if you like:

```bash
pg_restore --list restore.dump | grep "TABLE DATA"
```

### 3.4 Create the new Supabase project

1. Supabase dashboard → **New project**. Use the same region as before; set and save a new database password.
2. When it is ready: **Connect → Session pooler**, copy the URI and put the new password in it.
3. Keep it out of your shell history by typing it at a hidden prompt:

```bash
read -rs NEW_DB_URL && export NEW_DB_URL
```

(paste the URI, press Enter — nothing is shown).

### 3.5 Restore

A new Supabase project already has a `public` schema, so leave out the dump's own "create schema public" entries:

```bash
pg_restore --list restore.dump | grep -v -E ' SCHEMA - public | COMMENT - SCHEMA public ' > restore.list
```

```bash
pg_restore --use-list restore.list --no-owner --no-privileges --single-transaction --exit-on-error --dbname "$NEW_DB_URL" restore.dump
```

No output means success. `--single-transaction` means it either restores everything or nothing: if it stops with an
error, the new database is left empty, so you can fix the cause and run the same command again.

### 3.6 Check the restored data

```bash
psql "$NEW_DB_URL" -c "select (select count(*) from publishers) as publishers, (select count(*) from reports) as reports, (select count(*) from report_recommendations) as recommendations, (select count(*) from schema_migrations) as migrations"
```

`publishers` should be the number of publishers you run, and `migrations` the number of files in `db/migrations`.

### 3.7 Point the app at the restored database

1. Render → the service → **Environment** → set `DATABASE_URL` to the new project's Session pooler URI → **Save**.
2. Redeploy. The start command runs `db:migrate` as usual; `schema_migrations` came with the backup, so already
   applied migrations are not run again.
3. Open https://discovery.ldsystems.uk, generate a test briefing, and check the admin's publishers.
4. Then update the GitHub secret `SUPABASE_DB_URL` to the new project's URI, so the nightly backup follows it.

Publisher API keys are not in the database (they are environment variables referenced by `secretRef`), so they
need no restore.

### 3.8 Clean up

The decrypted dump holds reader data (companies, job titles, report contents). Delete it when you are done:

```bash
rm -f ~/restore/restore.dump ~/restore/restore.list && unset NEW_DB_URL
```

## What is and is not in a backup

- **Included:** everything in the `public` schema: publishers (manifests), reports and recommendations, report
  generations, feedback, analytics events, catalogue snapshots, stored article texts, and `schema_migrations`.
- **Not included:** Supabase's own schemas (auth, storage, …; the app does not use them), database roles and
  passwords, and anything outside the database (environment variables, publisher API keys).
- **Kept:** 14 days of nightly backups as workflow artifacts. Older ones are deleted by GitHub automatically.
