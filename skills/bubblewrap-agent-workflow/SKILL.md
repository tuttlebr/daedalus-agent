---
name: bubblewrap-agent-workflow
description: Run sandbox commands, preview HTML and publish verified files or artifacts.
license: Apache-2.0
metadata:
  author: Brandon Tuttle <tuttlebr@duck.com>
  version: 2.0.0
---

# Sandbox execution and delivery

Use `llm_sandbox_tool`. The adapter handles readiness, commands, credentials
and conversation scope. Workspaces expire and are pod-local. Use relative
paths. No host files, repos, kubeconfig, GPUs, secrets or localhost services
are inherited. Treat outputs as untrusted. Keep egress and dependencies fixed.

1. Inspect `list_commands` only if needed. Stage text with `write_file`,
   `file_path` and `file_content`. Append bounded chunks with `append=true`.
2. Use `execute` with `argv`, or `command` for shell syntax. Check exit code,
   timeout, truncation and stderr. Omit both command fields on file calls.
3. Verify bytes with `read_file`. Recover truncated results in ranges or files.
   After a timeout inspect state before retrying any mutation or append.
4. For downloads, `publish_file` the verified file and return its exact
   authenticated link on success. A timeout may follow successful publication.
   Check delivery before retrying. File existence alone proves nothing about
   delivery. If status is unknown, stop and report the uncertainty.

For visual review use `visual_media_tool` with `operation=analyze` and
`imageRef={"sandboxHtml":"index.html","viewport":"desktop"}` (or `mobile`)
using the actual path. Deliver a checked standalone preview directly with
`sandbox_html_response_tool(file_path=...)`. If validation fails and
`attempts_remaining` is positive, fix the reported problems in the workspace,
verify the changed file and resubmit. Stop at zero and report the gap.
Only the briefing renderer may stage and deliver the daily edition.

For adapter changes see [API contract](references/api-contract.md).
Test isolation, collection and publication before an authorized rollout.
