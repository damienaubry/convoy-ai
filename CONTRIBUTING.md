# Contributing to Convoy

Thanks for considering a contribution. Convoy is deliberately small — the bar for new surface area is high, and the bar for keeping the core dependency-free is absolute.

## Principles

1. **Lightweight over feature-complete.** Convoy does five things well. A PR that adds a sixth concept needs to justify why it belongs in the core rather than as a userland helper, an adapter, or a hook.
2. **Zero runtime dependencies in the core.** Providers (`openai`, `@anthropic-ai/sdk`) are optional peers, loaded lazily. Anything you reach for that isn't in the Node standard library needs a strong argument.
3. **One way to do a thing.** Two competing conventions are a bug, not a feature. (Convoy exists partly because the system it was distilled from grew two of everything.)
4. **The public API fits on one page.** If a change makes the README's API section longer, it had better remove something elsewhere.

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit, strict
npm test              # vitest, no network — providers are mocked
npm run build         # emits dist/ (ESM + .d.ts)
npm run smoke:publish # packs + installs the tarball in a temp project, then
                      # type-checks and runs it — run this before every release
```

`smoke:publish` is the pre-publish gate: it verifies the *published artifact*
(packaged `dist`, `exports`, `types`) imports, type-checks and runs end-to-end
from a clean consumer project — without any API key.

- **TypeScript, strict, ESM only.** Relative imports use the `.js` extension (NodeNext).
- **No real API calls in tests.** Use the `scriptedProvider` helper (Provider-level mock) or inject a fake SDK client into a provider to test translation. See [`tests/`](tests/).
- **Public functions get JSDoc.** Explain the *why*, not just the *what*.

## Adding a provider

Implement the `Provider` interface (`src/providers/base.ts`): `name`, `resolveModel`, `stream`, `complete`. Translate to/from the canonical `Message` shape internally — agents and memory must never see your wire format. Surface token `usage` from both streaming and non-streaming calls. Add a test that injects a fake client and asserts the translation, following `tests/providers.test.ts`.

## Adding a memory store

Implement the `Store` interface (`src/memory/base.ts`): `load`, `append`, `save`, `clear`. Speak the canonical `Message` shape. Never throw on a transient backend failure — degrade.

## Pull requests

- Keep PRs focused. One concern per PR.
- Add or update tests; `npm test` must pass with no network access.
- Run `npm run typecheck` and `npm run build` before pushing.
- Update the relevant doc in [`docs/`](docs/) and the README API section if you change the public surface.

## Reporting bugs

Open an issue with a minimal reproduction — ideally a snippet using `scriptedProvider` so it runs without API keys.
