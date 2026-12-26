---
name: t3-usage-monitor-read
description: Read provider quotas, reset times, delegation budgets, or provider recommendations from the local T3 Usage Monitor MCP server.
---

# Read T3 Usage Monitor

Use the local `t3-usage-monitor` MCP server when checking provider quotas, reset times, delegation budget, or a provider recommendation. It is read-only and does not start a monitor, reserve capacity, or authorize delegation.

- `get_provider_limits`: inspect permitted provider and group limits.
- `get_reset_times`: inspect reset times; distinguish expected from confirmed resets.
- `recommend_provider`: request a candidate using the owner's role, complexity, threshold, and payment policy.
- `check_delegation_budget`: recheck the selected provider, account, and group immediately before delegation.

Other tools, including `list_providers`, `list_available_accounts`, `predict_quota_exhaustion`, `get_usage_summary`, and `get_agent_usage`, are scope-gated. Use them only if explicitly permitted by the active profile. Never guess identifiers or request broader access to bypass a restricted profile.

Check the response source, coverage, age, all required quota windows, policy, reasons, and `validUntil`. Never treat stale, expired, incomplete, disconnected, or otherwise uncertain readings as available capacity. A reset time alone does not confirm replenishment. Respect `manualOnly` recommendations and the owner's payment rules; never select paid usage without permission. An eligible result is not a reservation. A blocked result excludes that candidate; unknown or expired results do not authorize delegation. Use an independent source only if the owner's rules permit it and it provides equivalent checks; otherwise report uncertainty and stop the dependent action.

If access is revoked or IPC disconnects, report the problem and stop; do not retry indefinitely or bypass permissions. Registration alone does not prove tool discovery: start a fresh session and verify the permitted tools when necessary.
