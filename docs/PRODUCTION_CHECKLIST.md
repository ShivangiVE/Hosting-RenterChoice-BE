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
