# CI — paste-ready workflow

`ci.yml` in this folder is the GitHub Actions workflow for 10xeditor. It
lives here, not in `.github/workflows/`, because the Muse GitHub App
integration does not have the **`workflows`** permission: GitHub rejects any
push through that app that creates or edits files under `.github/workflows/`
(this is what blocked the old CI PR, #35). A human with normal repo access
has to land it once.

## Paste step (maintainer, ~1 minute)

1. On GitHub, open the repo → **Add file → Create new file**.
2. Name it exactly `.github/workflows/ci.yml`.
3. Paste the entire contents of [`ci.yml`](./ci.yml) from this folder.
4. Commit to `main` (or a branch + PR — either works, you have the
   permission the app lacks).
5. Check the **Actions** tab: the `CI` workflow should start on that commit.

Alternatively, from a local clone with your own credentials:

```sh
mkdir -p .github/workflows
cp docs/ci/ci.yml .github/workflows/ci.yml
git add .github/workflows/ci.yml
git commit -m "ci: test/typecheck/studio-build workflow"
git push
```

## What it runs

- **test** matrix: Node 22 + 24 on Ubuntu and macOS — `npm ci`, typecheck
  (root + `packages/director`), the root test suite plus director/packs-SDK
  tests, and CLI/launcher smoke tests.
- **studio**: `npm ci && npm run build` in `apps/studio` (its own lockfile).
- **dco** (pull requests): every commit must carry a `Signed-off-by:` line
  (`git commit -s`); see `docs/licensing.md`.

Once the workflow is live, this folder can be deleted; keep `docs/ci/` only
as the staging area for future workflow changes that need the same paste
step. When the root `package.json` test script grows to include the
director and packs-SDK tests, drop the explicit extra `node --test` line
from the workflow so nothing runs twice.
