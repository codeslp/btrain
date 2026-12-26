# Lean 4 for Code, Business Logic and Ontologies: Evaluation

**Survey date**: 2026-12-14 (sources rechecked and ontology section corrected 2026-12-23)
**Status**: dated snapshot. The survey's original ontology conclusion is out of
date; see [Ontologies](#ontologies).
**Relates to**: specs 014 and 027 (formal verification)
**Decision**: do not adopt Lean for btrain now. Keep TLA+/TLC and fast-check, and
revisit on the triggers below. For ontology work, Lean is worth a build-time pilot.

## Question

Is Lean 4 useful for formalizing code or business logic, and would it add
anything to btrain, a prose knowledge base or OWL/SHACL ontology work?

## What Lean is used for

### Code

- **AWS Cedar** is the strongest precedent. The repo holds a Lean
  formalization with proofs, and differential random testing compares it with
  the production Rust code [1]. AWS reports that the proofs found 4 validator
  bugs, and differential and property-based testing found 21 more [2]. The
  proofs cover the model; testing connects the model to the code.
- **Agents writing Lean** give mixed results, depending on the benchmark:

| Benchmark | Result | Caveat |
| --- | --- | --- |
| VERINA [3] | o3: 72.6% code correctness, 4.9% proof success | Older model, one trial per task |
| VeriBench [4] | Codex 0.42, Claude Code 0.36; theorem coverage at most 0.11 | Coverage is an LLM-judge estimate |
| CLEVER audit [5] | Opus 4.6: 151/157 judged valid end to end | 60/157 under strict isomorphism scoring; 80 of 161 reference items flagged as flawed |

Proof search is improving quickly. Getting the specification right, and
judging whether it is right, remains the harder problem.

### Business and legal rules

Mostly early work. The Lean-Agent Protocol proposes compiling financial
policies into Lean guardrails for agents; its abstract gives a roadmap and
reports no evaluation [6]. lean-echr formalizes the European Convention on
Human Rights [7]. Lean can prove properties of the rules as written. It cannot
show that they match what the business meant.

### Ontologies

**Out of date (survey of 2026-12-14):** ~~Lean work on ontologies only verifies
reasoners. It does not help to author or validate an ontology.~~

That conclusion rested on two papers. Baobab machine-checks its compiler's
soundness and a representation result in Lean, not all of OWL 2 DL [8]. VEL, a
verified OWL 2 EL reasoner, uses Coq, not Lean [9].

**Correction (2026-12-23):** the survey missed Meta Ontology Lean [10], a public
MIT project created on 2026-12-12. According to its README, it:

- reads OWL/RDF, SHACL, SQL DDL, LinkML and other schema formats directly, so an
  ontology does not have to be rewritten in Lean by hand;
- checks proposed mappings between ontologies against both sides' rules and data,
  and flags mappings that add a rule neither author wrote;
- lists the rules that a format conversion lost or added;
- writes proofs that the Lean kernel checks, and lists what it cannot read.

This makes Lean useful for a specific ontology job: checking mappings,
conversions and version changes. A proof covers the encoded rules. It does not
show that two communities meant the same thing. The project is days old, and
nothing here has been run.

## Fit

| Area | Value now | Reason |
| --- | --- | --- |
| btrain | Low | The main risks are interleavings, leases, retries and locks, which TLA+ targets directly. Lean would add a hand-maintained model with no direct link to the JavaScript. |
| Knowledge base | None | Prose and retrieval offer no formal claim to prove. |
| Ontology work | Worth a pilot (was "Low" on 2026-12-14) | Meta Ontology Lean can check mappings and conversion losses. OWL reasoning, SHACL and SPARQL remain the default for inference and validation. |
| Business logic | Low, possible later | Consider Cedar for authorization rules: its model is verified and no Lean is needed. Your own policies still need review. |

For btrain, the transferable idea from Cedar is the method: a checked model
plus tests of the real code against it. Specs 014 and 027 already follow it
with TLA+ and fast-check.

Lean's real addition would be proofs for any number of lanes or agents, where
TLC checks only configured bounds. If that matters, try TLAPS first, because it
works on the existing TLA+ specs. Apalache can help check inductive invariants
but is not a general substitute for an unbounded proof.

For ontology work, pilot Meta Ontology Lean on one reviewed mapping or export.
Record unsupported constructs, and compare its findings with the existing
reasoner, SHACL and SPARQL checks. Keep it out of the runtime path.

## Revisit when

These triggers apply to btrain and business logic.

- A small, pure, high-stakes core (for example the spec 015 transition
  contract, pricing or entitlements) needs an unbounded proof and TLAPS falls
  short.
- Agents write faithful Lean specifications reliably, not only proofs.
- A mature tool connects Lean proofs to JavaScript or TypeScript.

If a trigger fires, pilot one pure function: a Lean model, one or two proved
invariants, and fast-check comparing the model with the JavaScript. Stop if it
finds nothing the current checks miss.

## Evidence limits

- This was a short survey. Sources 1-6 and 8-10 were checked at the repo README,
  abstract or summary-page level, not read in full. Source 7 was seen only in
  search results.
- The fit ratings, the TLAPS and Apalache comparison, and the lack of a mature
  JavaScript route are judgment and general knowledge. No Lean code was run.

## Sources

1. [cedar-policy/cedar-spec](https://github.com/cedar-policy/cedar-spec)
2. [How We Built Cedar: A Verification-Guided Approach](https://arxiv.org/abs/2407.01688)
3. [VERINA](https://arxiv.org/abs/2505.23135)
4. [VeriBench, ICML 2026](https://icml.cc/virtual/2026/82455)
5. [CLEVER agentic audit](https://www.alphaxiv.org/abs/2605.23772)
6. [Type-Checked Compliance](https://arxiv.org/abs/2604.01483)
7. [lean-echr](https://github.com/mfurkanakinci/lean-echr)
8. [Baobab](https://arxiv.org/abs/2608.17741)
9. [VEL](https://arxiv.org/abs/2412.08739)
10. [Meta Ontology Lean](https://github.com/gogoymh/meta-ontology-lean)
