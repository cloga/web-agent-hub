# Owner-only cloud cost reads

- verified_at: 2027-01-01
- recheck_trigger: session ownership, provider report schemas, or connector permissions change
- related_assets: `api/src/functions/costTelemetry.js`, `adapters/shared/bridge/cloud-cost.mjs`, `adapters/stackchan-gateway/src/speedPresets.mjs`

## References and gap

The browser already reads one provider at a time. The two host adapters need a
session-bound read, a smaller response and independent provider outcomes.
[OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
requires checking access on every request. [OWASP API3:2023](https://api-security.owasp.org/editions/2023/en/0xa3-broken-object-property-level-authorization/)
recommends selecting response properties explicitly. [ECMAScript promise settlement](https://tc39.es/ecma262/multipage/control-abstraction-objects.html#sec-promise.allsettled)
distinguishes completion of independent tasks from success of each task.

## Adopted

- Check the browser member first. Otherwise require a trusted host, one exact
  session ID, a direct, Chief or room binding, and a current owner before cache reads.
- Keep the Web default `azure`. `cloud_cost_get` defaults to `all`, 14 days,
  no refresh. Start both existing loaders concurrently and convert failures
  inside each branch. Preserve cache freshness and cooldown per provider.
- Project nested billing fields explicitly. Report unavailable data as unavailable,
  not zero; never sum across currencies or describe a rolling window as a calendar month.
- `api/test/cost-telemetry.test.js` checks authorization, concurrent failure isolation
  and cache reuse. Both adapter `cloud-cost.test.mjs` suites check readonly execution;
  `preset-telemetry-and-noise.test.mjs` checks fast intent without escalating permissions.

## Rejected

No adapter billing clients, host credential distribution or second cache. Do not pass
scope labels, raw upstream errors or arbitrary guide contents to the model. Do not
make a successful read depend on the other provider being configured or available.
