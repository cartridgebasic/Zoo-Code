---- MODULE IndexPointRemovalMC ----
\* Fault overrides for IndexPointRemoval. Normal runs use the base operators.
EXTENDS IndexPointRemoval

IgnorePending == TRUE
AcceptError(outcome) == TRUE
====
