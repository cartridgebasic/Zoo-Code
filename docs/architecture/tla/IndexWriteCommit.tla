\* Models scanner and watcher writes, cancellation, and the shared index writer.
\* Expect retirement to drain writes. A partial write has a cleanup record, never a complete hash.
\* Cost: one file, two segments, one cancellation. Preparation time was not measured.
\* TLC checked 14 states. Both fault configs violated the expected invariant.
\* PR #2753 review 6400944930: added 2 for unjoined work and missing cleanup records.
---- MODULE IndexWriteCommit ----
EXTENDS Integers
VARIABLES inFlight, acknowledged, stopped, released, cache
vars == <<inFlight, acknowledged, stopped, released, cache>>

Init ==
    /\ acknowledged = 0 /\ released = FALSE /\ stopped = FALSE /\ inFlight = FALSE
    /\ cache = "absent"

RecordOnDispatch == "pending"
MayRelease == ~inFlight

Dispatch ==
    /\ ~released /\ ~stopped /\ ~inFlight /\ acknowledged < 2
    /\ inFlight' = TRUE /\ cache' = RecordOnDispatch
    /\ UNCHANGED <<acknowledged, stopped, released>>

Acknowledge ==
    /\ inFlight /\ ~released
    /\ inFlight' = FALSE /\ acknowledged' = acknowledged + 1
    /\ cache' = IF acknowledged' = 2 THEN "complete" ELSE cache
    /\ UNCHANGED <<stopped, released>>

Stop ==
    /\ ~released /\ ~stopped /\ stopped' = TRUE
    /\ UNCHANGED <<inFlight, acknowledged, released, cache>>

Release ==
    /\ ~released /\ (stopped \/ acknowledged = 2) /\ MayRelease
    /\ released' = TRUE
    /\ UNCHANGED <<inFlight, acknowledged, stopped, cache>>

Next == Dispatch \/ Acknowledge \/ Stop \/ Release
Spec == Init /\ [][Next]_vars

WriterDrained == released => ~inFlight
IndexHasCleanupRecord == acknowledged > 0 => cache # "absent"
CompleteHashNeedsAllSegments == cache = "complete" => acknowledged = 2
====
