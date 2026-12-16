\* Models ApplyDiffTool.execute, Task's consecutive mistake gate and diff marker parsing.
\* Expected: a rejected revised diff returns to the model. CRLF syntax parses like LF.
\* The matcher and the separate identical-call guard are abstracted.
\* TLC explored 7 states. The pause and CRLF variants each violated their invariant.
\* Preparation time not measured. Each TLC run completed in under two seconds.
\* Initial proof: 2 modeled regressions, 0 new findings, 0 review gaps.
---- MODULE ApplyDiffRecovery ----
EXTENDS Naturals
CONSTANTS CountRejectedDiff, RejectCrlf
VARIABLES mistakes, tries, patchEnding, parsed
vars == <<mistakes, tries, patchEnding, parsed>>

Init ==
    /\ mistakes = 2
    /\ tries = 0
    /\ patchEnding = "unset"
    /\ parsed = FALSE

Submit(ending) ==
    /\ tries < 3
    /\ patchEnding' = ending
    /\ parsed' = (ending = "LF" \/ ~RejectCrlf)
    /\ tries' = tries + 1
    /\ mistakes' = IF CountRejectedDiff THEN mistakes + 1 ELSE mistakes

Next == \E ending \in {"LF", "CRLF"} : Submit(ending)
Spec == Init /\ [][Next]_vars
CanReturnToModel == mistakes < 3
BothLineEndingsParse == patchEnding # "unset" => parsed
====
