# 202610260500_invite_codes

Invite codes and the count of invitations; only an HMAC of an invited email is stored (ALY-247).

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
