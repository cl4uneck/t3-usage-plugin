---
name: t3-usage-monitor-read
description: Read provider quotas, reset times, delegation budgets, or provider recommendations through the local T3 Usage Monitor MCP server. Excludes provider configuration and starting agents.
---

# Read T3 Usage Monitor

Use the local `t3-usage-monitor` MCP server when checking provider quotas, reset times, delegation budget, or a provider recommendation. It is read-only and does not start a monitor, reserve capacity, or authorize delegation.

Use the approved `environment` on every call. Check the tools visible in this session.

- Use `get_provider_limits` to inspect provider and group limits. Follow `meta.nextCursor` with the same filters until it is empty. Restart if the cursor expires or `meta.epoch` or `meta.sequence` changes.
- Use `get_reset_times` to distinguish expected resets from confirmed ones.
- Use `recommend_provider` with the owner's role, complexity, threshold, and payment policy.
- Use `check_delegation_budget` to recheck the selected provider, account, and group immediately before delegation.

Other tools, including `list_providers`, `list_available_accounts`, `predict_quota_exhaustion`, `get_usage_summary`, and `get_agent_usage`, are scope-gated. Use them only if explicitly permitted by the active profile. Never guess identifiers or request broader access to bypass a restricted profile.

Check the response source, coverage, age, all required quota windows, policy, reasons, and `validUntil`. Never treat stale, expired, incomplete, disconnected, or otherwise uncertain readings as available capacity. A reset time alone does not confirm replenishment. Respect `manualOnly` recommendations and the owner's payment rules; never select paid usage without permission. An eligible result is not a reservation. A blocked result excludes that candidate; unknown or expired results do not authorize delegation. Use an independent source only if the owner's rules permit it and it provides equivalent checks; otherwise report uncertainty and stop the dependent action.

If access is revoked or IPC disconnects, report the problem and stop the dependent action. Never print credentials, local paths, or raw responses. After registration or skill installation, start a fresh session and verify discovery with a permitted read. A local diagnostic can confirm the adapter's protocol, visible tools and source state, but the current agent may still have a cached tool list.
