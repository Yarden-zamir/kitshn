# Machine service tokens in Access, and v3 join/rekey routes

1. compileAccess: machine place leaves (externalId names a place card) compile into Access; attested sub-identities do not.
2. reconcile plan: resolve service token ids for token and place leaves; migrate diff test drops the machine allowed diff.
3. /join/exchange: redeem a join token, make the machine's service token and tunnel, write the place, answer sealed secrets.
4. Reset key + /join/rekey: rekey codes for a machine, redeemed by `kitshn rekey`.
5. Daemon v3: make the data folder before the link socket listens.
6. Docs: migration.md, architecture.md.
