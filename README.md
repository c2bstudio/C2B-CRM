# C2B CRM

A multi-tenant CRM SaaS for small businesses and agencies, built by C2B Studio.
This folder is separate from the C2B Studio website (`P:\C2B`); all CRM work lives here.

## Documents

| File | Contents |
|---|---|
| `docs/pdf/C2B-CRM-1-Market-Analysis.pdf` | Subscription CRMs reviewed, gaps, positioning, scope by release |
| `docs/pdf/C2B-CRM-2-System-Architecture.pdf` | Architecture, tenancy and client portal, data model, low-cost infrastructure |
| `docs/pdf/C2B-CRM-3-Valuation-Business-Plan.pdf` | Solo build budget, pricing, unit economics, projections, valuation |
| `docs/pdf/C2B-CRM-4-Implementation-Plan.pdf` | Phases, sprints, cut-over from the website's lead pipeline, decisions |

## Rebuilding the PDFs

Sources are the HTML files in `docs/src/`. They need Chrome or Edge installed.

```
node docs/src/build.mjs
```

Pass part of a file name to build one document, for example `node docs/src/build.mjs valuation`.

## Layout

```
docs/
  src/      HTML sources, template.css, build.mjs
  assets/   fonts and logo used by the documents
  pdf/      generated PDFs
```
