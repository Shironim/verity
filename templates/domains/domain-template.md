---
domain_schema: verity.domain.v1
domain_id: replace-with-stable-domain-id
owner: replace-with-domain-owner
terms: []
features: []
shared_rules: []
---

# Domain notes

Keep domain vocabulary, feature IDs, and shared rules here. Feature contracts own their individual requirements and invariants; they reference shared rules using `domain-id#rule-id`.

```yaml
shared_rules:
  - id: tenant-visibility
    statement: A caller can only access records belonging to the caller's tenant.
    source: Approved tenant-isolation policy.
```
