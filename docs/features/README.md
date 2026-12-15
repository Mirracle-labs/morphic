# Backend features

One document per backend feature, in `apps/api` or `packages/db`. Read it before changing that feature.

| Feature | Document |
|---|---|
| Redeem codes | [redeem.md](redeem.md) |
| Catalog model and provider deletion | [catalog-delete.md](catalog-delete.md) |
| Model pools (Phase 2 alias routing) | [pools.md](pools.md) |

## Writing a feature document

Sections, in this order: a one-paragraph summary, **Entry points**, **Read in this order**, **Rules that must not break**, **Hidden links**, **Check**. Keep it near 60 lines.

- Do not copy values such as defaults, limits or statuses that the code already defines. Point at the code.
- Every rule names the test that guards it, or says "no test".
- Write code references as `path` or `path#symbol`, with the path from the repository root. No line numbers.
- Run `pnpm check:docs`. It fails when a referenced file is gone, or a symbol name no longer appears anywhere in that file. A match inside a comment or a string still passes. It does not check that a sentence is still true, or that a quoted test name still exists.
