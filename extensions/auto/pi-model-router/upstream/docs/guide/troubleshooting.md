# Troubleshoot Pi-Bifrost

[Guide index](index.md) · [Getting started](getting-started.md) · [Commands](commands.md) · [Classifier backends](classifiers.md)

Start with:

```text
/model-router debug
```

It shows effective routing and reliability state after configuration layers merge. Add the focused command from the table below.

| Symptom | Inspect | Likely cause | Repair |
|---------|---------|--------------|--------|
| `pi` command is missing | Run `pi --version` in a terminal | Pi is not installed or not on `PATH` | Install [Pi](https://pi.dev), then reopen the terminal |
| Pi rejects the package | Check `pi --version` | Pi is not the supported `1.9.0` release | Install Pi `1.9.0`, then rerun `pi install npm:pi-bifrost` |
| `Bifrost: no healthy physical model for tier X` | `/model-router preview <prompt>` | Effective config has an empty `models` pool or pool models are uncredentialed/unresolvable | Refresh the Pi catalog with `/model-router init`, or add model pools to the active configuration |
| Init reports zero registry models | Open Pi's model picker; run `/model-router debug` | No provider is configured or authenticated in Pi | Configure at least one Pi provider and credential, then restart or refresh Pi |
| Probe returns errors or timeouts | `/model-router probe`; inspect provider account/network | Invalid credentials, no credits, network failure, provider outage, or burst rate limit | Fix provider access; lower `probe.concurrency`; probe again |
| Init finds no models | Open Pi's model picker; run `/model-router debug` | Pi has no available chat models | Configure a provider in Pi, then run `/model-router init` again |
| Preview resolves an unexpected tier | `/model-router preview <prompt>`; `/model-router classifier status`; `/model-router cache stats` | Earlier cache/classifier result beat regex, rule order differs, or default tier applied | Inspect preview `source`; clear stale local cache; test classifier; reorder rules or change default |
| Wrong exact model is selected | `/model-router preview <prompt>`; `/model-router debug` | Broad substring pattern, tier strategy, candidate order, or health exclusion | Use exact `provider/id`; inspect strategy and candidate list; probe unhealthy model |
| A configured model is skipped | `/model-router debug`; `/model-router probe` | Reliability circuit is open after repeated failures | Fix provider/model health and run a successful probe; otherwise wait for controlled recovery |
| Pi reports a usage or billing rejection | `/model-router reliability`; `/model-router debug` | By default, the configured Pi provider is paused in Auto and physical routing | Wait for the pause or use `/model-router reliability reset --provider <exact-id>`. A reset stops during an active recovery trial. Auto can make one alternate attempt only when `reliability.retryOnAllowanceExhausted: true` and Pi proves the turn was empty and safe. The retry defaults to off. See [provider pauses](reliability-and-cache.md#provider-pauses-are-not-account-checks) |
| A provider returns HTTP 429 | `/model-router reliability`; `/model-router debug` | Bifrost applies a short provider pause. A clear quota response uses the usage-pause policy instead. | Wait for the pause. The current prompt ends at the rate-limit error; later turns use the pause. See [provider pauses](reliability-and-cache.md#provider-pauses-are-not-account-checks) |
| Config edit has no effect | `/model-router debug` | Higher-precedence config overrides it or config was not reloaded | Check all config locations; edit winning layer; run `/model-router reload` |
| Init reuses saved probe results | `/model-router init` | A recent complete saved probe report for the current catalog was reused | Pass `-f` to `/model-router init` to force a fresh check. Init shows the approximate age of reused saved results. |
| First-use setup cannot save verified pools | `/model-router debug`; inspect provider access | No model passed its background probe, or a configuration changed before the safe save | Fix provider access and run `/model-router init -f`; review the save target before confirming |
| Prompt classifier fails | `/model-router classifier test`; `/model-router classifier status` | Missing model, provider error, invalid response, low confidence against the reported threshold, or fallback configuration | Compare the reported confidence and threshold, then select a working classifier model or disable classifier for rules/default-only routing |
| TypeSafe/Jev or Pi-native is unavailable | `/model-router classifier status`; `/model-router classifier test`; `/model-router classifier test context` | Missing TypeSafe credential, empty Pi classifier catalog, timeout, rate limit, open classifier circuit, or unsupported context adapter | Run `/login` or set `TYPESAFE_API_KEY`; inspect Pi's catalog and `enabledModels` filter; use prompt/regex fallback for routing. Context test mode reports direct failure without fallback, or denial with zero sends when the adapter is not qualified |
| Tier prefix reaches model unchanged | `/model-router debug` | The session is pinned, the prefix is not a configured tier, or the tier key is not one lowercase word | Unpin, then type one configured lowercase alphabetic tier name followed by a space. The typed prefix can use either case |

## Lower probe pressure

`/model-router probe` sends a tiny request to every available chat model. `/model-router init` reuses recent saved probe results for the current catalog when possible and probes when it cannot. Pass `-f` to force a fresh check. When init reuses saved results, it shows their approximate age. Manual probe concurrency defaults to 50. First-use background concurrency defaults to 3. The default timeout is 10 seconds per model. `probe.concurrency` and `probe.timeoutMs` apply to both paths. Before a probe, lower concurrency in `~/.pi/agent/bifrost.json` or `.pi/bifrost.json` when providers enforce tight burst limits:

```json
{
  "probe": {
    "concurrency": 4,
    "timeoutMs": 10000
  }
}
```

The primary probe transport uses `1+1=` and requests 5 output tokens; that is a requested budget, not an enforced cap, because the host may raise or omit it and native transport may send additional requests. An empty response may trigger one minimal-session fallback request. Probes can use provider credits or reach rate limits. First-use routes can use provisional catalog pools while those checks run. If all checks fail, Bifrost leaves configuration unchanged.

## Understand preview output

Preview reports:

- `source`: cache, classifier, regex, or fallback;
- classifier backend/model/confidence when available;
- resolved tier;
- requested and fallback candidates;
- strategy;
- selected model;
- reliability fallback reason when applicable.

Preview reports the route without starting the generation turn or activating the selected model. It runs the normal tier pipeline. An enabled prompt, TypeSafe/Jev, or Pi-native classifier can receive the preview prompt and incur classifier usage. A tier name in the preview prompt stays literal; preview does not accept a tier override, so inspect a tier's candidates in configuration instead.

For a local-only preview of one request, add `--offline` before the prompt:

```text
/model-router preview --offline your prompt
```

`--offline` uses only the local cache, rules, and default tier for that request. It does not send the prompt to a classifier for that request. It does not change the session classifier setting, generate a response, or activate a model.

To keep every preview local-only in the current Pi session, disable the classifier first:

```text
/model-router classifier off
/model-router preview your prompt
```

Regex rules, configured default, and the local classification cache remain available. Clear the local cache if you need to test rules/default without an earlier cached tier:

```text
/model-router cache clear
```

## Report an issue

Include content-free evidence where possible:

1. Pi and Pi-Bifrost versions;
2. `/model-router debug` output with secrets removed;
3. `/model-router classifier status` when relevant;
4. probe status counts; omit credentials and raw private prompts;
5. minimal redacted configuration that reproduces the problem.

[Open a GitHub issue](https://github.com/iamaamir/pi-bifrost/issues).
