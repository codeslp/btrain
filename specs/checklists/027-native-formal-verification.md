# 027 — Specification quality checklist

[Requirements](../027-native-formal-verification.md) · [Plan](../027-native-formal-verification-implementation-plan.md) · [Tasks](../027-native-formal-verification-tasks.md)

These checks cover design completeness. Implementation and benchmarks remain pending.

- [x] Planning, generation, independent review and adoption each have an observable scenario.
- [x] Each requirement maps to a plan phase and verification tasks.
- [x] Selection covers new behavior, moved or deleted inputs, ambiguous evidence and independent ordinary controls.
- [x] Candidate generation has authority, source, output and stopping rules. Positive and negative controls expose vacuous checks.
- [x] Model failure, implementation divergence, missing evidence and tool failures remain distinct.
- [x] Reviewer independence, stale results, local storage, recovery and external disclosure have explicit acceptance tests.
- [x] Four pilot scenarios have migration boundaries and rollback. Mandatory enforcement needs a separate decision.
- [x] Quantitative targets are proposals to validate, with no claim of measured performance.

| Requirements | Plan | Tasks |
| --- | --- | --- |
| FR-01 | A | T001–T003 |
| FR-02 | B | T004–T005, T018 |
| FR-03–04 | B | T006–T008 |
| FR-05–07 | C | T009–T012 |
| FR-08–09 | D | T013–T015 |
| FR-10 | E | T016–T017, T019 |
