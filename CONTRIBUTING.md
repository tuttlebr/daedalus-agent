# Contributing to Daedalus

I maintain Daedalus for myself and my wife. Useful bug reports, clearer setup
instructions, and focused fixes are welcome. I review contributions as time
allows; there is no release schedule or guaranteed response time. Larger
features need to fit a project that one person can understand and maintain.

## Start small

A small first change could improve a local setup step or turn a reproducible
chat problem into a frontend test.
Search [existing issues](https://github.com/tuttlebr/daedalus-agent/issues?q=is%3Aissue) before opening another.

Read the [README](README.md) and [code map](docs/architecture.md), then try the
local chat configuration. You can fork the app, adapt a tool, or use a component
without adopting my home deployment. The repository uses the [Apache 2.0
license](LICENSE).

For a bug, include the commit, setup you used, steps to reproduce, expected
behavior, and actual behavior. Mention which backend configuration and optional
services are involved. Redact credentials and personal content from logs.

For a substantial feature or new dependency, open an issue describing the use
case and proposed approach before investing in a large implementation. Small
fixes and documentation improvements can go straight to a pull request.

## Development and checks

Use Node.js 22 for the frontend, Python 3.12 with `uv` for Python work, Rust
1.95 for the agent runtime, and Helm 3 for the chart (CI pins v3.22.1), matching
CI. The chart, `deploy.sh` and the Redis upgrade test rely on Helm 3 behavior;
`make tools-check` reports the installed Helm major. Run commands from the
repository root unless a command changes directory.

The Python tests and `scripts/create_content_credentials.py` build Pillow from
[the upstream ImageMath fix](https://github.com/python-pillow/Pillow/commit/f1d7ae17507a9131ee5f7599dd045a6ef4d40e08)
until a patched wheel ships. Install a C/C++ compiler and the JPEG, WebP and
zlib development headers first. On Ubuntu these are `build-essential libjpeg-dev
libwebp-dev zlib1g-dev`. On macOS use the Xcode command line tools and
`brew install jpeg-turbo webp`.

For the Python test environment:

```bash
uv venv builder/.venv --python 3.12
cd builder
uv pip install --python .venv/bin/python -e ".[test]"
.venv/bin/python -m pytest -q
```

Builder tests use lightweight dependencies and stub external services. For
runtime, registration, or provider changes, also send a request to the
backend image built from the pinned dependencies in
[`builder/Dockerfile`](builder/Dockerfile). `make runtime` checks Rust, builds that
image, and exercises it over HTTP with local scripted peers.

For the frontend:

```bash
cd frontend
npm ci --legacy-peer-deps
npm run lint
npx tsc --noEmit --incremental false
npm test -- --run
npm run build
```

For development server wiring, see the [frontend guide](frontend/README.md).
For browser tests with disposable services and a mock backend, see the
[browser test guide](frontend/e2e/README.md).

Choose checks that exercise your change:

| Change                         | Useful validation                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| Documentation                  | Check paths, commands, and formatting; record any setup steps you could not run             |
| Python tools or backend routes | Relevant builder tests, plus a runtime request when registration or provider wiring changes |
| Frontend behavior              | Lint, types, relevant unit tests, build; browser tests for affected user flows              |
| Redis state or job lifecycle   | `make test-integration` and affected recovery/browser tests                                 |
| Helm or deployment             | `make helm`; applicable image and deployment checks                                         |

`make help` lists the CI counterparts. `make ci` runs the automatic CI suite, including
container builds, scans, and a disposable Kubernetes test cluster. You do not
need every infrastructure tool to improve a README or work on a frontend unit
test. The pull request still runs the repository's CI checks.

`make runtime` and `make docker` use `uv` to provision Python 3.12 with the
HTTP checker's `httpx` and `PyYAML` dependencies, and `make helm` provisions
PyYAML for the rendered pod-security check the same way. Their first run may
download those packages; they do not require installation into the system Python.

The longer Rust migration and candidate-image browser contracts are opt-in.
Run the **Rust Migration Contracts** workflow manually in GitHub Actions, or run
`make migration` followed by `make candidate-browser` locally, with
`MIGRATION_PYTHON` set to a Python 3.12 interpreter that has the packages listed
beside that variable in the `Makefile`. Rust formatting, Clippy, unit tests,
protocol drift, and coverage still run on every push and pull request.

Before submitting, run the hooks with frontend dependencies installed for the
formatting hook:

```bash
uvx --from pre-commit==3.6.2 --python 3.12 pre-commit run --files <changed-files>
```

This is the release and interpreter that CI and `make hooks` use. Python hook
environments are built with the interpreter running pre-commit, so another
installation can report different check-ast, pyupgrade, isort or Bandit results.
To run the hooks on each commit, install that release with
`uv tool install --python 3.12 pre-commit==3.6.2`, then run `pre-commit install`.

## Style and regression coverage

Follow [AGENTS.md](AGENTS.md) for repository conventions: four-space Python with
Ruff/isort; two-space TypeScript with single quotes and trailing commas, checked
by ESLint/Prettier. Use `test_*.py` for pytest, `*.test.ts` or `*.test.tsx` for
Vitest, and `*.spec.ts` for Playwright. Add regression coverage for behavior
changes. Preserve the 65% Python coverage floor and the frontend thresholds in
[`vitest.config.ts`](frontend/vitest.config.ts).

For documentation changes, check relative links and anchors, confirm paths and
commands against the current source, and exercise setup steps in a fresh clone
with synthetic credentials. Record which commands ran, their results, and any
steps you could not test in the
[pull request description](.github/pull_request_template.md). Never put real
credentials, conversations, or private model endpoints in examples or fixtures.

## Working together

Follow the [code of conduct](CODE_OF_CONDUCT.md). [Get help](SUPPORT.md) or
[report a vulnerability privately](SECURITY.md#report-a-vulnerability).
I'm [Brandon Tuttle](https://github.com/tuttlebr), the maintainer. I make the
final call on scope, merges and releases. I review changes as time allows.
Explain tradeoffs on the issue or pull request so others can follow the
decision. If I decline a change, you're welcome to bring new evidence or a
smaller proposal.

Fork the repository or use a branch you can push to. Start from `main`,
follow the surrounding style and add a regression test for changed behavior.
Keep the diff focused. Update examples with the code and check
[accessibility](SUPPORT.md#accessibility) where relevant. Submit only work you
have the right to contribute under [Apache 2.0](LICENSE). Identify third-party
sources, versions and licenses, preserve notices and mark your modifications.

## Pull requests

Explain the problem, the resulting behavior, and how you verified it. Keep the
change focused and call out any new service, credential, migration, or recurring
maintenance requirement. Say which checks passed and which you could not run.
Keep credentials, private conversations, and personal deployment data out of
fixtures. Prefer examples that another developer can run with their own setup.
