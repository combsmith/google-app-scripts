---
stepsCompleted: []
inputDocuments:
  - 'Discussion #726 (Revision 2, 2026-12-07)'
  - 'docs/architecture.md'
  - 'src/drive-ai-ingester/code.gs'
  - 'src/drive-ai-ingester/src/index.js'
  - 'src/drive-ai-ingester/config.gs'
  - 'src/gmail-ai-classifier/config.gs'
  - 'src/gmail-ai-classifier/TAXONOMY_PLAN.md'
workflowType: 'architecture'
project_name: 'OrganizerBot (combsmith/google-app-scripts)'
user_name: 'combsmith maintainers'
date: '2026-12-08'
---

# Architecture Decision Document: ADR 0001, domain-profile registry contract for drive-ai-ingester

- **Status:** Accepted
- **Date:** 2026-12-08
- **Epic:** #727 · **Story:** #729
- **Source:** [Discussion #726](https://github.com/combsmith/google-app-scripts/discussions/726), Revision 2, "Decisions (locked in, per the architect's advisory)"
- **Template:** `_bmad/bmm/workflows/3-solutioning/bmad-create-architecture/architecture-decision-template.md`

This ADR must merge before the Phase 2 registry refactor (#731, #732). That ordering is decision 6. It is documentation only and changes no code.

## Context

`drive-ai-ingester` files documents into seven fixed **household** domains (`01_Household` … `07_Community_NonProfit`). The taxonomy is hard-coded in eight places, and most of them exist twice, once in `src/drive-ai-ingester/code.gs` and once in `src/drive-ai-ingester/src/index.js` (see [Field → hard-coded site map](#field--hard-coded-site-map)). Epic #727 makes the domain set a **profile**. `household` stays the default, and `small-business` is the first alternative.

No code parses the `NN_` prefix. Domains match on their exact folder name.

`src/gmail-ai-classifier/config.gs` and `src/gmail-ai-classifier/TAXONOMY_PLAN.md` hard-code the same seven household domains. The contract below has to let that script load the registry unchanged later. Adopting it there is out of scope.

## Decisions

The seven decisions below are copied verbatim from #726. They are locked and this ADR does not reopen them. Anything still unresolved belongs in the open questions on epic #727.

1. **Keep the dual-file pattern.** Merging `code.gs` and `src/index.js` is a separate decision. The registry lives in a new `domain-profiles.gs` that holds **pure data plus pure derivation functions**. It uses no GAS globals and reads no Script Properties, exports through the existing `typeof module` guard, and has a parity test that proves both files derive their tables from it.
2. **Fallback fix first, shipped on its own.** It is a live bug, and fixing it changes household behavior on purpose: an off-list domain will stay in `00_Inbox` and log a warning instead of going to `01_Household`. The byte-identical snapshot in Phase 0 is taken from the fixed `main`.
3. **The profile binds per root (per config entry).** The `DOMAIN_PROFILE` Script Property is only the default for entries that don't set one.
4. **Note-log paths come from the registry.** `household` keeps the bare `<domain>/index.md`, so existing paths stay unchanged. Other profiles write `<profile>/<domain>/…`.
5. **Post-hoc validation is the contract.** A Gemini `responseSchema` enum built from the profile is an optional extra, sent only to models on an explicit allowlist. Support is never guessed from the model name, because the fallback chain can include models that ignore JSON schema.
6. **The registry contract is recorded as an ADR** in this repo before Phase 0 merges.
7. **The registry has no fields only the ingester uses**, so `gmail-ai-classifier` (which hard-codes the same seven domains) can load it unchanged later. That adoption is not built now.

> "Phase 0" in decisions 2 and 6 is the pure registry refactor. The epic's phased plan calls it **Phase 2** (#730, #731, #732), after the Phase 1 fallback fix (#728).

## Registry data shape

The registry is one object, `DOMAIN_PROFILES`, keyed by profile name. Every profile has the fields below. All values are plain JSON: strings, arrays and objects, with no functions, `Date`s or regexes. A profile can therefore be serialised, snapshot-tested and diffed.

| Field                                  | Type                                                                                                                    | Meaning                                                                                                                                                                                                                                                                                                                                                            |
| :------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                 | `string`                                                                                                                | Profile identifier, equal to its key in `DOMAIN_PROFILES` (e.g. `'household'`, `'small-business'`). Lowercase kebab-case. Used in note-log paths for non-household profiles (decision 4).                                                                                                                                                                          |
| `domains`                              | `Array<object>`                                                                                                         | **Ordered** list of domain entries. The array order is the prompt order, the enum order (decision 5) and the order in which domain folders are listed. Each entry holds the per-domain fields below.                                                                                                                                                               |
| `domains[].folder`                     | `string`                                                                                                                | Exact Drive folder name of the domain, e.g. `'02_Finance_Legal'`. Matched by exact name. The `NN_` prefix is never parsed.                                                                                                                                                                                                                                         |
| `domains[].description`                | `string`                                                                                                                | One-line description of what belongs in the domain. Domain-list rendering: `household` keeps today's bare JSON array of folder names (`JSON.stringify(domains)`), so its prompt stays byte-identical, and `description` is not rendered for it. Every other profile renders one `folder: description` entry per domain.                                            |
| `domains[].compatibleSubLabelPrefixes` | `string[]`                                                                                                              | Lowercase sub-label prefixes that may be filed under this domain, e.g. `['finance/', 'legal/', 'tax/']`. Prefix match on the trimmed, lowercased sub-label.                                                                                                                                                                                                        |
| `domains[].defaultSubLabel`            | `string`                                                                                                                | Sub-label used when the model's sub-label is not compatible with the target domain, e.g. `'Finance/Banking'`.                                                                                                                                                                                                                                                      |
| `domains[].defaultSubfolder`           | `string`                                                                                                                | Sub-folder used when a sub-label maps to no folder, e.g. `'Banking'`.                                                                                                                                                                                                                                                                                              |
| `domains[].subLabels` (optional, #733) | `string[]`                                                                                                              | Fixed list of allowed sub-labels for the domain, including `defaultSubLabel`. When present, an off-list sub-label is normalized to `defaultSubLabel` before filing, and non-household prompts list it. Absent for every `household` domain (free-text sub-labels, unchanged). Values for `small-business`: see `docs/drive-ai-ingester-small-business-profile.md`. |
| `subLabelFolderMap`                    | `{ [lowercaseSubLabel: string]: string }`                                                                               | Built-in sub-label → sub-folder routing, e.g. `{ 'finance/taxes': 'Taxes' }`. Keys are lowercase full sub-labels. Applied **after** the user's `customSublabelFolderMap` from `config.gs`, which keeps its current precedence.                                                                                                                                     |
| `promptGuidance`                       | `{ rules: Array<{ id: string, title: string, text: string }>, example: { canonicalDomain: string, subLabel: string } }` | Profile-specific classifier rules, in order, plus the example values shown in the prompt's "Return JSON ONLY" template. `household` carries RULE 15, 16 and 18 and the example `01_Household` / `Household/Travel`. Rules that apply to every profile, such as the hybrid tag decomposition rule, are not profile data and stay in the prompt builder.             |
| `notePathPrefix`                       | `string`                                                                                                                | Note-path scheme (decision 4). `''` for `household`, which gives `<domain>/index.md` and `<domain>/activity/<shard>.md`. `'<profile>/'` for every other profile, which gives `<profile>/<domain>/index.md` and `<profile>/<domain>/activity/<shard>.md`.                                                                                                           |

Constraints on the data:

- `domains[].folder` values are unique within a profile. `example.canonicalDomain` must be one of them.
- Every value in `subLabelFolderMap` and every `defaultSubfolder` is a folder **name**, never a path. The registry does not create folders.
- `00_Inbox` is the drop zone and is not a domain. An off-list classifier result stays there (decision 2). It does not appear in `domains`.
- The registry also exports `DEFAULT_DOMAIN_PROFILE = 'household'`. This is the built-in default when neither the root's config entry nor the `DOMAIN_PROFILE` Script Property names a profile (decision 3). Reading that property is the caller's job. The registry never reads it.

### Pure derivation functions

`domain-profiles.gs` also exports pure functions that turn a profile into the tables the call sites use today. Their exact names belong to #731. The contract is their behaviour:

| Derivation                | Input → output                                                                                               | Replaces                                                                               |
| :------------------------ | :----------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| profile lookup            | `name` → profile object, or `null` when the name is unknown                                                  | — (new)                                                                                |
| domain names              | profile → `string[]` of `domains[].folder`, in order                                                         | `canonicalDomains` list                                                                |
| compatible-prefix table   | profile → `{ [folder]: string[] }`                                                                           | `DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_`                                                 |
| default sub-label table   | profile → `{ [folder]: string }`                                                                             | `DOMAIN_DEFAULT_SUBLABEL_`                                                             |
| default sub-folder table  | profile → `{ [folder]: string }`                                                                             | `defaults` in `resolveIngesterSubfolderName`                                           |
| final sub-folder fallback | profile → `defaultSubfolder` of the **first** domain                                                         | the literal `'Primary_House'` (household: `01_Household` → `Primary_House`, unchanged) |
| sub-label folder map      | profile → `subLabelFolderMap`                                                                                | `INGESTER_SUBLABEL_FOLDER_MAP`                                                         |
| note-path base            | `(profile, folder)` → `notePathPrefix + folder + '/index.md'`, or `null` when `folder` is not in the profile | the hard-coded map in `getNotePathForDomain`                                           |
| domain enum               | profile → the domain-names array, for the opt-in `responseSchema` (decision 5, Phase 4)                      | — (new)                                                                                |

Each derivation returns a fresh copy, or a value the caller cannot mutate. A caller that changes a returned table must not change the registry.

Rendering the prompt (where domain descriptions and `promptGuidance` go in the prompt string), the Phase 1 "log a warning" behaviour, note-log sharding and reading Script Properties all stay in `code.gs` / `src/index.js`. Phase 2's exit criterion constrains them: the household prompt, the derived tables and the resolved destinations must be byte-identical to post-Phase-1 `main` (#730).

## Field → hard-coded site map

Locations are at commit `3b46409` (current `main`, before the Phase 1 fallback fix in #728). Line numbers will shift when #728 lands. The function and constant names are the stable anchors.

| #   | Hard-coded site (#726)                                                                                   | `code.gs` location                                                                                                         | `src/index.js` location                                             | Replaced by                                                                                                                             |
| :-- | :------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `config.gs` → `canonicalDomains`                                                                         | `config.gs` L142–151 (`getDriveIngesterConfig`). Consumed in `code.gs` at L462, L1030, L1375, L2874, L3424, L3549          | same `config.gs`. Consumed at L1079, L1629, L1754, L2710            | `domains[].folder` (ordered) via the domain-names derivation                                                                            |
| 2   | Classifier prompt in `analyzeDocumentWithAi`: bare domain names, household RULE 15/16/18, example output | L2869 (`analyzeDocumentWithAi`). Domain list L2873–2874. RULES L2878–2883. Example L2893–2894                              | L1074. Domain list L1078–1079. RULES L1083–1088. Example L1098–1099 | `domains[].description` (domain list) and `promptGuidance.rules` / `promptGuidance.example`                                             |
| 3   | `DOMAIN_COMPATIBLE_SUBLABEL_PREFIXES_`, `DOMAIN_DEFAULT_SUBLABEL_`                                       | L3483–3496, L3498–3506. Used by `isSubLabelCompatibleWithDomain_` (L3508) and `reconcileMetadataWithDirectDomain_` (L3538) | L1688–1701, L1703–1711. Used at L1713 and L1743                     | `domains[].compatibleSubLabelPrefixes`, `domains[].defaultSubLabel`                                                                     |
| 4   | `INGESTER_SUBLABEL_FOLDER_MAP`                                                                           | L1876–1921                                                                                                                 | L79–124                                                             | `subLabelFolderMap`                                                                                                                     |
| 5   | `resolveIngesterSubfolderName` defaults and the `'Primary_House'` final fallback                         | L3108. `defaults` map L3123–3131. Final fallback L3132                                                                     | L1313. `defaults` L1328–1336. Final fallback L1337                  | `domains[].defaultSubfolder`, plus the final sub-folder fallback derivation                                                             |
| 6   | `resolveTargetDomainForFiling_` off-list fallback to `allowedDomains[0] \|\| '01_Household'`             | L3548–3559 (fallback L3558)                                                                                                | L1753–1764 (fallback L1763)                                         | The fallback itself is removed by #728 (decision 2). The allowed list then comes from `domains[].folder`                                |
| 7   | `getNotePathForDomain` returns `null` for any domain outside the seven                                   | L3913. Map L3914–3922                                                                                                      | L2081. Map L2082–2090                                               | `notePathPrefix` + `domains[].folder` via the note-path base derivation. The Phase 1 logged no-op (#728) keeps handling unknown domains |
| 8   | File header comment and `isInCanonicalFolderTree_` docs (cosmetic)                                       | Header L1–7. `isInCanonicalFolderTree_` JSDoc L4049–4052                                                                   | `isInCanonicalFolderTree_` JSDoc L2217–2220                         | Doc wording only: "the active profile's domain folders" instead of the household list. No field                                         |

## Purity constraints

`domain-profiles.gs` (at `src/drive-ai-ingester/domain-profiles.gs`):

- holds **pure data plus pure derivation functions only**. The functions are deterministic, have no side effects, and never mutate the registry;
- uses **no GAS globals**: no `PropertiesService`, `DriveApp`, `UrlFetchApp`, `Utilities`, `Logger`, `Session` or any other Apps Script service. It also uses no `console` logging;
- reads **no Script Properties**. Resolving `DOMAIN_PROFILE` and any per-root profile setting happens in `code.gs` / `src/index.js`, which pass the profile name or object in;
- depends on nothing else (no `require` and no reference to other `.gs` files), so the file runs unchanged in GAS and in Node;
- exports through the existing guard used by `config.gs` and `code.gs`:

  ```js
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      DOMAIN_PROFILES,
      DEFAULT_DOMAIN_PROFILE /* , derivations */,
    }
  }
  ```

  In GAS, the top-level declarations are shared globals, so `code.gs` uses them directly. In Node, `src/index.js` and the tests `require('../domain-profiles.gs')`.

A Jest parity test proves that `code.gs` and `src/index.js` both derive their tables from the registry rather than from local copies (decision 1).

### Reuse by gmail-ai-classifier (decision 7)

Every field describes the taxonomy: domains, descriptions, sub-labels, sub-folders, prompt guidance and note paths. No field is used only by the ingester. `gmail-ai-classifier` already uses the same seven domains, sub-labels, a `customSublabelFolderMap` and `<domain>/index.md` note paths, so it can later add the same file to its GAS project and call the same derivations without a second migration. That adoption is not part of this epic.

## Cut from the MVP

These are out of scope for the MVP. Each can become a separate Idea if the Phase 3 pilot shows demand. The registry contract does not reserve fields for them.

- the `discover` profile (domains read from existing folder descriptions);
- `retention_class` Drive properties (retention guidance stays in docs only);
- `optional:` domains;
- entity-folder matching and creation;
- the `CANONICAL_DOMAINS_JSON` override.

## Consequences

- The eight hard-coded sites collapse into one source of truth that both runtimes share. Adding a profile means adding data, not editing logic.
- Copy-paste installs need one extra file (`domain-profiles.gs`). Every GAS project, including existing household ones that hold only `code.gs` and `config.gs`, must add it alongside them. This is a required install/upgrade step, not a new configuration requirement: household users set no new Script Property or config value.
- The household snapshot (#730) guards the refactor: the prompt, the derived tables and the resolved destinations, including the `Primary_House` fallback, must not change.
- The open questions on epic #727 are not settled here. They include the per-root binding syntax, what happens when a profile name is unknown, the small-business sub-labels, and where the model allowlist lives.
