# Production checklist

## GuardDuty Malware Protection (S3 virus scan)

Advertising uploads are not virus-scanned (`MALWARE_SCAN_SKIP_FOLDERS` in
`src/config/featureFlags.js`). GuardDuty must be limited to the scanned folders,
otherwise AWS still scans, and bills for, advertising.

- [ ] In the protection plan of the bucket, set these object prefixes only
      (AWS allows up to 5 per bucket):
  - `uploads/Repair/`
  - `uploads/documents/`
  - `uploads/avatars/`
  - `uploads/forms/`
- [ ] Do not leave the prefix list empty: an empty list scans the whole bucket,
      including `uploads/advertising/`.
- [ ] Keep the prefixes and `MALWARE_SCAN_SKIP_FOLDERS` in step. A folder the app
      scans but GuardDuty doesn't cover never gets a result: its files stay
      pending and are marked failed after 30 minutes.
- [ ] When a new upload folder is added, either add its prefix here or add the
      folder to `MALWARE_SCAN_SKIP_FOLDERS`.

## Virus scanning

Env vars are set in the hosting dashboard. Code flags are in
`src/config/featureFlags.js`: they need a deploy and are the same in every
environment. Never write secret values in this file.

- [ ] **`MALWARE_SCAN_PROVIDER`** (env)
  - Dev: `fake` → Production: `guardduty`
  - If missed: unset means `none`, so nothing is scanned. `fake` only looks for
    the EICAR test string. With `USE_S3=true` and enforcement on, both stop the
    server from starting. Any other value also stops it.
- [ ] **`MALWARE_SCAN_FAKE_DELAY_MS`** (env)
  - Dev: optional, default `5000` → Production: remove
  - If missed: harmless, only the fake provider reads it.
- [ ] **`MALWARE_SCAN_ENFORCE`** (code flag)
  - Dev: `true` → Production: `false` for a log-only first period if wanted
    (watch `file_scan_would_block`), then `true`
  - If `false`: verdicts are only recorded and logged, infected files are still
    served and not deleted.
  - Before `true`: the mobile app must handle 409 `FILE_SCANNING` and
    410 `FILE_BLOCKED`, otherwise it shows broken files.
  - On switching to `true`: verdicts recorded while it was off are acted on
    (infected files deleted, alerts sent).
- [ ] **`MALWARE_SCAN_SKIP_FOLDERS`** (code flag)
  - Dev: `["advertising"]` → Production: the same
  - If it differs from the GuardDuty prefixes: see the GuardDuty section above.
    A folder added here is served without any scan.
- [ ] **Env vars the `guardduty` provider needs** (through `storageService`):
      `USE_S3=true`, `AWS_REGION`, `AWS_S3_BUCKET`, `AWS_ACCESS_KEY_ID`,
      `AWS_SECRET_ACCESS_KEY`; optional `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`
      (see Storage)
  - If missed: the server does not start.
- [ ] **Tagging is enabled in the protection plan before any upload**
  - Dev: not used → Production: on
  - If missed: no `GuardDutyMalwareScanStatus` tag, so every file stays pending
    and is marked failed after 30 minutes (blocked when enforcing).
- [ ] **IAM permissions of the app's access key**
  - Dev: not used → Production: the policy below, nothing more (replace
    `BUCKET`; add `kms:Decrypt` and `kms:GenerateDataKey` on the key if the
    bucket uses SSE-KMS)
  - If `s3:GetObjectTagging` is missing: no verdict can be read, files fail after
    30 minutes.
  - If `s3:ListBucket` is missing: S3 answers 403 instead of 404 for a missing
    file, so the scan retries for 30 minutes instead of failing at once.
  - Do **not** grant `s3:PutObjectTagging` or `s3:PutObjectVersionTagging`: a
    leaked key could then mark its own file as clean.

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Action": [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:GetObjectTagging"
        ],
        "Resource": "arn:aws:s3:::BUCKET/uploads/*"
      },
      {
        "Effect": "Allow",
        "Action": "s3:ListBucket",
        "Resource": "arn:aws:s3:::BUCKET"
      }
    ]
  }
  ```

- [ ] **GuardDuty's own role** (separate from the app's key)
  - Dev: not used → Production: created from the AWS template
    (<https://docs.aws.amazon.com/guardduty/latest/ug/malware-protection-s3-iam-policy-prerequisite.html>)
  - If wrong: objects are tagged `ACCESS_DENIED` or not at all, and are blocked.
- [ ] **Bucket versioning**
  - Dev: not used → Production: decide; if it is on, add a lifecycle rule that
    expires noncurrent versions
  - If missed: deleting an infected file only adds a delete marker, the infected
    version stays in the bucket.
- [ ] **No rows left from the fake provider.** Check (read only):
      `db.filescans.countDocuments({ provider: "fake" })`
  - Dev: many → Production: `0`
  - If missed: `clean` rows stay clean without a real scan, and `pending` rows of
    objects without a tag become failed after 30 minutes.
- [ ] **One-off scan of existing files**
  - Dev: not needed → Production: once, after the protection plan is on
  - GuardDuty scans new objects only. Copying the existing files into the bucket
    after the plan is on gets them scanned (one pass is billed). For objects
    already in the bucket, check the current AWS options (copy onto themselves,
    or on-demand scan).
  - The app does **not** pick these results up: files without a `FileScan` row
    are always served, and there is no script for this yet. List objects tagged
    `THREATS_FOUND` and remove them by hand.
  - If missed: an infected older file stays downloadable.
- [ ] **EICAR smoke test** (staging first; use a machine whose antivirus allows it)
  - Use a 68-byte EICAR `.txt` file. SHA-256:
    `275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f`
  - Upload it to a work order. Expect 409 `FILE_SCANNING`, then 410
    `FILE_BLOCKED`, the file gone from the bucket, one `file_blocked` audit
    entry, one alert to the uploader and one to the Admins.
  - Upload a clean file: opens after the scan. Upload an advertising image:
    shows immediately.
  - If missed: a wrong tag, role or prefix is only noticed by users.

## Storage

- [ ] **`USE_S3`** (env)
  - Dev: unset (files in local `uploads/`) → Production: `true`
  - If missed: files go to the server's disk and are lost on redeploy unless a
    persistent disk is attached. `guardduty` refuses to start.
- [ ] **`AWS_REGION`, `AWS_S3_BUCKET`, `AWS_ACCESS_KEY_ID`,
      `AWS_SECRET_ACCESS_KEY`** (env)
  - Dev: unset → Production: the production bucket and a key used only here
  - If one is missing: the server does not start. Wrong bucket: files of another
    environment are read, overwritten or deleted. `AWS_REGION` is also the
    fallback region for SES email.
- [ ] **`S3_SIGNED_URL_EXPIRES`** (env, seconds)
  - Dev: unset, `300` → Production: unset or `300` (also used for local links)
  - If too high: a link still works long after access was removed. Invalid or
    zero: `300`.
- [ ] **`S3_ENDPOINT`** (env)
  - Dev: only for a local S3 such as MinIO → Production: unset
  - If missed: files go to that server instead of AWS.
- [ ] **`S3_FORCE_PATH_STYLE`** (env)
  - Dev: `true` only with MinIO → Production: unset
  - If missed: requests use path-style addressing.
- [ ] **Bucket: block all public access**
  - Dev: not used → Production: on
  - If missed: files can be read without the app's checks.
- [ ] **Existing local files copied to the bucket under the same keys**
      (`uploads/…`)
  - Dev: not needed → Production: before switching
  - If missed: older files are not found.

The server refuses to start when:

- `USE_S3=true` and the AWS packages are not installed
- `USE_S3=true` and one of the four AWS variables above is missing
- `MALWARE_SCAN_PROVIDER` is not `none`, `fake` or `guardduty`
- `MALWARE_SCAN_PROVIDER=guardduty` without `USE_S3=true`
- `MALWARE_SCAN_ENFORCE` is `true`, `USE_S3=true` and the provider is not
  `guardduty`

`NODE_ENV` plays no part in these checks.

## Signed file access

- [ ] **`FILE_ACCESS_ENFORCE_FOLDERS`** (code flag): all six folders
      `Repair/invoices`, `documents`, `Repair/workOrders`,
      `Repair/serviceAgreements`, `Repair/tasks`, `Repair/todos`
  - Dev: all six → Production: all six, once the mobile app uses signed links
  - If a folder is missing: a user without access still gets a link (only
    `file_access_would_deny` is logged), and its files are served at `/uploads`
    without login.
- [ ] **`FILE_URL_SECRET`** (env)
  - Dev: its own value → Production: a new random value (32+ bytes) for each
    environment
  - If missing: links are signed with a key derived from `JWT_SECRET` (one
    warning). Shared between environments: a link signed in one is accepted in
    the other. Different between two servers of one environment: links fail.
- [ ] **`SERVER_PUBLIC_URL`** (env)
  - Dev: `http://localhost:5000` → Production: the public `https://` address of
    the API
  - If missing: opening a locally stored file fails. Wrong: links point to the
    wrong server. With S3 it is still used for files left on local disk.
- [ ] **`FRONTEND_URL`**, or `CLIENT_URL` as fallback (env)
  - Dev: `http://localhost:5173` → Production: the public `https://` address of
    the web app
  - If missing: opening a protected `/uploads` link shows "File not found"
    instead of the login page, password-reset links fail and invite links are
    broken.

## Sessions

- [ ] **`SIGNOUT_ALL_ON_PASSWORD_CHANGE`** (env)
  - Dev: unset or `true` → Production: `true` (exactly this text)
  - If missed: a password change ends web sessions only. Mobile tokens stay valid
    for up to 90 days, so a stolen phone or token keeps working.
- [ ] **`JWT_SECRET`** (env)
  - Dev: its own value → Production: a different long random value for each
    environment
  - If shared: a token from one environment is accepted in the other when the
    user id exists there. If changed later: everyone is signed out.

- [ ] **Before deploy: run the two read-only inactive-user/portfolio checks on
      production**
  - Deactivated users are signed out as soon as this is deployed, and owners with
    portfolios but none Active when the script below is applied.
  - If missed: someone who still works with a deactivated account is locked out
    without warning.
- [ ] **After deploy: run `revokeLockedOutOwners.js`** (dry-run, then `--apply`)
  - `node scripts/revokeLockedOutOwners.js`, check the counts, then
    `node scripts/revokeLockedOutOwners.js --apply`
  - If missed: owners locked out before this release keep using older mobile
    tokens for up to 90 days.

## General

- [ ] **`NODE_ENV`** (env)
  - Dev: `development` → Production: `production`
  - If missed: errors that reach the global handler show their internal message
    instead of "Something went wrong". `GET /api/health` shows the current value.
- [ ] **Secrets only in the hosting dashboard**
  - Dev: local `.env` (git-ignored) → Production: dashboard only, never in the
    repository, this file, tickets or chat
  - If missed: a leaked secret has to be replaced everywhere it is used.
- [ ] **Master Admin created by `npm run seed:admin`**
  - Dev: seeded default → Production: change its password and email right after
    seeding
  - If missed: the default login is readable in the source code.

## Chat (clerk ↔ owner, vendor ↔ RC)

Rules and details are in `docs/chat.md`. The scripts below are dry runs by
default; check the counts, then run them again with `--apply`. They never delete.

- [ ] **IR building / unit change updates clerk chats** (code fix)
  - Dev: open item → Production: fixed and released before chats go live
  - If missed: when an inspection request moves to another building or unit, the
    old building's owner keeps access to its clerk chat and the new owner has none.
- [ ] **Chat indexes** (scripts, before or right after deploy)
  - `node scripts/createClerkChatIndexes.js` and
    `node scripts/createVendorChatIndexes.js`, then `--apply` if they list
    missing indexes
  - If missed: chat lists and the WO / SA chat tab scan the conversations
    collection and get slow as it grows.
- [ ] **Chat data sync** (scripts, right after deploy)
  - `node scripts/syncClerkChatAssignees.js` and
    `node scripts/syncVendorChatStaff.js`, then `--apply` if they list chats
  - If missed: clerk chats of reassigned inspection requests stay with the old
    clerk, and older vendor chats are missing their Internal Team / Office Admin
    staff (they can still open them from the WO / SA page).
- [ ] **Mobile app released first**
  - Dev: not needed → Production: the app version with the clerk-chat screens,
    the owner inbox and the vendor RC-role change is live
  - If missed: owners don't see clerk chats in the app, and vendors see new RC
    chats labelled as tenant chats.
- [ ] **Chat notification email**
  - Dev: as is → Production: no change needed
  - Clerk-chat notifications never send email (forced off on the server).
    Vendor-chat email is off by default; users can turn it on in settings.

## Rollback

Code flags need a deploy; env vars need a restart. The order matters: with
`USE_S3=true`, setting the provider to `none` while enforcement is on stops the
server from starting.

- [ ] **`MALWARE_SCAN_ENFORCE`** → `false`: files are served again at once,
      scanning continues in log-only mode. Deleted infected files do not come
      back. **Do this first.**
- [ ] **`MALWARE_SCAN_PROVIDER`** → `none`: scanning stops completely, files
      uploaded meanwhile have no row and are not scanned later. Only after
      enforcement is off.
- [ ] **`MALWARE_SCAN_SKIP_FOLDERS`** → remove the folder: new uploads are scanned
      again, earlier ones are not. Add the GuardDuty prefix too.
- [ ] **`USE_S3`** → unset: only with the provider not `guardduty`. Files stored in
      S3 are not found until they are copied back.
- [ ] **`FILE_ACCESS_ENFORCE_FOLDERS`** → remove the folder: log-only for that
      folder, its files are public at `/uploads` again.
- [ ] **`FILE_URL_SECRET`** → replace: open links stop working, new ones work.
      Links last 5 minutes by default.
- [ ] **`SIGNOUT_ALL_ON_PASSWORD_CHANGE`** → unset: new password changes end web
      sessions only. Tokens already rejected stay rejected.
- [ ] **`JWT_SECRET`** → replace only if it leaked: everyone is signed out.

## After deploy, in this order

1. [ ] The server started. Log shows `Storage provider: s3` and no
       `FILE_URL_SECRET is not set` or `NOT really scanned` warning (the first
       warning only appears once a file link is signed).
2. [ ] `GET /api/health` returns `"env": "production"`.
3. [ ] Log in on web and mobile.
4. [ ] Upload a clean file to a work order: it opens after the scan.
5. [ ] Upload an advertising image: it shows immediately.
6. [ ] Open a file as a user without access: 404. Open its `/uploads` address
       without login: login page.
7. [ ] EICAR smoke test (see Virus scanning).
8. [ ] No growing number of stuck files (read only):
       `db.filescans.countDocuments({ status: "pending" })`, and look at
       `failed` and `unsupported`.
9. [ ] Change the password of a test user: the web and mobile sessions end.
10. [ ] Watch the log for `file_scan_result`, `file_access_denied` and
        `File scan check failed` during the first day.
11. [ ] Chat smoke test: a clerk messages an owner and the owner replies (web and
        mobile); a vendor messages RC on a work order and an Internal Team user
        of that office gets the notification and can reply from the WO
        Communication tab.
