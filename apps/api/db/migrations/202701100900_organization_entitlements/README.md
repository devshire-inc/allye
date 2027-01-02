# 202701100900_organization_entitlements

Keeps, for each organization, what its newest signed statement of the billing service says, and a request for fewer seats that is not
decided yet (ALY-380). Nothing is filled in: no organization gets another plan, limit or state. A row may exist without a statement,
when somebody only asked for a payment page. Issuer, audience, end and id of a statement are only in the stored statement itself.

| File | When |
|---|---|
| `00_schema.sql` | pre |
| `down.sql` | by hand only; stops while the table has rows |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
