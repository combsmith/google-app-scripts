# drive-ai-ingester: `small-business` profile

The `small-business` domain profile (issue #733, epic #727, discussion #726) sorts a business Drive by function. Each document goes into one of seven buckets under an explicit, auditable file plan. The data lives in `src/drive-ai-ingester/domain-profiles.gs`. This page records the values chosen there and the retention guidance.

## Enabling it

Set the Script Property `DOMAIN_PROFILE` to `small-business`. Leave it unset for `household`, the default. `00_Inbox` stays the drop zone. Note logs are written under `small-business/<domain>/…` in the notes repo (ADR 0001, decision 4).

## Buckets, sub-labels and sub-folders

Each bucket has a **fixed** sub-label list. The classifier is told to pick only from the list for its chosen bucket. Any other value is normalized to that bucket's `General` sub-label before filing, because a free-text sub-label came back with several spellings for the same document type (e.g. `Licenses/Permits`, `Permits`, a literal `null`). Normalization covers different spellings, `null`, an empty value or another bucket's sub-label. Matching ignores case and surrounding spaces. A sub-label that matches the install's `customSublabelFolderMap` is kept.

Every bucket's default sub-folder is `General`, so no small-business document can fall through to a household folder such as `Primary_House`. Only `03_Sales_Channels` has named sub-folders.

| Bucket                   | Contents (#726)                                                                                          | Compatible sub-label prefixes                                       | Allowed sub-labels → sub-folder                                                                                                                                                                       |
| :----------------------- | :------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `01_Admin_Legal`         | Licenses, permits, tax registration and exemption certificates, insurance, trademarks, signed agreements | `admin/`, `legal/`, `license/`, `permit/`, `insurance/`             | **`Admin/General`** (default), `Admin/Licenses-Permits`, `Admin/Tax-Registration`, `Admin/Insurance`, `Legal/Agreements`, `Legal/Trademarks` → `General`                                              |
| `02_Finance`             | Sales and payout statements, invoices issued, supply receipts, sales-tax returns, cost/pricing workbooks | `finance/`, `tax/`, `accounting/`                                   | **`Finance/General`** (default), `Finance/Sales-Payouts`, `Finance/Invoices-Issued`, `Finance/Supply-Receipts`, `Finance/Sales-Tax`, `Finance/Pricing` → `General`                                    |
| `03_Sales_Channels`      | `Retail_Partners/`, `Markets_Events/`, `Custom_Orders/`, `Online/`                                       | `sales/`, `retail/`, `market/`, `order/`, `online/`                 | `Sales/Retail-Partners` → `Retail_Partners`, `Sales/Markets-Events` → `Markets_Events`, `Sales/Custom-Orders` → `Custom_Orders`, `Sales/Online` → `Online`, **`Sales/General`** (default) → `General` |
| `04_Products_Operations` | Product/SKU list, recipes and production logs, specs, labels, supplier quotes, inventory counts          | `product/`, `operations/`, `production/`, `inventory/`, `supplier/` | **`Operations/General`** (default), `Operations/Products`, `Operations/Production-Logs`, `Operations/Specs-Labels`, `Operations/Supplier-Quotes`, `Operations/Inventory` → `General`                  |
| `05_Marketing_Brand`     | Brand assets, print media, press, website, product photos and video                                      | `marketing/`, `brand/`, `media/`, `press/`, `web/`                  | **`Marketing/General`** (default), `Marketing/Brand-Assets`, `Marketing/Print`, `Marketing/Press`, `Marketing/Website`, `Marketing/Photo-Video` → `General`                                           |
| `06_People`              | Hours, pay and contractor records                                                                        | `people/`, `payroll/`, `hr/`, `contractor/`                         | **`People/General`** (default), `People/Hours`, `People/Payroll`, `People/Contractors` → `General`                                                                                                    |
| `07_Archive`             | Closed partners, past seasons, superseded drafts                                                         | `archive/`                                                          | **`Archive/General`** (default), `Archive/Closed-Partners`, `Archive/Past-Seasons`, `Archive/Superseded` → `General`                                                                                  |

The prefixes and `General` defaults come from epic #727, resolved question 4. The individual sub-label names under each bucket were chosen for #733. Per-partner or per-event folders (`Retail_Partners/<Partner>/`) are not created: entity-folder matching is cut from the MVP.

## Prompt guidance

The classifier prompt lists each bucket with its description and allowed sub-labels. It uses business rules in place of household rules 15, 16 and 18. Those rules cover issued vs. received invoices, partner statements and payouts, permits, registrations and agreements, people, archive, fixed sub-labels, and "not a business document". The guidance is static registry data and is not tuned against the pilot's labelled set.

**Not a business document.** Personal files in a business Drive should not be forced into `07_Archive`. The prompt tells the model to return `canonicalDomain: ""` for them. That reuses the existing fail-closed no-file path: the file is not moved, renamed, tagged or logged to GitHub, and an `[invalid-domain] Off-list canonicalDomain ""` warning is logged. Count that exact form to separate "not business" from other invalid domains. Known limitations:

- The file stays untagged, so a later run classifies it again.
- A model on the `SCHEMA_ENFORCED_MODELS` allowlist may also return `""`: the schema enum for this profile includes the empty sentinel.
- A file already inside a bucket folder stays unfiled when the model returns `""`; the parent folder does not override the abstention.

**Confidence.** The profile does not gate on a model confidence score. In a dry run it was almost always high, so it was not informative.

## Fallback-rate log

Whenever a file is actually filed (a dry-run preview does not log) through a default sub-label or a default sub-folder, `autoFileInboxItem` logs one line for every profile, household included:

```
[subfolder-fallback] profile=<profile> domain=<bucket> subLabel="<sub-label>" subfolder=<sub-folder> via=default-sub-label|default-subfolder (file: <name>)
```

- `via=default-sub-label`: the effective sub-label is the bucket's default. This covers a model that chose it, normalization and direct-domain reconciliation.
- `via=default-subfolder`: no custom or built-in sub-label mapping matched, so the bucket's default sub-folder was used.

The per-profile fallback rate is the count of `[subfolder-fallback] profile=<p>` lines divided by the number of files filed for that profile. The line is logging only: destinations do not change.

## Retention guidance

> **Guidance only, not legal or tax advice.** State rules may require longer periods. Check with an accountant or attorney for your situation.

Retention lives in this document only. The ingester writes **no** Drive retention properties (`retention_class` is cut from the MVP).

| Bucket                   | Cut-off event                                        | Retention period                                        |
| :----------------------- | :--------------------------------------------------- | :------------------------------------------------------ |
| `01_Admin_Legal`         | Business close                                       | 7 years                                                 |
| `02_Finance`             | End of the tax year                                  | 7 years (conservative; the IRS general rule is 3 years) |
| `03_Sales_Channels`      | Partner or event close                               | 3 years                                                 |
| `04_Products_Operations` | Product retirement                                   | 3 years                                                 |
| `05_Marketing_Brand`     | —                                                    | Indefinite                                              |
| `06_People`              | The date the tax was due or paid, whichever is later | At least 4 years (IRS employment-tax rule)              |
| `07_Archive`             | Per bucket of origin                                 | Per bucket of origin                                    |
