# Exact temporary file-size exception

The normal `npm run lint` file-size check retains its existing ceiling and ratchet.
No exception is enabled by default. This optional path requires a separately
approved owner policy exception; implementing or porting it does not approve one.

For an attended qualification with an already approved receipt, the explicit
checker option is `--release-exception-receipt <absolute-external-json-path>`.
The programmatic equivalent is `runFileSizeCheck({ releaseExceptionReceipt })`.
It cannot be combined with `--update` or `--seed`. Normal baseline updating and
all other lint commands remain unchanged. Automatic CI and manual dispatch with an empty receipt retain plain `npm run lint`.
An explicitly attended `workflow_dispatch` may supply the optional nonsecret
`file_size_exception_receipt` JSON input. Its separate step passes JSON through
an environment value to `tools/run-release-lint.mjs`, never shell interpolation.
The helper requires the exact fork/owner actor, release branch, candidate SHA
and attempt1, writes one exclusive0600 file under runner temporary storage, and
runs the unchanged lint script with literal arguments for the final checker.
No receipt contents are echoed or uploaded as an artifact by this route.
Workflow inputs and run metadata can be visible to the public repository's
Actions audience: NEVER supply a credential, token, room ID or private content.
Only the ten documented nonsecret receipt fields are accepted.

The complete original source scan runs first. The pinned manifest admits only
the exact20 inherited regressions, content hashes, Git blobs, line counts and
limits; new/missing/changed violations reject the entire exception. The original
regression list is retained as evidence when an approved exception succeeds.
The actual files, integrated checker, original baseline, full scan roots,
clean checkout, tracked blobs and current HEAD/tree are measured, not asserted.

The receipt lives outside the checkout to avoid a circular candidate hash. Schema1:
`decision: approve-release-file-size-exception`, `principal: Karl Chow`, a unique
`receipt_id: KARL-SIZE-...`, the exact manifest SHA256, `candidate_sha`,
`candidate_tree`, integer UTC epoch-seconds `approved_at` and `expires_at`,
and `revoked: false`. Expiry must be exactly604800seconds after approval.
Every invocation reads the receipt anew. Setting revoked true or creating an
external sibling `<receipt-path>.revoked` rejects it. No receipt is generated
by the checker. Missing/expired/revoked/malformed/drifted evidence fails closed.

This trusted local receipt and the machine clock are operational assumptions,
not cryptographic authentication or a trusted time service. Karl must explicitly
approve the policy deviation, exact final candidate/manifest, UTC interval,
remediation owner and debt receipt. No acceptance is inferred from file presence,
offline fixture results, prior CI, branch publication or source custody alone.
Rewriting a receipt to extend it requires a new owner decision.

The gate checks HEAD/tree/clean status before and after content measurement; it
does not create a filesystem snapshot or writer lock. An operative exclusive
custody window remains required. The local Git reads disable optional locks.
Source content/checker/baseline changes require a new manifest/review; do not
combine a previously reviewed structural patch without that reconciliation.

This path covers file-size debt only. It does not prove ESLint, typechecking,
platform builds, installer/signing/Android/Relay acceptance, or release eligibility.
Publication, CI dispatch, tags, secrets, installation and production changes
keep their separate owner approvals. Rollback is omission of the explicit flag;
the baseline is never raised or rewritten by the exception path.

## CI revocation and owner decision

A dispatch input is an immutable snapshot. Its runner-local receipt is checked
fresh by the checker for expiry and the snapshot's revoked field/sidecar. This
implementation does not poll a remote revocation authority. Revoking the source
file after dispatch does not update that copy. For one attended approved attempt,
the owner must explicitly accept this snapshot boundary and separately authorize
cancellation of the uniquely bound run if revocation is needed; acceptance of a
cancel request still does not prove termination. Otherwise keep this route OFF
and choose a supported live revocation design before execution. Seven-day policy
expiry is not seven days of CI execution authority or permission to reuse a run.
A forged local record/environment is outside this trusted-operator model; file
presence, actor strings and offline tests do not themselves authorize a waiver.
