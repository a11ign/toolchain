---
"@a11ign/toolchain": patch
---

`dependabot-config --check` accepts the Dependabot Octo STS policies of a repository in `hey-proxie` as well as `a11ign`. The owners it knows are `OWNER_IDS` (`a11ign` 320310787, `hey-proxie` 365637711): the `sub`'s login picks the id it must carry and the owner the `job_workflow_ref` must name, a login not in the table is refused by name, and the two policies must name the same `owner/repo`. hey-proxie holds atomaut, transferred from `a11ign/agent-org`. A repository in a11ign is checked exactly as before.
