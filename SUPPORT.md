# Getting help with Daedalus Agent

Start with [local chat](README.md#local-setup). For a browser problem, check
the [frontend setup](frontend/README.md). For a queue or deployment problem,
see [operations](docs/operations.md). Say whether you use the local workflow or
another configuration and whether the request goes through Switchyard.

Search [existing issues](https://github.com/tuttlebr/daedalus-agent/issues) first.
For help, [open a question](https://github.com/tuttlebr/daedalus-agent/issues/new?template=question.yml)
with the revision, what you tried and where you got stuck. Use the
[issue chooser](https://github.com/tuttlebr/daedalus-agent/issues/new/choose) for bugs or proposals.
Leave out chat history, prompts, cookies, attachments and model keys.
[Report vulnerabilities privately](SECURITY.md#report-a-vulnerability).

I maintain this project in my spare time. Replies and releases have no fixed
schedule. If you solve a problem, a short explanation on the issue helps the
next person. See [Contributing](CONTRIBUTING.md) to suggest a documentation fix.

## Accessibility

I want people to be able to use the documentation and tools with a keyboard,
screen reader or plain text display. I haven't verified every combination of
browser, terminal and assistive technology. [Report an accessibility barrier](https://github.com/tuttlebr/daedalus-agent/issues/new?template=accessibility.yml)
or open a blank issue if the form itself gets in the way. Describe the task
and what blocked it. You can suggest a design or workaround at any stage.
You don't need to disclose a disability or provide a recording.

For the chat UI, aim for [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/).
Try signing in, sending a message and opening and dismissing a dialog with
only the keyboard. Check that focus stays visible and returns to the trigger.
At 200% zoom, make sure messages and the composer remain usable. Check names,
errors and streaming status with a screen reader. Avoid announcing every token.

Use native controls, label fields and provide a button for drag actions. Honor
reduced motion and preserve contrast in both themes. Describe informative
images and leave decorative images silent. The [browser tests](frontend/e2e/README.md)
include axe checks on selected flows. Add a regression for a barrier you fix
and describe manual checks in your pull request.
