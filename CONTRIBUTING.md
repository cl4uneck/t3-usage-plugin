# Contributing

Thank you for helping improve T3 Usage Monitor. Please describe your change and complete the [pull request template](.github/PULL_REQUEST_TEMPLATE.md) when opening a pull request. Contributions are subject to the [Apache 2.0 license](LICENSE).

Before submitting, run the following checks from the repository root:

```sh
npm run check
node scripts/verify-privacy.mjs
python scripts/monitor_contracts.py
```

Please explain any failing checks and include steps to reproduce the behavior your change addresses.
