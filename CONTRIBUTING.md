# Contributing

Check existing issues and pull requests before proposing a change. Request a task in its GitHub issue and wait for a maintainer to confirm the assignment before starting. Link the issue in your pull request and explain the outcome, dependencies, risks and reproduction steps.

Run `npm test`, `npm run check`, and `python scripts/package.py` locally. Record each command and exit code in the pull request. Keep changes focused and preserve the Custom Frontend trust boundary: do not add unauthorized network access, telemetry, host APIs, or access to private conversations.

Every pull request requires independent AI or maintainer review tied to the exact reviewed HEAD. Provide a review reference and the full SHA; maintainers verify the evidence and assess security, permissions and test changes.
