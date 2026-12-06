# Requester quarantine resolver: `poc quarantine-resolve`

Status: **Revision 5 — approved for implementation in review round 5 (2026-12-06; earlier rounds are in
`specs/reviews/requester-crash-recovery-review{1..4}.md`, round 5 in
`specs/reviews/requester-quarantine-resolve-review5.md`).** Split from
[`requester-crash-recovery.md`](requester-crash-recovery.md) after review round 3 (2026-12-06), which approved the
lock takeover (tasks CR1, CR2) and not this part. Revision 4 applies round 3's four findings: plaintext retention
(E-6) for held-back calls; exit codes taken from what was actually changed, and a block that lasts through an
incomplete commit; an enforced ownership boundary for marker writes (`reserve`); an unreadable bundle. Requirement
ids continue the other document's (CR-10, CR-11 keep their numbers; CR-14…CR-16 are new). Not built. File and line
references are to commit `250a981`.

Everything in [`requester-executor-requirements.md`](requester-executor-requirements.md) stays in force (E-4, E-5,
E-6); "5.3", "5.4", "5.5" are sections of [`requester-executor-design.md`](requester-executor-design.md). This
document depends on the lock module of `requester-crash-recovery.md` (its sections 3.1, 3.2 and its interface note
3.6) and changes none of its rules.

## 0. Summary for the owner

- **Problem.** A home quarantined under E-5 (a process of an earlier run could not be confirmed stopped) refuses
  every further paid call, session and proof. Nothing ever lifts it; today a person would have to edit durable
  records.
- **Change.** `poc quarantine-resolve <taskId>`: with the requester stopped, it checks that nothing of any run
  recorded in that home is alive; closes the calls that ended `failed:cleanup_unconfirmed`; removes the plaintext
  that the existing rules no longer allow to be kept; and lifts the block. Calls that were only held back keep
  their state, counters and recoverable output, and the existing resume table decides them.
- **Never.** It starts nothing, has no override, and never touches payment, claim, ledger or verdict records.

## 1. Findings in the code

- **Write order.** `#unconfirmed` writes the home marker `cleanup-unconfirmed.json` **first**, then the call's state
  `failed:cleanup_unconfirmed` (`agents/requester/src/transport-requester-executor.ts:563-569`). A kill between the
  two leaves a marker and a call in its earlier state.
- **Abandoned prover.** The callback in `collect` writes the marker for the call the dead prove-lock owner named
  and changes no call state (`:454-457`); that prover's identity is in `prove.lock`'s `run` and, normally, in that
  call's `session.prove.supervisor`.
- **The block.** `#quarantined` is true when the marker exists **or** any call has that state, and recreates the
  marker (`:402-417`). Nothing in the code ends either condition. A quarantine can therefore exist **without a
  marker** (the marker write failed, or the file was removed by hand).
- **`reserve` takes no lock.** `reserve()` (`:348-349`) calls `#quarantined()`, which can write the marker. The
  product calls it under `plan.lock` (`agents/requester/src/plan-call.ts:243`); tests call it directly. Every other
  writer of the marker or the state runs inside the transport's `#owned`, under the `session.lock` of a call that
  has an `execution.json` (`#drive` and its attach path `:599-609`, `:674`, `:840`; `cleanupDecided` `:505-512`;
  `collect` and `#prove` `:437-470`, `:865`, `:943`). `transport-worker-executor.ts` writes neither.
- **Bundles.** `#unconfirmed` overwrites the state whatever it was, also `bundle_ready`. `cleanupDecided` deletes
  `bundle.local.json` whenever the state is not `bundle_ready` (`:514`). `bundleSha256` is written only together
  with the state `bundle_ready`, in one durable write (`:626`, `:933`); `bundle.local.json` appears only by the
  rename that commits it (`:929`); partial output is `bundle.local.json.tmp`. Bundles are read with a bound of
  256 KiB (`readBounded`, `MAX_BUNDLE_BYTES`).
- **Retention in the existing code.** Each row of 5.5 removes the run directories once step 0 passed, except the
  one committed output of a `session_done` call, kept only while a proof is still allowed: `#prove` removes it and
  ends the call when `prove.attempts` reached 2 or `returnBundleBy` passed (`:875-880`). A call that is never
  resumed is never visited; the sweep visits only decided calls.
- **`confirmGroupGone`** (`packages/runtime/src/gated-exec.ts:326-373`) may SIGKILL a group it identified (`:346`).
- **Model.** The worker's `executor-resolve <key>` (`agents/worker-service/src/main.ts:17-39`, `:117-205`): the
  service stopped, the same locks taken without waiting, the recorded groups checked again, fixed output lines.

## 2. Requirements

| Id | Requirement |
|---|---|
| CR-10 | **Operator command**: `poc quarantine-resolve <taskId> [--child <childId>]`. It acts only when the recovery check of 5.3 answers `empty` for **every** identity recorded for **every** call of the home, with every writer of a quarantine excluded, before any protected record is changed. Missing or contradictory evidence stays blocked. No option skips the check. It never publishes a state from which an attach, a session or a proof can start. It forfeits no recoverable progress: a call that is not in `failed:cleanup_unconfirmed` keeps its counters, every file 5.5 would still keep, and its state (except the terminal states of 3.5 for a call that may no longer be proved), and the existing resume table decides it; lifting the block permits only what 5.5 already allows (E-5). The states it may publish are listed in 3.4 and 3.5 and nowhere else. |
| CR-11 | **Protected records and truthful statements.** *Protected records*: `ledger.jsonl`, the budget file, hire and task records, the tree journal, and per call `call.json`, `verdict.json`, `execution.json`, the purchase and hand-over artifacts, `bundle.local.json`, `cleanup-resolution.json`, the run directories, and the home marker. *Not protected*, allowed before the check: lock maintenance (first use, acquisition, takeover, release of lock directories and C1's lock files), the command's own temporary files, and the signals `confirmGroupGone` sends to a group it identified. **A protected record counts as changed when a system call that changes it (a rename, a link, an unlink, a directory removal) returned success in this run** — not when an operation was attempted, and not only when a whole step finished. **Each exit code has one meaning:** 0 `resolved`, the block is lifted and durable. 1 not resolved and **no protected record changed in this run** (unconfirmed, evidence missing, a record invalid or contradictory, or an error before the first such success). 2 invalid usage or a missing data directory or home (amended 2026-12-06, accepted in the CR3 review: no configuration is read, CR-17). 3 a lock is held. 4 nothing to resolve (it lists the quarantined homes). 5 `incomplete`: **at least one protected record changed in this run and the run did not reach a durable end**; the output says, item by item, what was changed and whether the marker exists. Running the command again is always safe. |
| CR-14 | **Retention at resolution (E-6).** Before the block is lifted, no call of the home holds session plaintext that 5.5 and 5.4 would not keep at that moment: every run directory is removed except the one committed output of a `session_done` call for which a proof is still allowed (no verdict yet, attempts and attest deadline). This holds immediately after the command, without any later resume. |
| CR-15 | **The block lasts through the commit.** From the first protected change of a run until the last, the home marker exists durably, whether or not it existed before; it is removed last. No failure, kill or power loss during the command leaves the home open while a call is still in `failed:cleanup_unconfirmed` or still holds plaintext CR-14 forbids. |
| CR-17 | **Offline, and independent of the configuration** *(added 2026-12-06 (coordinator decision, accepted in the CR3 review))*. The command opens no socket, looks up no name and fetches nothing; it reads no configuration, no key and no access token; and nothing it decides depends on which witness origin the data directory is configured for or a call belonged to. It works when the configured witness no longer exists and when there is no usable configuration at all. The origin checks of every other path of the transport are unchanged. |
| CR-16 | **Enforced ownership of marker writes.** The marker is written or removed only by code that holds, in this process, the `session.lock` of a call of the home or the home's `plan.lock`, and the transport checks this itself at the write; a caller without it gets the same refusal as today and writes nothing. |

**Out of scope.** An override on the operator's word (decided: none, OQ-3). A home whose records are missing or
malformed (a person repairs them, as today). Enforcing E-6 for a call that is simply never resumed after its
deadline: that is the existing behaviour for any `session_done` call and is not changed here.

## 3. Design

New `packages/toolkit/src/resolve.ts`, wired in `packages/toolkit/src/cli.ts`: it finds the home, takes the locks and
prints. The work is one new method of the transport, `resolveQuarantine()`, in
`agents/requester/src/transport-requester-executor.ts`.

### 3.1 Locks

Lock maintenance (CR-11). Each is **tried once**, in this order, and held until the exit; released in reverse order.
Any one not `held` → exit 3.

1. `<data>/owner.lock` through the lock module's `acquire` directly — **not** through `HireBudget.open`, which can
   create a budget file (`agents/requester-mcp/src/budget.ts:96-104`). A data directory or home that does not exist
   → exit 2; nothing is created. The command reads **no configuration** (CR-17): exit 2 is for a bad task or
   sub-worker id and for a data directory or home that does not exist *(amended 2026-12-06 (coordinator decision,
   accepted in the CR3 review); an earlier amendment of the same review made a complete configuration a
   prerequisite and is withdrawn)*.
2. `<home>/hire.lock`, then `<home>/plan.lock`.
3. For **every call of the home that has an `execution.json`** (the set K), ascending: `calls/<n>/verify.lock`,
   then C1's `session.lock` (the transport's own acquisition).
4. `<home>/prove.lock` is read, not taken: absent → fine; its owner not certainly gone by C1's rule → exit 3; a dead
   owner's lock is left for C1's own takeover, and its `run` joins the preflight.

**Why this excludes every quarantine writer.** By the findings of section 1, a writer runs under a `session.lock` of
K or under `plan.lock`, and CR-16 makes that a checked fact instead of a property of today's call graph (3.2). The
command holds `plan.lock` and every `session.lock` of K from before it reads anything until it exits. A writer that
is already running — also a direct `verify` of another call, paused between marker and state — holds a
`session.lock` of K, so step 3 answers exit 3; if it died there, its lock is taken over and its marker is the
marker-only case of 3.3. New calls cannot appear: `planCall` and `resumeCall` hold `plan.lock` through the creation
of `execution.json`. A separate home-level lock is not needed for this, and it would not make the preflight safe:
checking every identity of the home may signal a group, which is only right when no live process owns that call.

**The mode of the home** *(amended 2026-12-06 (coordinator decision, accepted in the CR3 review))*. The home's mode
record is read after step 2 (under `owner.lock`, `hire.lock` and `plan.lock`) and before step 3, so that no
per-call lock is made in a home of another mode. A mode record never overrides quarantine evidence: a home recorded
in another mode with no marker and no call in `failed:cleanup_unconfirmed` → exit 4; the same home **with** a
marker or such a call is contradictory evidence → exit 1, nothing changed. A requester-executor home (recorded so,
its record unreadable, or no record and traces of this mode) goes on to step 3, where everything is read again
under every lock. The early read needs no per-call lock: neither of its answers changes anything.

**No deadlock.** The command only ever tries each lock and exits 3 at the first one not held; it never waits, so it
cannot be part of a cycle whatever order others use.

### 3.2 Enforced ownership of marker writes (CR-16)

- `#writeMarker`, and the new marker removal, take a **claim** as an argument — `{ plan }` or
  `{ session: <call number> }` — never a boolean and never a lock object. The transport **validates the claim itself,
  immediately before the mutation**, against its own home; nothing a caller computed earlier is trusted:
  - `{ plan }`: the transport calls `holds(<this.home>/plan.lock)` at that moment.
  - `{ session: n }`: the transport looks `n` up in a private table of the session locks **this transport instance
    holds now** — an entry is added by `#owned` after the acquisition of `<this.home>/calls/<n>/session.lock` and
    removed before its release — and then asks that entry's lock whether it is still held (`isHeld()`, a new
    read-only member of C1's lock object: the file still carries this acquisition's token).
  A claim that fails — a released lock, a lock of another home or another call directory, a `plan.lock` released
  since — writes nothing and adds the home to the in-process `blockedHomes`. There is no ambient flag.
- `holds(lockPath)` is a read-only addition to `packages/runtime/src/owner-lock.ts`: it reads the lock directory
  when called, and is true only when its one entry carries a token this process acquired and has not released. Its
  result is never stored.
- `planCall` holds `plan.lock` across its call of `reserve`, so the fresh validation succeeds there and its
  behaviour is unchanged; the same holds for every path inside `#owned`.
- `#quarantined()` is split into a **read** (marker present, or any call in the state) and the **repair** that
  re-creates a missing marker. `reserve()` always does the read and answers `cleanup_unconfirmed` exactly as today;
  it does the repair only when `holds(plan.lock)` is true. So a direct call of `reserve()` without the lock —
  a test, a library user — is still refused in a quarantined home but can no longer publish a marker, stale or not.
  The paths inside `#owned` pass `{ session: n }`.
- `planCall` is unchanged: it already calls `reserve` under `plan.lock`.

### 3.3 Classification

Read under the locks. Every row that says exit 1 is decided before any protected change.

| Found | Class | What the commit does |
|---|---|---|
| No marker, no call in `failed:cleanup_unconfirmed` | Not quarantined | Exit 4. This row comes before the validation of resolution records left by earlier resolutions: exit 4 says that the home is not quarantined, not that its historical records were audited *(amended 2026-12-06 (coordinator decision, accepted in the CR3 review))* |
| A call in `failed:cleanup_unconfirmed`, no resolution record | **U, fresh** | C1, C2, C3 (3.4) |
| A call in `failed:cleanup_unconfirmed` with a valid resolution record (its recorded **source** state) | **U, interrupted after C1** | C2, C3, following the record |
| A call in the **destination** state its valid resolution record names | **U, done** | C2 again (nothing left); no state write |
| Any other call of K, whatever the marker says — including the marker's own call in an earlier state (a kill between marker and state; an abandoned prover) | **Held back** | The retention step H (3.5); its state stays, with the one exception named there |
| A resolution record that does not parse, names another call or idempotency key, has a source other than `failed:cleanup_unconfirmed` or a destination other than C3's two; a valid one whose call is in neither its source nor its destination state; one whose recorded bundle digest no longer equals the file's | Contradiction | Exit 1 |
| A `bundle.local.json` of a call of U that exists and cannot be read in full within the bound (an error, or larger than 256 KiB) | Evidence unreadable | Exit 1. Its digest can be neither recorded nor checked later, so nothing is started; a person makes the file readable or decides about it. An **empty** file is readable and is classified in C3 |
| The marker unreadable or without a call number; the marker's call without a readable `execution.json`; any `execution.json` of the home that is malformed | Evidence missing | Exit 1 |
| A call of U with no recorded identity (`session.supervisor`, `session.prove.supervisor`) | Nothing can be checked | Exit 1 |
| A record of **another transport kind** (not requester-executor) that the command would have to change or clean: the marker names it, it is in `failed:cleanup_unconfirmed`, it has a resolution record, or its call directory holds a run directory or a partial bundle *(amended 2026-12-06 (coordinator decision, accepted in the CR3 review))* | Mixed home | Exit 1, before any change: the command never announces a resolved home while plaintext it did not judge may remain. Any other record of another kind is locked and read like the rest, its recorded identities join the preflight, and it is never changed. **The witness origin of a requester-executor record is irrelevant** (CR-17): such records of every origin are the command's own and follow every rule of this table, whatever the configuration names now *(the same amendment; a first version also treated another witness origin as foreign, which made a home with resolved calls of one origin and a quarantined call of another unrecoverable, and is withdrawn)* |

**Preflight (the whole home, before any protected change).** All of:

- `confirmGroupGone` answers `empty` for `session.supervisor` and `session.prove.supervisor` of **every call of
  K**, and for the `run` of `prove.lock` if it names one;
- the process list shows no process whose arguments contain a run directory of this home
  (`…/calls/<n>/executor-run-`), which covers a run whose identity was never recorded; a failed listing counts as
  "shows one".

Otherwise: print the process group (never the token), exit 1. `confirmGroupGone` may have killed a group it
identified (E-5 permits exactly that); no protected record changed, and the output says that.

### 3.4 Commit

Every step is durable (temp file, fsync, rename or link, fsync of the directory) before the next begins.

- **C0. The marker first (CR-15).** If the home has no marker, write one (the existing format, naming the lowest
  call of U) and fsync the home. From here to C4 the marker is the block, also for a quarantine that so far existed
  only as a call state. If U is empty and no held-back call needs H, C0 is skipped.
- **C1. Resolution record**, per call of U in ascending order: `calls/<n>/cleanup-resolution.json`, created
  exclusively (hard link from a synced temp file; an existing file is never replaced or rewritten): version, call
  number, idempotency key, time, source state, destination state, the identities checked (pgid, boot id, start
  time; no token), and for `bundle.local.json`: absent, or its sha256, its length and its classification. A *valid*
  record is one that passes 3.3; the same definition serves `cleanupDecided`'s retention rule below.
- **C2. Cleanup** of that call: its `executor-run-*` directories and `bundle.local.json.tmp*` are removed (by 5.5 a
  `failed:*` call keeps no run directory). **`bundle.local.json` is never removed or rewritten.**
- **C3. State** of that call, one durable write of `execution.json` that changes `session.state` and, with it, the
  record's mirror `lastState` and its write time `updatedAt`, as every state write of the transport does — nothing
  else *(amended 2026-12-06 (coordinator decision, accepted in the CR3 review); before: "changes `session.state`
  only")*:
  - `bundle.local.json` exists, `session.bundleSha256` is recorded and equals the file's sha256 →
    **`bundle_ready`**. The digest is only ever written with that state, so the pair proves the call had reached
    it; nothing is inferred from the quarantine state. Only `verify` follows from it, under the existing deadline,
    or nothing if the call is decided; a recorded verdict and its audit evidence
    (`agents/requester/src/audit.ts:135`) stay consistent.
  - otherwise → **`failed:cleanup_resolved`** (terminal: 5.5's row "`failed:*` → not verified with that reason;
    nothing is sent"). This includes a readable `bundle.local.json` without a recorded digest (the
    rename-before-digest crash), with a different digest, or empty: the file stays byte-identical and is named in
    the record. `cleanupDecided` gains one rule: it keeps a `bundle.local.json` that a valid resolution record of
    the call names. The rule grants retention only — no proof, no attest, no change to a saved verdict.
- **H. Retention of held-back calls** (3.5), per call in ascending order.
- **C4. The marker last.** Still under all the locks: unlink the marker, fsync the home, print `resolved`, exit 0.

### 3.5 H: what a held-back call keeps (CR-14)

The preflight has passed, so step 0 of 5.5 holds for every call. H applies **the retention column of 5.5's row for
the call's state, as of now**, and nothing else of that row: no request, no attach, no proof, no verdict.

Three rules apply to every row:

1. **A decided call first.** If the ledger has a `call_verdict` line for the call (the test the existing sweep
   uses), the table below is **not** consulted: H treats the call as `cleanupDecided` does (`:498-528`) — a state
   that could still lead to an attach or a proof is made terminal by that method's own rule (`attached` /
   `gate_opened` → `failed:session_interrupted`; `session_done` past the attest deadline →
   `failed:attest_deadline_passed`; anything else undecided → `failed:call_decided`), then every run directory and
   `bundle.local.json.tmp*` is removed, **also the committed output of a `session_done` call with attempts and
   time left**: nothing more may be proved for a decided call. `bundle.local.json` is left to the existing sweep's
   own rule. A `verdict.json` without its ledger line does not make a call decided; `verify` completes it later.
2. **State before removal.** Wherever H publishes a state, that state is durable **before** the first file is
   removed. A kill in between leaves a `failed:*` call that still has run directories; the next run finds it in the
   last row and removes them. The reverse order could leave `session_done` without output and a later false
   `session_output_missing`.
3. **`bundle.local.json.tmp*` is removed for every held-back call**, whatever its row, as `#prove` does before it
   looks at anything else (`:867-869`).

| State of the held-back call | Removed by H | Kept | State afterwards | The existing rule it follows |
|---|---|---|---|---|
| none, `prepared`, `supervised` | every run directory | — | unchanged | 5.5 row 1: removed. It starts again later if the margins hold |
| `attach_sent`, `unknown`, `refused:<attempt-neutral>` | every run directory | `lastView`, `attachAttempts` | unchanged | 5.5 row 2: removed. The existing code reads the view before anything else |
| `attached`, `gate_opened` | every run directory (the session's uncommitted output) | — | unchanged; the existing table ends it `session_interrupted` | 5.5 row 4: removed; never re-run |
| `session_done`; one run directory that `#outputDir` accepts (the recorded `secretSha256` matches); no `bundle.local.json`; `prove.attempts` < 2 **and** now < `returnBundleBy` | every other run directory, `bundle.local.json.tmp*` | **that one directory** — the recoverable output | unchanged; the existing code proves again within 5.4's bound | 5.5 row 5: retained, for a bounded local proof (E-6) |
| `session_done`, same, but `prove.attempts` = 2 **or** now ≥ `returnBundleBy` | every run directory — **after** the state is durable (rule 2) | — | **`failed:prove_failed`** / **`failed:attest_deadline_passed`**, the state `#prove` writes in the same step (`:875-880`), written first | 5.4's bound: "then the output is removed and the call ends not verified". Publishing the state with the removal keeps the later verdict's reason true; without it the call would be reported as `session_output_missing` |
| `session_done`, output missing or its digest differs | every run directory | — | unchanged; the existing table ends it `session_output_missing` | 5.5 row 6: removed |
| `session_done` with `bundle.local.json` (no digest recorded) | every run directory, `bundle.local.json.tmp*` | `bundle.local.json`, byte-identical | unchanged; existing recovery records the digest and `bundle_ready` | 5.5 row 7: removed; the bundle is the commit |
| `bundle_ready` | every run directory | the bundle and its digest | unchanged | 5.5 row 8 |
| `refused:<terminal>`, `failed:*` (not `cleanup_unconfirmed`) | every run directory | — | unchanged | 5.5 row 3 |

The fifth row and rule 1 are the only places where the command gives a state to a call outside U. Each state is
terminal and is the one the existing code would write at that moment for the same reason, and no progress is
forfeited: no proof was allowed any more (the bound, or a recorded verdict).

### 3.6 Failures, exit codes, retries (CR-11, CR-15)

The command keeps a list of protected changes, appended **after each system call that changed a protected record
returned success**. The exit code is taken from that list.

| What fails | The list | Exit | Truthful statement |
|---|---|---|---|
| Anything before C0 | empty | 1 or 3 | no protected record changed |
| C0: the temp file or its sync, before the rename | empty | 1 | no protected record changed (the temp file is removed) |
| C0: the home's fsync after the rename | the marker | 5 | the marker was written; its durability is not confirmed. Nothing else was changed |
| C1 before the link (temp file, its sync) | as before it | 1 if empty, else 5 | no resolution record was published for this call |
| C1's directory fsync, C2 part-way (some entries unlinked), C3 | grows with each success | 5 | per call: record published / n of m run entries removed / state published or not; **the marker exists** (C0) |
| H part-way | grows | 5 | per call, as above; the marker exists |
| C4: the unlink fails | unchanged | 5 (the list is not empty unless nothing else was needed, then 1) | the marker exists |
| C4: the unlink succeeded, the home's fsync fails | plus "marker removed" | 5 | every call is resolved; **the marker was removed and its removal is not confirmed durable**; run the command again |

- **The block through an incomplete commit.** Between C0 and C4's unlink the marker exists durably, so a kill, an
  error or a power loss at any point leaves the home blocked, also when the quarantine had no marker before and
  also after the last C3 (when no call is in `failed:cleanup_unconfirmed` any more). After C4's unlink every call
  is already resolved and holds no forbidden plaintext, so an open home is correct whether or not the unlink
  survives a power loss.
- **Retry by a new process.** It classifies again (3.3): fresh, interrupted after C1 (source state, record present),
  done (destination state), held back. C0 finds its marker. H is evaluated again from the files and the clock. A
  marker with nothing left to do is removed by C4 alone. After a C4 whose unlink survived, the next run exits 4.
  The first resolution record of a call is never rewritten.
- **A call quarantined a second time after a resolution** *(amended 2026-12-06 (coordinator decision, accepted in
  the CR3 review))*. Its resolution record is never replaced: `at` and `checked` describe the **original**
  resolution, not this run. The record is followed again only while it still says what the evidence says — the
  bundle file and the digest the call records give, by C3's rule, exactly the destination and the bundle entry it
  names; any contradiction with the current evidence is exit 1. The identities the call records **now** are checked
  again in every run, whatever the record lists.

**Never changed, in any outcome:** `ledger.jsonl`, the budget file, `verdict.json`, `call.json`, the purchase and
hand-over artifacts, `bundle.local.json`, `bundleSha256`, `attachAttempts`, `prove.attempts`, `lastView`, any
deadline. After a resolution: a call published as `failed:cleanup_resolved` without a verdict gets its
not-verified verdict from the next `verify`; one restored to `bundle_ready` is verified by the existing path or
keeps the verdict it has; a held-back call follows 5.5 with the time and attempts it has left. When the check stays
`ambiguous`, the operator ends the remaining process by hand and runs the command again; there is no other way out.

### 3.7 Readers of the new state string

CR3 demonstrates each for `failed:cleanup_resolved` (a test each; most need no code change):

| Reader | Expected |
|---|---|
| `readExecution` / `updateExecution` (`agents/requester/src/transport-local.ts:108`, `:124`) | Read and written unchanged |
| `#quarantined` (`transport-requester-executor.ts:402`) | Not a quarantine; with the marker gone the home is open |
| `cleanupDecided` (`:498-528`, terminal detection `:523`) | Terminal; state unchanged; a bundle named by the resolution record kept |
| `#drive` (`:599`, the last row `:649`) | `{ ended: "cleanup_resolved" }`; nothing sent, nothing started |
| `sessionPhase` (`plan-call.ts:80`) and the outcome handling (`plan-call.ts:505`) | `ended`; treated as this call's own ending |
| `collectPending` (`agents/requester/src/verify.ts:142`), saved-verdict validation (`verify.ts:280`, `:398`) | Not pending: one not-verified verdict with that reason; an existing verdict returned unchanged |
| The audit (`audit.ts:135`) | Not derived as verified; a call restored to `bundle_ready` audits as before the quarantine |

### 3.8 Texts

- Exit 0: `resolved — nothing of any recorded run of this home is alive; the block is lifted`, then per call
  `call <n>: closed (<state>)`, `call <n>: left as it was (<state>); it resumes by the usual rules`, or
  `call <n>: output no longer allowed was removed (<state>)`.
- Exit 1: `unconfirmed — process group <pgid> could not be confirmed gone; no protected record was changed`, or
  `blocked — <what is missing, unreadable or contradictory>; no protected record was changed`.
- Exit 3: `a lock is held: stop the requester first`. Exit 4: `nothing to resolve`.
- Exit 5: `incomplete — records were changed and the command did not finish; run it again`, then the list of 3.6
  and one of `the block stands (the marker exists)` or `the marker was removed; its removal is not confirmed
  durable`. *Amended 2026-12-06 (coordinator decision, accepted in the CR3 review):* when the marker could not be
  looked at after a partial run, neither is claimed: `whether the marker exists could not be confirmed`; and
  `the marker does not exist` if it was looked at and is not there (an invariant broken from outside). On exit 0, a
  held-back call whose state was published while nothing was left to remove is reported as `call <n>: ended
  (<state>); it had no output to remove`, not as a removal.
- *Amended 2026-12-06 (coordinator decision, accepted in the CR5 review):* **takeover lines (CR-12).** For each lock
  of the lock module that the command takes over from a dead owner — the data directory's, the hire's, the planner's,
  a call's decision lock — it prints, once per lock per run and before the outcome lines, on standard output like
  its other lines: `took over the <kind> lock[ of call <n>] from process <pid>, which is gone`, with `<kind>` one of
  `data directory`, `hire`, `planner`, `decision` (` of call <n>` for the decision lock only). The kind and call
  number are those of the lock the command asked for; the pid is the one in the module's takeover result. No path is
  printed; the module's own lines (takeover, block, eligible) stay unprinted, and a lock not held still gives only
  the exit-3 line. The transport's `session.lock` (the C1 scheme) reports nothing. Exit codes and all other lines are
  unchanged.
- `QUARANTINE_MESSAGE` (`plan-call.ts:57-61`) gains one sentence that names the command.

## 4. Tasks

**Order and whole-file reservation** (the rules of `requester-crash-recovery.md` section 5 apply): CR3 is cut after
CR2 and WT1 are integrated. It holds `plan-call.ts` as a whole for its one string, so it takes the place after CR2
in the chain C2 → WR2 → … → CZ1 → CZ3 and never runs while CZ1 or CZ3 holds that file; it never runs while a CZ
task or F2 holds `packages/toolkit/src/**`. `transport-requester-executor.ts` is owned by no running task (C1 is
integrated). `packages/runtime/src/owner-lock.ts` is CR1's; CR3 adds `holds` after CR1 is integrated.

| Task | Scope | Files (only this task edits them while it runs) | After | Tests |
|---|---|---|---|---|
| CR3 | `resolveQuarantine`; the claim argument of the marker writes, its validation at the mutation (`isHeld`, the table of held session locks) and the split of `#quarantined`; the one rule in `cleanupDecided`; `holds`; `poc quarantine-resolve`; texts | `agents/requester/src/transport-requester-executor.ts`; `agents/requester/src/plan-call.ts` (`QUARANTINE_MESSAGE`; whole file held); `packages/runtime/src/owner-lock.ts` (`holds` only); new `packages/toolkit/src/resolve.ts`; `packages/toolkit/src/cli.ts`; new `tests/requester-remote/quarantine-resolve.test.ts` | CR1, CR2; WT1; never with CZ1, CZ3, F2 | Q-1…Q-9 |
| CR5 | Real kills | new `tests/integration/requester-quarantine-resolve.test.ts` (it uses E1's harness and kill daemon and does not edit them) | CR3, CR4, E1 | Q-10 |
| ★ | **Review gate, each task** | — | each task | Independent review of the actual diff (section 5). No task is integrated without APPROVE |

### 4.1 Tests

Kills are real signals to real processes. "Byte-identical" compares the files before and after.

| Id | Property | Discriminating test | Task |
|---|---|---|---|
| Q-1 | One meaning per exit code, from actual changes | Each of 0…5. On 1, 2, 3, 4 every protected record byte-identical (lock directories and temp files may differ). **The injections of 3.6, one by one:** C0 failing before its rename → 1; C0's home fsync failing → 5, marker present; C1 failing before the link, as the first change → 1, and after an earlier change → 5 with "no record published for this call"; C2 failing part-way → 5 with the count; C4's unlink failing → the marker exists; **C4's unlink succeeding and the fsync failing → 5 and the output says the marker was removed, never that it stands**. An invalid or contradictory resolution record gives 1 wherever it is met | CR3 |
| Q-2 | Whole-home preflight | Two unconfirmed calls, the second still `ambiguous` → exit 1, the first untouched. A held-back call with a live recorded group → exit 1. A live process with a run directory of this home in its arguments and no recorded identity → exit 1 | CR3 |
| Q-3 | Classification and retention, row by row, **checked immediately after the command, with no resume** | Every row of 3.3 and of 3.5. In particular: marker + `attached` call (the writer died before the state) → exit 0, **no run directory left**, state still `attached`; marker + abandoned prover's call at `session_done` with committed output, attempts and time left → that one directory byte-identical, `prove.attempts` unchanged, and a later `verify` proves and can end verified; the same with attempts exhausted, and with the deadline passed → no run directory, the state `failed:prove_failed` / `failed:attest_deadline_passed`; `session_done` with a renamed bundle and no digest → run directories gone, bundle byte-identical, later promoted by existing recovery; **a decided call** (ledger verdict line) at `session_done` with committed output, attempts and time left → output gone and the state terminal immediately, with no later sweep; `bundle.local.json.tmp*` gone in the exhausted, expired and missing-output rows too; **the command killed between H's state write and its removal**, for the exhausted and for the expired case → the state is the `failed:*` one, never `session_done` without output, and the next run removes the directories; marker + missing or malformed record → exit 1 | CR3 |
| Q-4 | Prove-lock run | A dead prove-lock owner with a live `run` → exit 1; gone → resolved; `prove.lock` not removed by the command | CR3 |
| Q-5 | The block through the commit; retries | **A quarantine with no marker** (state only): after C0 the marker exists; the command killed (a real process) after C0, after each of C1, C2, C3 of the first and of the second call, during H, and **after the last C3 before C4** → each time the home refuses `reserve`, and a fresh process completes and exits 0. Source-state-with-record is read as interrupted, not as a contradiction; the first resolution record is byte-identical afterwards. A record whose call is in a third state, or whose bundle digest no longer matches → exit 1 | CR3 |
| Q-6 | Bundles | Published with matching digest → `bundle_ready`, file and digest byte-identical; renamed without digest, wrong digest, empty → `failed:cleanup_resolved`, file byte-identical, kept by a later `cleanupDecided`, which neither proves nor attests because of it. **Unreadable** (no read permission; larger than the bound) → exit 1, every protected record byte-identical, and exit 0 once it is readable. Only `.tmp` output removed | CR3 |
| Q-7 | Evidence preserved | Saved verdict, ledger, claim view (`lastView`), payment and hand-over artifacts, counters and deadlines byte-identical before and after a resolution | CR3 |
| Q-8 | State readers | One test per row of 3.7 | CR3 |
| Q-9 | Every quarantine writer excluded, and enforced | Each lock held by a live process → exit 3. A real `verify` of another call paused between writing the marker and writing its state → exit 3, marker kept; that verifier killed → its lock taken over, the marker-only case, the marker removed only after that call's group is confirmed gone. **`reserve()` called directly without `plan.lock`** in a quarantined home → refused, no marker written; the same call paused after its read while the command resolves the home, then continued → **no marker afterwards**. `reserve()` under `plan.lock` with the marker missing → marker repaired. **Stale and foreign claims, each → nothing written:** a `{ session }` claim after that session lock was released; a claim for a call whose lock is held by a transport of **another home**; a `{ plan }` claim after `plan.lock` was released although `holds` was true earlier; no claim. No budget file created in an empty data directory; removing the marker by hand still lifts nothing | CR3 |
| Q-10 | Real kills | The requester killed between the marker and the state (a pause point there), in `#drive` at `attached` and in the abandoned-prover path: the command resolves once the leftover process is ended; **immediately afterwards** the `attached` call has no run directory, and the prover's call has exactly its committed output; the restarted requester then continues by 5.5. A quarantine made by a real leftover process stays `unconfirmed` while it lives | CR5 |

## 5. Review gate

As [`requester-executor-tasks.md`](requester-executor-tasks.md) section 6; outputs kept under
`specs/reviews/requester-quarantine-resolve-<task>-*`.

| Task | The reviewer probes |
|---|---|
| CR3 | Any change to a **protected record** (CR-11) before the whole-home preflight passed — lock maintenance, temp files and `confirmGroupGone`'s signals are the only things allowed earlier; a marker write or removal that does not validate its claim itself, at the mutation, against its own home (a stored boolean or a passed lock object trusted); a file removed in H before the state that explains it is durable; a decided call judged by its state instead of its verdict; a protected change while no durable marker exists; plaintext left that 3.5 does not list as kept, or recoverable output removed; a state published other than those of 3.4 and 3.5; any change to ledger, verdict, counters or deadlines; `bundle.local.json` removed, rewritten or used by the retention rule for anything but retention; a resolution record replaced; an interrupted transaction read as a contradiction, or the reverse; an exit code or a statement that does not follow from the list of actual changes; a token or a path of a person in the output; a way to resolve without the check |
| CR5 | A kill that is an exception; retention checked only after a resume; a skipped case reported as passed |

## 6. Decisions

| Id | Question | Status |
|---|---|---|
| OQ-3 | An override for `quarantine-resolve` on the operator's word? | **Decided: no.** It would violate E-5; the operator ends the leftover process and runs the command again |

## 7. Amendments

Each is marked in place with "amended 2026-12-06 (coordinator decision, accepted in the CR3 review)".

- 3.4, C3: the state write also changes the mirror `lastState` and `updatedAt`.
- 3.6: a call quarantined a second time — the record is never replaced, `at` / `checked` describe the original
  resolution, unchanged evidence permits reuse, a contradiction is exit 1, current identities are checked in every run.
- 3.3 (mixed home) and 3.1 (the mode of the home): records of another transport KIND; the witness origin of a
  requester-executor record is irrelevant; a mode record never overrides quarantine evidence.
- 3.1, step 1, and CR-17: the command is offline and reads no configuration (the earlier "configuration is a
  prerequisite" is withdrawn).
- 3.3, first row: "not quarantined" precedes the validation of historical resolution records and is not an audit of them.
- 3.8: the marker-presence "not confirmed" line, the "does not exist" line, and the `ended` line of exit 0.
- 3.8 (amended 2026-12-06 (coordinator decision, accepted in the CR5 review)): the sanitized takeover line — one per
  lock of the lock module taken over (four kinds: data directory, hire, planner, decision), once per lock per run, no
  path; the transport's `session.lock` does not report.
