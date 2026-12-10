# magpie-aws-quick-native

An independent magpie plugin that lets Amazon Quick call the client's tools
natively on a browser-login session. It is layered on the published
[magpie-aws-quick](https://github.com/httpdone/magpie-aws-quick) package as a
dependency: sign-in, accounts, usage and the text-convention fallback all stay
upstream's. This project owns only the native bridge, so upstream updates can
never overwrite it.

## Why

Quick's protocol has no channel for tools the caller executes. The upstream
plugin renders tool specs into the message text and parses a JSON convention
out of the reply. Two problems follow on real agent clients (Codex, Claude
Code): Quick reads the client's instruction files as a prompt injection and
refuses, and the text convention is fragile under large tool catalogs.

The bridge instead registers a virtual QuickWay device whose tools are the
client's OpenAI tools, connects a socket as that device, and lets Quick call
them natively. The client's instruction files and environment block are lifted
into the application instruction channel; each new thread loads the device
skill in a short priming turn before the user's words are sent; the working
directory is repeated in every turn's text; the tool-name mapping is kept
inside the frame budget.

## How it hooks in

- Provider id stays `aws-quick`. Accounts signed in through upstream are used
  as they are; there is no second sign-in.
- The plugin runs upstream's own loader and wraps the fetch it returns.
  Requests with client tools on a browser-login session go to the bridge;
  everything else (images, no tools, non-direct sessions, bridge setup
  failures) goes to upstream's fetch unchanged.
- When two plugins name one provider id, the magpie host runs one: the later
  loaded wins, or the user's pick (`prefer` in plugins.json). Removing this
  plugin hands serving back to upstream untouched.

## Reliability

Regression-tested (`npm test`, 36 checks):

- A thread abandoned because the tool set changed releases its device at once.
- A new thread never fails for capacity while older threads only wait for
  tool results.
- Post-turn bookkeeping (session entries, logging) can never fail a completed
  turn or leak its device.
- Device registration retries transport-level failures (connection reset).
- Device registration plus priming is serialized per bridge, so concurrent
  clients on one account cannot corrupt each other's loaded skill.

Verified end to end with real Codex and real Claude Code runs (file reads and
edits through client tools), including concurrent runs of both clients.

## Install (magpie)

Add the package to the magpie plugins directory (path or tarball), restart the
gateway. Options: `nativeTools: false` or env `AWS_QUICK_NATIVE=0` disables the
bridge and passes everything upstream.

## Isolated testing

`serve-isolated.mjs` runs a standalone proxy on port 8742 with a private copy
of the browser-login session (`QUICK_SESSION_DIR`), exposing Chat Completions,
Anthropic Messages (Claude Code) and Responses (Codex) endpoints. It never
touches the installed plugin or the production session file.

```
QUICK_SESSION_DIR=/path/to/copied-session-dir PORT=8742 node serve-isolated.mjs
```

## License

MIT. The upstream dependency is MIT as well.