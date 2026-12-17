# Drive AI Ingester

Google Apps Script (V8) engine that classifies documents in Google Drive with
Gemini, files them into canonical domain folders, applies Drive description
tags and logs a summary to a GitHub notes repository.

## Files

| File                 | Purpose                                                                             |
| :------------------- | :---------------------------------------------------------------------------------- |
| `code.gs`            | Runnable Apps Script entry points and logic.                                        |
| `config.gs`          | Reads Script Properties into the ingester config.                                   |
| `gitHubSync.gs`      | GitHub note sync helpers.                                                           |
| `domain-profiles.gs` | Domain-profile registry: the domain folders, sub-labels and note paths per profile. |
| `appsscript.json`    | Manifest (Drive advanced service, OAuth scopes, V8 runtime).                        |

`src/index.js` and `tests/` are the Node/Jest copy and tests. They are not
part of the Apps Script project (see `.claspignore`).

## Manual install / upgrade

Copy **all four `.gs` files** plus the manifest into your Apps Script project.
Apps Script loads every `.gs` file into one shared global scope, so
`code.gs` and `config.gs` read the registry from `domain-profiles.gs` directly.

```sh
cp <path-to-repo>/src/drive-ai-ingester/{code.gs,config.gs,gitHubSync.gs,domain-profiles.gs,appsscript.json} .
npx @google/clasp push
```

With `clasp push` from this folder, `domain-profiles.gs` is pushed
automatically (`.claspignore` excludes only tests, `src/index.js` and
`node_modules`).

**Upgrading an existing household install:** add `domain-profiles.gs` next to
your existing `code.gs` and `config.gs`. Without it the script fails with a
`DomainProfileRegistry is not defined` error. This is a file to copy, not a
setting: household users need no new configuration, no new Script Property and
no folder changes. The seven domain folders (`01_Household` …
`07_Community_NonProfit`), sub-folders and note paths stay exactly the same.

## Configuration

See `config.gs` for the full list of Script Properties
(`GEMINI_API_KEY`, `GITHUB_PAT`, `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`,
`DRIVE_ROOT_FOLDER_ID` / `DRIVE_ROOT_FOLDER_NAME`, and optional tuning keys).

`DOMAIN_PROFILE` (optional) selects the domain profile for this install's
Drive root. Leave it unset for `household`. Household note paths stay bare
(`<domain>/index.md`, `<domain>/activity/<shard>.md`). Any other profile
namespaces them as `<profile>/<domain>/...` in the notes repo. An unknown
profile name is logged as `[invalid-profile]` and nothing is filed.
Built-in profiles are `household` and `small-business`. For the
small-business buckets, fixed sub-labels, `[subfolder-fallback]` log line and
retention guidance, see
[docs/drive-ai-ingester-small-business-profile.md](../../docs/drive-ai-ingester-small-business-profile.md).
Run `setupFifteenMinuteDriveTrigger` once to install the 15-minute trigger.

Optional `SCHEMA_ENFORCED_MODELS` (comma-separated exact model IDs, empty by
default): only the listed models get a Gemini `responseSchema` whose
`canonicalDomain` enum is the active profile's domain folders. Support is
never inferred from the model name, and every model's response is still
validated after the fact (off-list domains are not filed and log
`[invalid-domain]`).
