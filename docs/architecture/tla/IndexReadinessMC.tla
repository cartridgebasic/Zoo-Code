---- MODULE IndexReadinessMC ----
\* Fault overrides for IndexReadiness. Normal runs use the base operators.
EXTENDS IndexReadiness

IgnoreSelection == 0
TrustOwner(job) == job = owner
ClearStatus == "Standby"
TrustAnyObservation(observation) == TRUE
====
