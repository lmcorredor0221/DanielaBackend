# Pedagogical regression fixtures

These files are extracted from previously recorded, synthetic demo workshops.
They preserve the pedagogical text and shapes needed to replay defects without
calling an external AI provider. The manifest records source and extracted
SHA-256 hashes. Unused operation, quota, accounting and actor metadata is omitted
at the outer record level. Checkpoint bindings needed by recovery tests remain
test data; no provider credential, private key or user result is included.

Tests create their own tenant/user context and signed receipts when needed.
Recorded content is not a published workshop and carries no human approval.
