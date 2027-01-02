# 202701100910_passkeys

Adds the table of the passkeys of a person, and `auth_bridge_entry` also holds the short-lived passkey requests (ALY-404). Nothing is
filled in. A passkey belongs to one host (`rp_id`) and counts only where `PASSKEY_RP_ID` has that value.

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only; deletes every passkey |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
