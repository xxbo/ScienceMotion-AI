# Offline GitHub research fixtures

The two CPU-cache Markdown files preserve the exact project-authored bytes at commit `221b5db3fa27f03f05f2016bb2254fc769f5c41c`:

- `cpu-cache-storyboard.md` from `docs/episodes/cpu-cache/storyboard.md`.
- `cpu-cache-showcase-readme.md` from `docs/showcase/README.md`.

The acceptance runs with a mocked GitHub Contents response. These copies make it runnable in a shallow checkout without retrieving the commit. They do not represent a fresh network capture. The adapter's successfully returned blob SHA, file hash and line range are checked against the retained bytes.

`inert-research-text.md` is synthetic and has no live upstream GitHub record. It tests the adapter's treatment of instruction-like text as literal source data.
