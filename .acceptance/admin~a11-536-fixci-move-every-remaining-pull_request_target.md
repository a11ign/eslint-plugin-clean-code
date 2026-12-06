Refs A11-536 (step 10 of 12: eslint-plugin-clean-code's `auto-arm.yml`)

`.github/workflows/auto-arm.yml` no longer triggers on `pull_request_target`, which GitHub refuses to start on a public repository by default. A non-minting `relay` job on `pull_request` and `pull_request_review` dispatches `main`'s copy with `workflow_dispatch`, and only `main`'s copy mints (agent-org #2162's pattern, as toolchain #76, documents #48 and announcement-emulator #56 ported it). The sweep `arm` keeps its job and runs only on a `push` to `main` and on a dispatch that names no pull request. `.github/chainguard/auto-arm.sts.yaml` admits only the subject `ref:refs/heads/main` and the events `push` and `workflow_dispatch`. This repository had no workflow tests: `test/workflows.test.ts` is new and pins the trigger, the `if:` of `relay`, `arm` and `arm-approved` evaluated event by event, `relay`'s concurrency group, the policy, and a guard that refuses any workflow here that declares `pull_request_target`. It reads the YAML with `yaml`, now an exact dev dependency (2.9.1, the version the lockfile already held).

Acceptance:

```bash
set -euo pipefail
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run lint
# the policy, the workflow's `if:` expressions evaluated event by event, and the guard that refuses the trigger
pnpm exec rstest run test/workflows.test.ts
# every test of the repository
pnpm exec rstest run
# no workflow declares the trigger (this prints nothing)
for f in .github/workflows/*.y*ml; do grep -qE '^[[:space:]]*pull_request_target:' "$f" && echo "$f"; done; true
```
