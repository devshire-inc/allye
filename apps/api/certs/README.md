# Certificate of the database authority

`supabase-root-2021.cer` is the public root certificate of Supabase ("Supabase Root 2021 CA", valid until 2031-04-26),
from Supabase's public download. It is not a secret. Every connection of the API and of its scripts to a remote database
accepts only a server certificate that this authority signed.

SHA-256 fingerprint:

```text
80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA
```

Before a merge that changes the file, compare this fingerprint with the certificate that the Supabase dashboard offers
for both projects (Database settings, SSL configuration):

```bash
openssl x509 -in certs/supabase-root-2021.cer -noout -fingerprint -sha256 -subject -enddate
```

- The file ends in `.cer` because `.gitignore` leaves out `*.pem`, `*.key` and `*.crt`, and the upload to Railway
  respects `.gitignore`.
- Keep one certificate in the file: Prisma reads only the first one.
- If Supabase changes its authority, replace the file and this fingerprint in the same change.
