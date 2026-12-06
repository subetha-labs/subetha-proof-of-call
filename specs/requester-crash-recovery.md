# Requester crash recovery: locks that survive a real kill

**Status: lock takeover approved for implementation in review round 3 (2026-12-06); the quarantine resolver is
specified separately and is NOT approved.** The resolver (the operator command for a home in
`failed:cleanup_unconfirmed`) is in [`requester-quarantine-resolve.md`](requester-quarantine-resolve.md); it was
moved out of this document unchanged in the rules that stay here. Requirements, design and tasks in one document;
not built. History: revision 2 applied review 1, revision 3 review 2 (durability established by every acquirer);
this revision only removes the resolver. Gate for the work: independent review of each task's diff (section 6). File and line references are to commit `250a981`; E1's kill tests
(`tests/integration/requester-executor-kill.test.ts`, `-kill-daemon.ts`) are on E1's task branch and not yet in that
commit.

Everything in [`witness-requirements.md`](witness-requirements.md), [`delegated-d.md`](delegated-d.md) and
[`requester-executor-requirements.md`](requester-executor-requirements.md) stays in force. Ids E-4, E-5, E-6 refer
to the last one, DS-5 to `delegated-d.md`. This document amends exactly two existing rules (section 2.1).

## 0. Summary for the owner

- **Problem (a).** A requester that is really killed leaves lock files nobody can take over. After the restart
  nothing resumes until a person deletes them; a call that was already paid can pass `sessionBy` /
  `returnBundleBy` meanwhile (paid, no verdict).
- **Problem (b)**, a quarantined home without an operator command: moved to `requester-quarantine-resolve.md`.
- **Change (a).** `owner.lock`, `hire.lock`, `plan.lock` and `verify.lock` name their owner (pid, process start,
  boot, machine, pid namespace). A lock is taken over only when that owner is **confirmed dead** by the decision
  table of 3.2, by one atomic rename that cannot hit anybody else's lock. Otherwise it stays blocked and is
  reported, as today. After a takeover the **existing** resume table runs; nothing about purchases, counters or
  deadlines changes.
- **Not covered: these stay blocked and reported; a person acts as today.** A dead owner that is still a zombie,
  an owner whose identity could not be read, **every reused pid** — a live process that now has the dead owner's
  pid, whatever its start value: no platform has the start-value evidence of L-9 yet, so the pid-reuse rows are off
  on macOS and Linux (3.2) *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review); before: only a
  pid reused in the same clock tick or second)* — a restart inside a new container on the same boot, a home shared between hosts, lock files of older builds, and
  the two leftover states of C1's own `session.lock` / `prove.lock` (1.3).
- **Owner decision pending (OQ-2).** After a takeover, a script that runs `plan-call` again buys the **next** call
  each time, bounded only by the mandate. Default: no refusal is added.

## 1. Findings in the code

### 1.1 Every lock of the requester side

| Lock | Created by | Content today | A real kill leaves | What then blocks |
|---|---|---|---|---|
| `<data>/owner.lock` | `HireBudget.open` (`agents/requester-mcp/src/budget.ts:61-91`), exclusive creation | `<pid> <token>` | the file | Every start: `data_directory_in_use`. **Never taken over**, dead owner or not (`budget.ts:61-65`: "cannot be made safe with unlink-and-retry"); `poc serve` and `poc mcp` exit with the pid and "remove by hand" |
| `<home>/hire.lock` | `HireOrchestrator.run` (`agents/requester/src/hire.ts:383-399`) | empty | the file | `hire_in_progress`; for a child `child_hire_lock_held` (`agents/requester/src/child-runner.ts:667`) |
| `<home>/plan.lock` | `takePlanLock` (`agents/requester/src/plan-call.ts:165-183`), taken by `planCall` (`:201`) and `resumeCall` (`:634`) | empty | the file | `another_call_is_being_planned` |
| `<home>/calls/<n>/verify.lock` | `recordUnverified` (`agents/requester/src/verify.ts:67-73`) and `verifyExclusive` (`:363-383`, 20 polls of 500 ms) | empty | the file | `verification_in_progress`; the saved-verdict recovery of `verify.ts:290-303` is unreachable (its own comment, `:296-301`) |
| `<home>/calls/<n>/session.lock`, `<home>/prove.lock` | C1's transport (`agents/requester/src/transport-requester-executor.ts:224-294`) | JSON: pid, boot id, start time, token, optional `run` | the file | Normally nothing: taken over when the owner is certainly gone. Two leftover states stay with a person (1.3) |
| `<home>/calls/<n>/handover.lock` | worker-executor transport (`agents/requester/src/transport-worker-executor.ts:204`) | JSON: pid, token | the file | Nothing permanently: replaced when the pid does not exist |
| tree / budget journal | no lock of its own: "the daemon is the single writer (it owns the data-directory lock)" (`agents/requester/src/budget-tree.ts:5`, `:114`) | — | — | — |

At a `poc serve` start, a task with any leftover `hire.lock`, `plan.lock` or `verify.lock` is marked
`failed: stale_lock` and **not resumed** (`agents/requester-mcp/src/core.ts:180-201`, `:748-756`;
`packages/toolkit/src/serve.ts:212`). So three empty locks and `owner.lock` each stop automatic recovery; all four
are in scope (decided: an engineering necessity).

### 1.2 `owner.lock` and who holds it

- Taken by the requester MCP server (`agents/requester-mcp/src/server.ts:66`), `poc mcp`
  (`packages/toolkit/src/mcp.ts:233`) and `poc serve` (`packages/toolkit/src/serve.ts:244`). Only `poc serve`
  resumes unfinished tasks (`serve.ts:210`). Delegated children run inside the root's process
  (`child-runner.ts:650`), under the root's `owner.lock`, with their own `hire.lock`, `plan.lock` and
  `verify.lock` in the child's home.
- **Not** taken by the requester CLI (`agents/requester/src/cli.ts:271`, `:278`: `plan-call`, `verify`),
  `serve-task` (`agents/requester/src/serve-task.ts:149`, `:171`), direct library use of `planCall` /
  `resumeCall` / `verifyCall` / `HireOrchestrator`, or E1's kill daemon.
- Consequence: witness-design's sentence "a stale `plan.lock` after a crash can only be the dead owner's"
  (`specs/witness-design.md:528-531`) holds only under `poc serve` / `poc mcp`, and `owner.lock` itself is not
  crash-safe. The design therefore gives **each lock its own owner identity**, and no command may assume that
  holding `owner.lock` excludes a direct `verify`.

### 1.3 Identity evidence that exists today

- **C1's lock** (`transport-requester-executor.ts:224-294`): JSON written after exclusive creation; taken over when
  the boot id differs or `kill(pid, 0)` says `ESRCH` (`:268-271`), under a second exclusive file
  `<lock>.takeover` and a re-read of the token (`:273-292`). A live process with that pid, **even a reused pid**,
  keeps the lock (its comment, `:216-218`). `processStartedAtMs` is recorded but never compared, and is
  `Date.now() - uptime` (`:173`), which cannot be compared exactly. **Two states stay with the operator and are
  not changed here:** a taker that died holding `<lock>.takeover`, and a creator that died between creation and
  its first write (an empty file reads as "held").
- **Boot id** (`packages/runtime/src/gated-exec.ts:83-108`): `/proc/sys/kernel/random/boot_id` on Linux,
  `kern.bootsessionuuid` on macOS, `unknown` otherwise; only two well-formed, different ids prove another boot
  (`:114-117`). Reused here. In a container it is the host's id.
- **`confirmGroupGone`** (`gated-exec.ts:326-373`): identity is the process group plus a random token in the
  argument list. It **signals** (SIGKILL) a group whose leader carries the token (`:346`); a token outside the
  group or a failed listing is `ambiguous`; a member without the token (a process caught mid-exit without its
  arguments included) is `ambiguous` only if it is still listed after the bounded re-list (at most three more
  listings, 100 ms apart, within the limit; nothing signalled meanwhile) (amended 2026-12-06 (coordinator
  decision)). Zombies are left out of its listing (`:288`). It stays the only judge of what a dead owner left
  **running**; lock ownership never replaces it.
- **Worker execution store** (`agents/worker-service/src/execution-store.ts:541-712`): a **baton** — one directory
  entry named `free` or `owner.<pid>…`, moved only by a `rename` that names its source, so of several contenders
  exactly one wins. It fsyncs **the baton directory and its parent** before an acquisition is reported (`:659-660`)
  and documents the one state its first initialization can leave (an empty directory, `:556-563`).
- **Process start time** is used nowhere for locks. Available without native modules: Linux `/proc/<pid>/stat`
  field 22 (clock ticks since boot); macOS `ps -o lstart= -p <pid>` (the stored start second, formatted with the
  caller's time zone and locale).

### 1.4 Quarantine today

Moved to `requester-quarantine-resolve.md` (its section 1).

## 2. Requirements

### 2.1 Amendments to existing rules

- **DS-5** becomes: "A lock whose owner is confirmed dead under CR-3 is taken over automatically; the takeover is
  logged with the dead owner's pid and the lock's age. Any other lock that blocks is reported with its pid (if it
  names one) and age, and is never deleted or taken over automatically."
- **witness-design 6.1 "Locks"** becomes: "`plan.lock`, `verify.lock`, `hire.lock` and `owner.lock` name their
  owner and follow `requester-crash-recovery.md`. No lock is judged stale because another lock is held."

E-4, E-5 and E-6 are unchanged; CR-6 says how that is kept.

### 2.2 Requirements

| Id | Requirement |
|---|---|
| CR-1 | **Automatic progress, qualified.** On a supported file system (3.1), after a requester process is killed at any point and started again on the same machine (same boot or after a reboot), each of `owner.lock`, `hire.lock`, `plan.lock`, `verify.lock` whose owner the decision table of 3.2 calls **dead** is taken over without a person, and the restarted requester reaches the resume table of requester-executor design 5.5 (witness design 6.1 for the other transports) and the saved-verdict validation. **Not promised:** the rows of 3.2 that answer `blocked` (zombie owner, required identity unknown, a reused pid — with an equal start value on any platform, and with any start value on a platform without L-9's evidence, which at CR1 is every platform *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))* —, another pid namespace or machine), old-format files, and C1's two leftover states (1.3). These stay as CR-7 says. |
| CR-2 | **Owner identity.** A lock names its owner by pid, process start value, boot id, machine id, pid-namespace id and a random token. The identity is complete at the instant the lock becomes visible. No process reports a lock as held before that same process has made the lock directory and its name durable (3.1). |
| CR-3 | **Confirmed dead** = a row of the decision table of 3.2 that answers `dead`, with every piece of evidence that row requires present and well-formed. Nothing weaker permits a takeover. The table has one precedence order; boot identity is judged before pid and start value. |
| CR-4 | **Never** (each has a discriminating test, 5.1): (a) take over a lock whose owner is alive, or for which evidence a row requires is missing, unreadable or contradictory; (b) use the lock's age or any clock value as evidence — age is reported only; (c) remove, rename or replace an entry other than the exact one that was judged, in particular a replacement owner's; (d) take over or change a lock of the old formats. |
| CR-5 | **Race safety.** Of any number of processes that try to acquire or take over the same lock at once, at most one holds it afterwards. A process that dies in the middle of a first use, an acquisition, a takeover or a release leaves a state the next process handles by CR-3 without a person. |
| CR-6 | **Nothing else changes.** A takeover grants only what the lock granted. It is not containment evidence: a dead owner's children may be alive, and the session and prove checks of E-5 run exactly as before, after the lock is held, before any protected work or deletion. A takeover does not bypass a quarantine; does not repeat a purchase or re-sign; does not reset or skip `attachAttempts`, `prove.attempts` or any other counter; does not extend or re-read any deadline; does not attach again without the authoritative no-claim answer of E-4; does not read, keep or delete plaintext outside E-6. No new state transition and no new request is introduced on the resume path. |
| CR-7 | **Cannot confirm → as today.** The operation answers with today's reason (`data_directory_in_use`, `hire_in_progress`, `another_call_is_being_planned`, `verification_in_progress`), nothing is signalled, deleted or sent, deadlines keep running, and the report names the lock, the recorded pid, its age and the table row (3.7). |
| CR-8 | **Old lock files.** A regular file at a lock's path carries no ownership proof: never taken over or removed automatically, reported as an old-format lock, removed by a person while no requester runs. An older build can never acquire a lock path the new build has initialized. |
| CR-9 | **Several processes, and children.** CR-3…CR-5 hold for any mix of `poc serve`, `poc mcp`, the requester CLI, direct library use and the homes of delegated children, with or without `owner.lock` held. |
| CR-10 | Moved to `requester-quarantine-resolve.md`. |
| CR-11 | Moved to `requester-quarantine-resolve.md`. |
| CR-12 | **Reported, not silent.** A block is logged once per process for each distinct lock entry; a takeover is logged once, by the process whose rename succeeded. `poc serve` lists at start what is *eligible for takeover* and what stays blocked. |
| CR-13 | **Bounded latency.** One acquisition takes at most 3 s, one inspection at most 1 s, on a monotonic clock, including every process lookup and wait; when the budget ends the answer is `blocked`, never `dead`. *Amended 2026-12-06 (coordinator decision, accepted in the CR1 review):* the bound covers what the module can stop — process lookups, waits and retries — and the module starts none of them in the last 250 ms of a budget. Synchronous file-system calls (`rename`, `fsync`, `readdir`, `mkdir`) cannot be interrupted and are **not** bounded; the 250 ms reserve is an allowance for them, not a hard guarantee, and an acquisition whose own fsync was slow still answers `held`. Of the sweep of leftover `*.init-*` directories, the checks and removals are bounded by a count per acquisition; the one listing of the parent directory and the selection over its names are not — they grow with the number of entries in that directory. |

### 2.3 Out of scope

C1's `session.lock` / `prove.lock` (including their two leftover states) and the worker-executor `handover.lock`;
their lock code is not edited. The worker and the witness. Resuming tasks from `poc mcp`. A restart in a new pid
namespace on the same boot, a home on an unsupported or shared file system, a cloned or restored virtual machine
(3.8). Resolving a quarantine (`requester-quarantine-resolve.md`).

## 3. Design

### 3.1 Lock format, creation and durability (new `packages/runtime/src/owner-lock.ts`)

A lock is a **directory at the lock's existing path** (`owner.lock`, `hire.lock`, `plan.lock`, `verify.lock`) that
holds exactly one entry, the baton:

```
<lock>/free
<lock>/owner.<pid>.<start>.<pidns>.<bootId>.<machineId>.<atMs>.<token>
```

- `start`: `l<ticks>` (Linux, `/proc/<pid>/stat` field 22, parsed after the last `)`), `m<epoch seconds>` (macOS,
  `/bin/ps -o lstart= -p <pid>` run with a fixed environment `LC_ALL=C`, `TZ=UTC`, parsed by a fixed pattern), or
  `u`. `pidns`: the digits of `readlink /proc/self/ns/pid` on Linux, `0` on macOS, `u` unknown. `bootId`:
  `readBootId()` of `gated-exec.ts`, or `u`. `machineId`: `/etc/machine-id` (Linux), `kern.uuid` (macOS), or `u`.
  `atMs`: wall clock at acquisition, **reported only**. `token`: 128 random bits.
- The process reads its own identity once and caches it — once it is complete: an identity with a field that
  could not be read (a lookup failed or was cut off) is used for that call only and read again by the next
  *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))*. The module is synchronous (`takePlanLock`,
  `recordUnverified` and `HireBudget.open` are): file reads on Linux; on macOS `execFileSync` with a fixed `PATH`
  and a timeout that is the rest of CR-13's budget, at most 1 s.
- **First use** (the path does not exist):
  1. `mkdir <lock>.init-<token>` and `mkdir` its child `free`;
  2. **fsync the new directory** (its entry `free` is durable before the directory can be seen under the lock's
     name);
  3. `rename(<lock>.init-<token>, <lock>)`. The initializer syncs nothing more: the rule below does.

  A failure of step 1 or 2 removes the temporary directory and reads the path again if a lock path exists by then
  (a holder of a lock directory another initializer published meanwhile may have cleared this temporary directory
  away); only if the path is still absent is the answer `blocked: lock_io_error` *(amended 2026-12-06 (coordinator
  decision, accepted in the CR1 review); before: `lock_io_error` unconditionally)*. A failure of step
  3 (the path exists and is not an empty directory: another initializer won, or a regular file is there) removes
  the temporary directory and reads the path again. `rename` **replaces an existing empty directory**; the protocol does not
  rely on it failing: an empty directory is never produced here (step 2), it is `blocked` when found (3.2), and if
  one appears between the look and the rename the result is a well-formed lock and every later initializer's
  rename fails on the non-empty destination. Leftover `*.init-*` directories of a dead initializer are removed by
  a later holder; `HireBudget`'s "directory already used" check ignores them. *Amended 2026-12-06 (coordinator
  decision, accepted in the CR1 review):* a candidate (`<lock>.init-<32 hex>`) is removed only after its whole shape
  was checked — a real directory, not a symbolic link, that is empty or holds exactly `free`, itself a real empty
  directory; anything else is left untouched, nothing is removed recursively. One acquisition checks at most a
  fixed number of candidates (8); the same holder's later acquisitions go on with the rest. **Boundary:** the
  protocol protects against cooperating processes. If a checked initializer directory is replaced by a symbolic
  link between the check and the removal, the removal of its `free` child is redirected to the link's target;
  closing that needs removal relative to an open directory handle, which Node's synchronous API does not offer.
- **Acquire**: `rename(<lock>/free, <lock>/owner.<mine>)`. **Release**: `rename(<lock>/owner.<mine>, <lock>/free)`;
  `ENOENT` here is logged as `lock_lost` and never repaired. **Held?** = the entry with my token exists.
- **Durability rule (every acquirer, not the initializer).** After its acquiring or takeover rename succeeded and
  **before it reports `held`**, a process fsyncs the lock directory and then its parent — unless this same process
  has already done both successfully for this lock directory (same device and inode). A failed sync → the baton is
  renamed back to `free` and the answer is `blocked: lock_io_error`. So whoever reports `held` has itself made the
  directory, its name and a baton durable, whatever another initializer did or failed to do; no cross-process
  "initialized" fact is trusted. Cost: two fsyncs on a process's first acquisition of each lock (every
  acquisition, for a `verify.lock` used once).
- Beyond that rule, later acquisitions, takeovers and releases are **atomic, not durable**, and need not be: after
  a process crash the kernel's view survives; after a power loss the entry that reappears (`free`, or an owner of
  the previous boot) is judged by the table like any other.
- **Supported file systems**: local ones on which a `rename` inside one directory is atomic and an fsync of a
  directory persists its entries — APFS and HFS+ on macOS, ext4, XFS and Btrfs on Linux. Not supported: NFS, SMB,
  FUSE and other network or pass-through mounts (including a host directory mounted into a container through a
  file-sharing layer). The module does **not** detect the file system; on an unsupported one nothing here is
  promised. tmpfs gives exclusion but no durability.
- The lock directory stays for good. An older build's exclusive creation on that path fails forever (CR-8);
  returning to an older build means removing the lock directories by hand.

### 3.2 Decision table and takeover

`acquire(lockPath)` answers `held` (with `release`), `busy` (a live owner) or `blocked` (with the row).
`inspect(lockPath)` evaluates the same table without renaming and without waiting, and answers `free`, `busy`,
`blocked` or `eligible` (the owner is dead by the table; a later acquisition takes it over).

1. `lstat(lockPath)`. Absent → first use (3.1), then 2. Not a directory → `blocked: old_format`.
2. `readdir`. Not exactly one entry (none, two or more) → `blocked: not_a_lock_directory`. A listing taken while
   another process renames the baton is not guaranteed to show exactly one entry, so this answer can also be a
   transient refusal during valid contention: blocked, nothing taken over, and the next call reads again *(amended
   2026-12-06 (coordinator decision, accepted in the CR1 review))*.
3. `free` → rename it to my owner name: success → the durability rule of 3.1, then `held`; `ENOENT` → 2.
4. `owner.X…` → the table below, **first matching row, top to bottom**. `dead` →
   `rename(<lock>/owner.X…, <lock>/owner.<mine>)`: success → the durability rule, then `held` and one log line;
   `ENOENT` → 2.
5. Steps 2–4 repeat until CR-13's budget ends, then `busy` if the last entry seen was `free` or a live owner, else
   `blocked: budget_exhausted`.

*Amended 2026-12-06 (coordinator decision, accepted in the CR1 review) — lookups that run out of time.* A lookup of
the **owner** (its state and start value) that does not answer within its time (the rest of the budget, at most 1 s)
answers `blocked: budget_exhausted` at once, also when the acquisition's budget has time left: nothing is concluded
from it and no further lookup is made. (While an acquisition waits for an exiting owner under T9, the existence
check `kill(pid, 0)` is repeated to the end of the budget, so `ESRCH` inside the budget is always seen; only the
state lookup is no longer started in the last 200 ms, where it could only be cut off.) A lookup of the process's
**own identity** that does not answer leaves that field unknown for this call, and the next call reads the identity
again. An unknown own field matters **only to the rows that need it as evidence**, in the table's order:

- own boot id unknown → T2, for every entry that parses;
- own machine id unknown → only where the boot ids differ (T4 in place of T3); where they are equal it is not
  needed (T5 requires both machine ids to be known and different) and the later rows judge as usual;
- own pid-namespace id unknown → T6, for every entry of the same boot;
- own start value unknown → only where the recorded pid is this process's own (T7: `start_unknown`); it does not
  keep T8…T13 from judging another pid, which compare the recorded value with the one read for that pid.

| # | Condition (evaluated in this order) | Evidence the row needs | Answer |
|---|---|---|---|
| T1 | The entry name does not parse | — | `blocked: owner_unreadable` |
| T2 | The recorded or the current boot id is not well-formed | — | `blocked: boot_unknown` |
| T3 | Boot ids differ; recorded and current machine id well-formed and equal | both boot ids, both machine ids | **dead** (`written before the last boot`). Pid, start value and pid namespace are **not** consulted: a reboot ended every process and namespace |
| T4 | Boot ids differ; a machine id unknown or different | — | `blocked: other_machine_or_unknown` |
| T5 | Boot ids equal; both machine ids well-formed and different | — | `blocked: conflicting_identity` |
| T6 | Boot ids equal; recorded or current pid-namespace id unknown, or they differ | — | `blocked: other_pid_namespace` |
| T7 | Recorded pid is this process's pid | own start value | recorded and own start well-formed, same method: equal → `busy` (this process); different → **dead** (`pid reused`) on a platform with L-9's evidence, `blocked: start_unknown` on one without; otherwise `blocked: start_unknown` *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))* |
| T8 | `kill(pid, 0)` answers `ESRCH` | boot ids, pid namespace (T2, T6) | **dead** (`no such process`). The start value is not needed and may be `u` |
| T9 | The process exists and is a zombie | — | `acquire` waits for it to be reaped within the budget, then T8 again; still a zombie → `blocked: owner_exiting`. `inspect` → `blocked: owner_exiting` at once |
| T10 | The process exists; its start value cannot be read because it ended meanwhile | — | T8 once more; otherwise as T11 |
| T11 | The process exists; the recorded start is `u`, the read fails, or the methods differ | — | `blocked: start_unknown`. An unreadable start is never read as death |
| T12 | The process exists; start values well-formed, same method, **equal** | both start values | `busy`. A pid reused within the same tick or second lands here and stays blocked: an availability limit, never a theft |
| T13 | The process exists; start values well-formed, same method, **different** | both start values, and L-9's evidence for the platform | **dead** (`pid reused`) on a platform with L-9's evidence; `blocked: start_unknown` on one without *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))* |

Machine identity is required only where the boot ids differ (T3): equal well-formed boot ids already name one
running kernel. CR-4 (a) is the table read row by row; "another machine" is T4/T5, "another namespace" is T6 and
applies only within one boot.

The danger in T13 is a start value that changes for the **same live process**; precision only costs availability
(T12). CR1 must show the value's stability (5.1, L-9) before T13 and T7's `dead` are enabled on a platform.

*Amended 2026-12-06 (coordinator decision, accepted in the CR1 review; before: "where it is not shown, that platform
records `u` and T11 applies").* A readable start value is **always recorded and compared**, on every platform. The
per-platform gate disables only the answers that conclude a **death** from a start value — T7's `dead` and T13: on a
platform without L-9's evidence, equal values are `busy` (T7, T12) and different or unreadable values are `blocked:
start_unknown`; neither grants ownership. T3 and T8 do not depend on the gate. This keeps a live owner `busy` there;
it cannot promise `busy` on a platform whose value really changes (that owner is `blocked`, never taken over).
Entries already written with `u` stay `blocked` (T11) while their pid exists. **State at CR1: the gate is off on
macOS and on Linux** (L-9), so a reused pid stays blocked on both until a platform is enabled.

There is no second lock, no temporary file and no delete in a takeover: the one `rename` names the entry judged.

**Race analysis.**

| Case | What happens |
|---|---|
| Two restarted processes judge the same dead owner X | Both call `rename(owner.X, owner.<own>)`. The source exists once: one succeeds, the other gets `ENOENT`, reads again, finds a live owner → `busy` — or, if its listing was taken while the winner's rename was under way and did not show exactly one entry, `blocked: not_a_lock_directory` for that one call (step 2); never `held` *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))* |
| A takeover while the original owner is alive | Not attempted: T12 is `busy`, T9–T11 are `blocked`. `dead` is a fact of the same kernel and pid namespace (T8, T13) or of a reboot of the same machine (T3). Where those facts can be wrong: 3.8 |
| A replacement owner's lock | A's takeover turned `owner.X` into `owner.A`. B, which judged X earlier, renames `owner.X`: `ENOENT`. B cannot move `owner.A` without judging A. No step names an entry other than the one judged (CR-4 c) |
| An owner whose lock was taken over releases | Its `rename(owner.<own>, free)` fails with `ENOENT`: `lock_lost`; the replacement's entry is untouched |
| A crash in the middle of a takeover | A takeover is one rename. Before it: `owner.X` still there. After it: `owner.T` of the dead taker, judged like any owner |
| A crash between acquire and work, work and release, or in the release | `owner.<dead>` or `free` |
| A kill during first use | Before step 3: a leftover `*.init-*` directory. After it: a complete lock directory with `free` |
| Power loss during first use | The child is durable before the rename (step 2), so the lock directory, if it survives, holds a baton. If the rename did not survive: a leftover `*.init-*` or nothing — and nobody had reported `held`, because every reporter synced the directory and the parent itself |
| A initializes and pauses (or its sync fails); B finds the directory and acquires | B runs the durability rule itself before reporting `held`. If B's sync fails, B gives the baton back and answers `lock_io_error` |
| Power loss after an acquisition or a release | An earlier entry reappears: `free`, or an owner of the previous boot → T3 (T2/T4 if identity was unreadable: blocked) |
| An older build starts while the new one holds or has released | Its exclusive creation fails on the directory: it reports a lock, as today |
| An older build's file appears before the new build's first use | Step 3 of first use fails on the file; read again → `old_format` |
| The same process asks twice | T7 → `busy` when no earlier row answers first and the recorded and the own start value are well-formed, of the same method and equal. What an unreadable own field does follows from the evidence each row needs: boot id unknown → T2 `blocked`; pid-namespace id unknown → T6 `blocked`; start value unknown → T7 `blocked: start_unknown`; machine id unknown → no effect here (the boot ids are equal, so no row needs it) and the answer is still `busy`. Never `held` *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))*; in-process queues (`verify.ts` `inProcess`) stay as they are |

### 3.3 Where it runs

| File | Change |
|---|---|
| `agents/requester/src/plan-call.ts` | `takePlanLock` (`:165-183`) calls `acquire(<home>/plan.lock)`. `held` → as today. `busy` and `blocked` → `undefined`, so `planCall` (`:201-202`) and `resumeCall` (`:634-635`) answer `another_call_is_being_planned` unchanged; the row is logged. Nothing else in the file changes |
| `agents/requester/src/verify.ts` | `recordUnverified` (`:67-73`): `acquire` once; not `held` → `verification_in_progress`. `verifyExclusive` (`:363-383`): `busy` is polled as today but the whole wait, acquisitions included, ends after 10 s on a monotonic clock, subject to CR-13's exception: a synchronous file-system call that is under way when the time ends cannot be cut short *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))*; `blocked` answers `verification_in_progress` at once. The comment at `:296-301` is replaced |
| `agents/requester/src/hire.ts` | `run` (`:383-399`): `acquire(<home>/hire.lock)`; not `held` → `hire_in_progress`. `child-runner.ts` is not edited |
| `agents/requester-mcp/src/budget.ts` | `HireBudget.open` (`:61-91`) uses `acquire(<data>/owner.lock)`; `close` (`:165-175`) releases. `data_directory_in_use` keeps `ownerPid` / `ownerAlive` and gains the row. `#load` ignores `owner.lock.init-*` |
| `agents/requester-mcp/src/core.ts` | `homeLocksOf` (`:180-201`) uses `inspect` and separates `eligible` from `busy` / `blocked`, within 5 s per task (locks not inspected in time count as blocked; the 5 s are subject to CR-13's file-system exception *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review))*). Only `busy` / `blocked` locks give `stale_lock` (`:748-756`); with only `eligible` ones the task is queued and the takeover happens when the hire acquires. `staleLockNote` (`:1020`) is reworded |
| `packages/toolkit/src/serve.ts`, `agents/requester-mcp/src/tools.ts` | The start report and `lockMessage` use the texts of 3.7 |

### 3.4 What happens after a takeover

Nothing new. The holder runs the code that ran before behind a lock removed by hand:

- **`owner.lock`**: `poc serve` resumes unfinished tasks from their records (`serve.ts:210`, DS-2); the budget file
  is read as written.
- **`hire.lock`**: the orchestrator continues from the hire record and the seq states. A seq whose call has a
  ledger line goes to `resumeCall` (`hire.ts:680`); a seq with none goes to `planCall` with `expectCallNumber`
  (`hire.ts:662`), which asserts the number under the lock (`plan-call.ts:201-215`). No purchase is repeated.
- **`plan.lock`**: `resumeCall` runs `sweepDecidedCalls`, then the resume table. For requester-executor that is
  design 5.5: step 0 (the recovery check for every recorded identity, under C1's `session.lock`), the quarantine
  check, then the row for the recorded state. `attachAttempts` and `prove.attempts` are read from
  `execution.json`; deadlines from the call record. An `ambiguous` answer still ends in
  `failed:cleanup_unconfirmed` and the home block.
- **`verify.lock`**: `verifyLocked` first reads a saved verdict (`existingVerdict`): a not-verified file without
  its ledger line is completed, a verified one only if the saved evidence supports it (`evidenceSupports`).
  Otherwise `collect` proves within 5.4's bound or answers pending. No verdict is decided twice.
- **C2's cleanup**: `cleanupDecided` and the sweeps take `session.lock` themselves, run the recovery check first
  and keep a quarantine; a taken-over `plan.lock` gives them nothing more.
- **Quarantine**: the home block is checked by the transport after the locks are held (`reserve`, `#drive`,
  `collect`). A takeover in a quarantined home leads to exactly today's refusals.

**A new call after a crash — owner decision pending (OQ-2); the default below applies unless the owner decides
otherwise.** `planCall` is not changed. In a home whose previous planner died, a caller that runs `plan-call` again
gets the **next call number and a new purchase**, as it does today once the lock was removed by hand; the
interrupted call's reservation stays counted and its number is never reused. Consequence: the leftover file no
longer stops a script that re-runs planning after each crash; it buys one more call per run until the mandate's
call count or total is reached. That is a new call under the mandate, not a repeated purchase, but it is not the
same as resuming the interrupted one. The hire flow is not affected (it resumes a reserved call and plans only an
unreserved seq). Test L-20 shows exactly this behaviour and its bound.

### 3.5 Old-format files

`inspect` and `acquire` treat a regular file at a lock path as `old_format`: reported with its path, its size, the
pid if the old `owner.lock` names one, and its age; never changed. `poc serve` marks the task `stale_lock` as today.
After a person removed the file, the next acquisition initializes the directory.

### 3.6 Interface note for the quarantine resolver

The resolver itself is specified in `requester-quarantine-resolve.md` and is not part of this document's approval.
What it relies on from the lock module, all of it already stated above:

- `acquire(lockPath)` answers `held`, `busy` or `blocked` within CR-13's budget and never waits beyond it — as
  CR-13 qualifies it: lookups, waits and retries are bounded, synchronous file-system calls are not *(amended
  2026-12-06 (coordinator decision, accepted in the CR1 review))*. The
  resolver calls it once per lock, as a try-lock, on `owner.lock`, `hire.lock`, `plan.lock` and `verify.lock`.
- `acquire` can be called on `owner.lock` directly, without `HireBudget.open`.
- First use, acquisition, takeover and release change only lock directories.
- That document's task CR3 adds one read-only function, `holds(lockPath)`, to the module after CR1 is integrated;
  it changes no rule of 3.1 or 3.2.

### 3.7 Texts and reporting

- Takeover (once, by the process whose rename succeeded): `requester: took over <lock> from process <pid>, which is
  gone (<rule>; lock age <n> s)`; `<rule>` is `no such process`, `pid reused` or `written before the last boot`.
- Block (once per process for each distinct lock path and entry name; a polled lock is not logged again): `requester:
  <lock> is held and its owner cannot be confirmed gone (<row>; process <pid|unknown>; lock age <n> s). Nothing was
  taken over. If no requester is running, remove it by hand.` Rows: `old_format`, `owner_unreadable`,
  `boot_unknown`, `other_machine_or_unknown`, `conflicting_identity`, `other_pid_namespace`, `start_unknown`,
  `owner_exiting`, `not_a_lock_directory`, `budget_exhausted`, `lock_io_error`.
- Live owner: today's messages, unchanged.
- `poc serve` at start, from `inspect`: `eligible for takeover: <lock> (process <pid> is gone)` per such lock — a
  forecast, not a takeover; the takeover line follows when the queued hire acquires — and one block line per
  blocked lock, then today's `NOT resumed` line for tasks that stay `stale_lock`.
- *Amended 2026-12-06 (coordinator decision).* The start report's existing line `task <id> NOT resumed: lock file(s)
  left by a process that is gone (remove by hand after checking, then restart): <locks>` is kept byte for byte, also
  for a task kept from resuming by a lock whose owner is **alive** (`busy`). There its wording misstates the cause:
  the process is not gone. This is a known inaccuracy, to be corrected by a later text change; the code and the line
  are not changed by this amendment.

### 3.8 Not guaranteed

- **Another pid namespace on the same boot** (a container restarted, or a second container on the same volume):
  T6, blocked.
- **A shared or unsupported file system.** Not detected. A `free` baton carries no host, so a second host on a
  shared volume acquires it like anyone; an owner entry of another host is blocked (T4) only where machine ids
  are readable and differ. Unsupported.
- **A cloned, snapshotted or restored machine**, or two machines with the same machine id and boot id: T3, T8 and
  T13 can be wrong. Unsupported.
- **Identity that cannot be read** (no `/proc`, `ps` or `sysctl` missing or failing, `hidepid`): locks are still
  exclusive; takeover is limited to the rows whose evidence exists, or does not happen.
- **A reboot does not resolve everything**: with boot or machine id unreadable an old owner stays blocked (T2, T4);
  old-format files and C1's leftover states stay.
- **An owner that lost its lock** to a wrong judgement in one of the cases above learns it only at release
  (`lock_lost`); what it did meanwhile is not undone.
- **An older build running at the same time** as a new one in a home the new build has never initialized.
- **Verified and not verified at CR1** *(amended 2026-12-06 (coordinator decision, accepted in the CR1 review);
  before: all of it "not verified yet")*. Run on macOS (macOS 26.1, Darwin 25.1.0; tests L-9): `lstart` of one live
  process is the same before and after `exec` (a shell that execs node, and node replacing itself), read by the
  process itself and by others, and the same for readers started with other `TZ`, `LANG` and `LC_ALL`. **Not run:**
  a clock adjustment on macOS (no clock-step test; hence the pid-reuse rows stay off there), that `kern.uuid` is
  the same across reboots, and everything on Linux (field 22 across `exec` and reader environments, a clock step,
  `/etc/machine-id` across reboots).

## 4. Alternatives considered

| Alternative | Why not |
|---|---|
| **Derive staleness from `owner.lock` only** (whoever holds it may delete the inner locks) | `owner.lock` is not held by the CLI, `serve-task`, library use or the tests (1.2), and is itself never taken over today. It would also delete by path — the unlink-and-retry `budget.ts:61-65` rules out |
| **OS advisory locks** (`flock` / `fcntl`, released by the kernel at death) | The right primitive, but Node's `fs` exposes neither; it needs a native module or a helper process per lock, against "no new dependency" and the published single-file toolkit. A helper process holding the lock is a second thing to contain under E-5 |
| **A lease with heartbeats** | Staleness becomes age, which CR-4 (b) forbids: a stopped, swapped or debugged owner looks dead while alive, and a clock change shortens or extends the lease |
| **C1's scheme reused as is** (JSON file, `<lock>.takeover` guard) | Sound against stealing, but it leaves two operator states (1.3), treats a reused pid as alive forever and compares no start time. C1's own locks stay as they are: they also carry `run` and are not this change's code |
| **Baton as a guard, regular file as the lock** (the worker execution store's exact shape) | Equivalent safety with two more files per lock; the directory at the lock's own path already keeps older builds out |

## 5. Tasks

**Order rule and whole-file reservation.** A task holds every file it names **as a whole**; different sections of
one file never permit two writers ([`worker-executor-tasks.md`](worker-executor-tasks.md) section 3, "the order
rule"; [`requester-executor-tasks.md`](requester-executor-tasks.md) section 3).

- `plan-call.ts`, `verify.ts`: the chain C2 → WR2 → … → CZ1 → CZ3. **CR2 takes its place after WR2 and WR3 are
  integrated**: before CZ1 if CZ1 has not been cut by then, otherwise after CZ1 (and CZ3 if it runs). CR2 does not
  run while CZ1 or CZ3 holds the file, and the reverse. (The resolver's task CR3, in the other document, takes the
  place after CR2 under the same rule.)
- `hire.ts`: C2 → WR2 → WR3 → then **CR2 and WN1 strictly one after the other**, whichever is cut first integrated
  before the other is cut.
- `core.ts`, `packages/toolkit/src/**`: C3 → WT1 → CZ1 / CZ2 → CZ3 → F2. CR2 (`core.ts`, and `serve.ts` for the
  start report) is cut after WT1 and never while a CZ task or F2 holds those files.
- `budget.ts`, `tools.ts`: owned by no running task.
- CR1 touches only new files and can start now. The coordinator records the order actually taken.

| Task | Scope | Files (only this task edits them while it runs) | After | Tests (5.1) |
|---|---|---|---|---|
| CR1 | The lock module: identity, first use and its sync order, acquire, release, takeover, `inspect`, budgets | new `packages/runtime/src/owner-lock.ts`; new `tests/runtime/owner-lock.test.ts`; new `tests/runtime/owner-lock-daemon.ts` | — | L-1…L-12 |
| CR2 | Wire the module into the four locks; `eligible` versus blocked at start | `agents/requester/src/plan-call.ts`, `verify.ts`, `hire.ts`; `agents/requester-mcp/src/budget.ts`, `core.ts`, `tools.ts`; `packages/toolkit/src/serve.ts` (the start report of 3.3; it was listed under CR3 before the split); the existing tests that assert lock files by path | CR1; **WR2, WR3**; WT1 for `core.ts` and `serve.ts`; never with WN1, CZ1, CZ3, F2 | L-13, L-14; existing suites green with unchanged reason strings |
| CR3 | Moved to `requester-quarantine-resolve.md` (not approved) | — | — | — |
| CR4 | Real-kill integration of the lock takeover | `tests/integration/requester-executor-kill.test.ts`, `requester-executor-kill-daemon.ts` (E1's; after E1 is integrated); new `tests/integration/requester-crash-recovery.test.ts` | CR2, E1 | L-15…L-20 |
| ★ | **Review gate, every task** | — | each task | Independent review of the actual diff (section 6). No task is integrated without APPROVE |

### 5.1 Test matrix

Kills are real signals to real processes; requests, purchases and attaches are counted at the Router and witness
doubles, outside the code under test. Every negative case also has its positive twin in the same file, so that a
build in which takeover never happens fails.

| Id | Never-list item / property | Discriminating test | Task |
|---|---|---|---|
| L-1 | Never steal a live owner's lock | An owner paused (SIGSTOP), not killed → `busy`; its entry name unchanged; after SIGCONT its release succeeds | CR1 |
| L-2 | Never on ambiguous evidence | One case per `blocked` row T1, T2, T4, T5, T6, T7, T9, T11, each built by a crafted entry or an injected reader, including **conflicting fields** (dead pid but unknown boot; other boot but other machine; equal pid and start but another boot → T3 `dead`, not `busy`) | CR1 |
| L-3 | Never on age alone | An entry with `atMs` years old, and the directory's times set to the past, with a live owner → `busy`; a fresh entry of a dead owner → taken over; the clock mocked forward and back changes no answer | CR1 |
| L-4 | Never a replacement owner's lock | B judges dead X and is held before its rename; A takes over; B continues → `ENOENT`, B ends `busy`, `owner.A` unchanged. X's stale release (injected) → `lock_lost`, `owner.A` unchanged | CR1 |
| L-5 | Exactly one holder | N processes on `free`, and N on one dead owner → exactly one `held` each time, repeated | CR1 |
| L-6 | Malformed directories | Empty, two entries, a foreign name → `blocked`, nothing renamed or removed | CR1 |
| L-7 | Pid-lookup exit races | The owner exits between `kill` and the start read (injected, and with a real short-lived process) → T10: `dead` only through `ESRCH`, else `blocked`; never `dead` from a failed read | CR1 |
| L-8 | Start-value collisions | A different process with the same pid and an equal start value (injected) → `busy` (T12) | CR1 |
| L-9 | Start-value stability (gate for T7/T13 per platform) | The value of one live process read before and after it calls `exec`; read by the process itself and by another, and by readers run with different `TZ`, `LANG`, `LC_ALL`; on each supported platform version in CI. **Clock adjustment:** either a real test (the system clock stepped forward and back while the process lives, on a runner or virtual machine that permits it), or platform evidence recorded in the task's evidence that the value does not derive from the adjustable clock — for Linux, that field 22 counts ticks since boot (the kernel's documentation of `/proc/<pid>/stat`). A changed reader time zone is **not** such evidence. Repeated plain reads alone do not pass. Without this, T7's and T13's `dead` stay disabled on that platform. *Amended 2026-12-06 (coordinator decision, accepted in the CR1 review):* a disabled platform still records and compares the start value (3.2); only the death answers are off. **What enables a platform:** a recorded real clock-step test on that platform, or a version-matched proof that the reported value of a live process is immutable, accepted by a later amendment of this document — together with every other part of this row run on that platform, none skipped or left to do (the test suite fails if a platform is enabled while a part was skipped). **State at CR1: macOS disabled** — exec and reader TZ/locale parts pass, no clock-step test; the value is a wall-clock sample stored at fork, which is not "does not derive from the adjustable clock", and the source reading offered (summarized, not matched to the running kernel, not exhaustive) is partial evidence only. **Linux disabled** — not run | CR1 |
| L-10 | Initialization and release crashes | A kill at each step of first use, and between acquire/release renames → next process proceeds without a person. Sync order asserted through the fsync seam: new directory before the rename; lock directory and parent by **each** process before its first `held`. **Concurrent initializers:** A paused after its rename, B acquires → B has synced both before `held`; then A. **Failed parent sync:** for the initializer and for a later acquirer → `lock_io_error`, baton back to `free`, and the next acquirer syncs again. A simulated loss of everything not synced, at every point at which some process had reported `held`, leaves a lock directory with one baton | CR1 |
| L-11 | Old and new build contention | The old exclusive-create code (kept in the test) against the new module in every order: file first → new is `old_format`, file byte-identical; directory first → old gets `EEXIST`; both at once → one owner | CR1 |
| L-12 | Budgets | A reader that hangs → `blocked: budget_exhausted` within 3 s (`acquire`) and 1 s (`inspect`); never `dead` | CR1 |
| L-13 | Old-format files in the product | Each of the four locks as an old file → today's reason, file byte-identical, `stale_lock` at `poc serve` | CR2 |
| L-14 | Reporting | `eligible` at start, the takeover line later and once; a polled blocked lock logged once | CR2 |
| L-15 | Automatic recovery (E1's assisted cases) | Every E1 case that removes `plan.lock` or `verify.lock` by hand asserts recovery with **no file removed by the test**, including the kill between the verdict file and its ledger line (line completed from the saved evidence, nothing decided anew) and the kills while proving | CR4 |
| L-16 | Never repeat a purchase; exactly one resumer | Two restarts at once after a kill at each planning point → one resumes; the Router double sees no second purchase for that payment id | CR4 |
| L-17 | Never reset counters, never extend deadlines | Kill and restart repeatedly at `attach_sent` (no claim) and while proving: attach requests at the witness double ≤ 3 and prove starts ≤ 2 **in total**; `attachAttempts` / `prove.attempts` only grow; every deadline field of every record byte-equal before and after; past `sessionBy` / `returnBundleBy` the call ends not verified | CR4 |
| L-18 | Never re-attach without authoritative no-claim | Kill at `attach_sent`; restart with the witness double answering (i) a view → **zero** attach requests, `session_interrupted`; (ii) a timeout or a 5xx → zero attach requests; (iii) `session_not_found` → exactly one, with the same nonce | CR4 |
| L-19 | Never bypass containment or quarantine | Kill the requester and leave a process of its group without the token: the restart takes the locks over and still ends `failed:cleanup_unconfirmed`, deletes nothing of the run, and refuses the next paid call; a restart in an already quarantined home is refused as before | CR4 |
| L-20 | OQ-2's default, shown | Kill during planning after the reservation; run `plan-call` again: call n+1 is bought (a second purchase with a new payment id at the Router double), call n's reservation stays counted; repeated, it stops at the mandate's call count | CR4 |

Tests Q-1…Q-10 (the resolver) moved to `requester-quarantine-resolve.md`.

## 6. Review gate

As [`requester-executor-tasks.md`](requester-executor-tasks.md) section 6: conformance to the cited ids, then the
task's failure modes, then APPROVE or REQUEST_CHANGES; outputs kept under
`specs/reviews/requester-crash-recovery-<task>-*`.

| Task | The reviewer probes |
|---|---|
| CR1 | Any path that removes or renames an entry it did not judge; any decision that reads age or the clock; a `dead` answer outside the table or from a failed read; a table row evaluated out of order; a `held` reported by a process that has not itself synced the lock directory and its parent; tests whose "kill" is an exception; T13 enabled on a platform without L-9 |
| CR2 | A changed reason string or a changed behaviour for a live owner; an old-format file touched; `owner.lock` held by two processes in any interleaving with an older build; a lock path acquired without the module; `eligible` reported as a takeover |
| CR3 | Moved to `requester-quarantine-resolve.md` |
| CR4 | Counters inside the code under test; a lock file removed by the test; a skipped case reported as passed; a negative case without its positive twin; "no re-attach" shown only by a count bound |

## 7. Decisions and open question

| Id | Question | Status |
|---|---|---|
| OQ-1 | Include `owner.lock` and `hire.lock`? | **Decided: yes** (engineering necessity; 1.1) |
| OQ-2 | Add a refusal in `planCall` while an earlier call of the home is undecided, in place of the brake the leftover file used to be? | **Owner decision pending; the default applies unless the owner decides otherwise.** Default: no refusal is added (it would change the two existing transports; the mandate bounds the spending; the hire flow is unaffected). Consequence and test: 3.4, L-20 |
| OQ-3 | (the resolver's override) | Moved to `requester-quarantine-resolve.md` (decided: no) |

## 8. Amendments

Each is marked in place with "amended 2026-12-06 (coordinator decision, accepted in the CR1 review)".

- 3.2 (T7, T13 and the paragraph after the table), L-9: a readable start value is always recorded and compared; the platform gate disables only the start-based death answers; entries written with `u` stay blocked while their pid exists; what enables a platform; macOS and Linux are disabled at CR1.
- 3.1, first use: a failure of step 1 or 2 reads the path again when a lock path exists by then; `lock_io_error` only when it is still absent.
- CR-13: synchronous file-system calls are not bounded and the 250 ms reserve is not a hard guarantee; repeated work is bounded by a count.
- 3.2, after step 5: a timed-out owner lookup answers `budget_exhausted` at once; a timed-out identity lookup leaves the field unknown for that call, which matters only to the rows that need that field as evidence (listed there); under T9 the existence check runs to the end of the budget and only the state lookup stops 200 ms before it.
- 3.2, step 2: a directory listing taken during another process's rename may transiently give `not_a_lock_directory` (blocked, no takeover).

Review round 2:

- 0 ("not covered") and CR-1's exclusions: every reused pid stays blocked while no platform has L-9's evidence.
- 3.1, identity: an incomplete identity is not cached; it is read again by the next call.
- 3.1, leftover `*.init-*` directories: the shape check, the per-acquisition bound, and the boundary (a symbolic link put in place between check and removal).
- CR-13: of the sweep, the checks and removals are bounded; the parent listing and the selection over it are not.
- 3.2, race table: the loser of a takeover may transiently get `not_a_lock_directory`; "the same process asks twice → busy" unless an earlier row answers first (own boot id or pid-namespace id unknown → `blocked`) or the own start value is unknown (T7 `start_unknown`); an unknown machine id does not change it.
- 3.3 (`verify.ts` 10 s, `core.ts` 5 s) and 3.6 (`acquire` within the budget): subject to CR-13's file-system exception.
- 3.8: what was run on macOS for the start value (exec, reader TZ/locale) and what was not (clock step, `kern.uuid` across reboots, everything on Linux).

After CR2 and CR4 (marked in place with "amended 2026-12-06 (coordinator decision)"; not from a review round):

- 3.7: the start report's `NOT resumed … left by a process that is gone` line is kept byte for byte also when the lock's owner is alive, where its wording misstates the cause; a known inaccuracy, to be corrected by a later text change.
