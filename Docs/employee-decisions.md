# Decisions for project agents

Each project agent belongs to one owner in one project. Its primary model handles requests, decides whether to delegate and writes the reply. An optional decision provider can suggest a follow-up target, filter optional progress reviews or compare an automatic task review. These scores cannot write replies, approve actions or replace the primary.

## Set up a provider

1. Apply migrations through `20261229000000_telegram_project_agents` with `pnpm prisma:deploy`, regenerate the client with `pnpm prisma:generate` and build the API and all worker replicas from the same revision. Update the inbox after the API. Keep provider configuration consistent across replicas.
2. Use the existing shared server keys and native catalog. From the built release, `pnpm check:employee` lists the default and eligible decision providers without sending prompts. It checks configuration. Actual model access depends on the provider account.
3. In **Settings → Agents → Permissions and advanced settings → Decision provider**, select **OpenAI** or **Google DeepMind**. The named backup is on initially. Clear its checkbox to prevent sending decision evidence to that provider. Save settings. The primary model stays the same.
4. Optionally enable **Compare automatic task reviews** under **Approve for me** with task creation delegated. This records a second opinion only. It cannot grant, deny or change an approval.

| Service                                                                      | Native requirements                                                                                                                         | Inputs used by this integration                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions)  | `OPENAI_API_KEY` and an eligible `openai:gpt-6-luna`                                                                                        | Text, structured data and validated still images           |
| [Google DeepMind Decisions](https://ai.google.dev/gemini-api/docs/decisions) | `GEMINI_API_KEY` and an eligible native Gemini catalog entry. An explicit `gemini-decision-2` entry takes precedence, including retirement. | Text and images, plus supported audio, video and PDF files |

A native Anthropic, Gemini or OpenAI primary can use either eligible decision provider. A gateway installation never calls these native services. The Gemini scoring model never appears as a generation model.

### Defaults and overrides

| Setting                                      | Behavior                                                                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROBOXAI_EMPLOYEE_DECISIONS_PROVIDER`       | Installation default of `off`, `openai` or `deepmind`. Unset leaves the feature off unless the legacy flag applies. Setting a provider here enrolls agents that inherit the default, including existing agents. |
| `PROBOXAI_EMPLOYEE_OPENAI_DECISIONS=on`      | Legacy installations only. Use an explicit decision provider for the current protocol.                                                                                                                          |
| `PROBOXAI_EMPLOYEE_MODEL_LED_DECISIONS_MODE` | Follow-up advice can be off, context (question wording), shadow (background comparison), or advice (default). Task comparison is independent.                                                                   |

The normal agent settings endpoint accepts `decisionProvider` (`null` to inherit, `"off"`, `"openai"` or `"deepmind"`), `decisionFallback` (default true) and `decisionReview` (default false). Include them in the existing revision-checked settings update. Omitted fields preserve the saved values. A new unavailable selection returns HTTP 409. The inbox advertises `runtime.decisionProviders` and `runtime.defaultDecisionProvider`. The runtime label `legacy` cannot be saved as a selection.

### What happens if a request fails

For a message with text or an image, a Google outage can trigger one OpenAI request with the same complete evidence. An OpenAI outage can likewise trigger one Google request. A valid low-confidence result is an abstention. A refusal, policy block or cancellation ends the classifier chain. The worker never asks another provider to overturn a verdict.

- If OpenAI is preferred but a voice recording is required, Google alone can classify it when allowed. If Google fails on audio, video or a PDF, OpenAI cannot receive a caption-only substitute. Unsupported or incomplete inputs skip classification.
- Current owner uploads only are eligible for binary transfer. Images use the existing normalized JPEG preview. Complete text files must match their stored digest. The decision path limits text attachments to 36,000 characters and binary parts to 14 MiB. It excludes historical uploads, linked library revisions, redacted or truncated evidence, multi-frame previews and unsupported Office formats.
- Availability, provider keys, permissions, evidence and lease are checked before the backup. Network errors, timeouts, rate limits, authentication failures, service outages, unusable answers and certain endpoint or input-limit errors qualify. There are at most two providers, with a two-second timeout per live attempt and a shared two-second window for background work.
- Each attempt records usage. If the service is unavailable the primary still receives the question wording. Background comparisons are deduplicated by work, phase and evidence revision. They have no daily call quota.

## What the service can decide

The service considers ordinary first-turn owner replies of up to 2,000 characters with two to four complete, previously displayed, source-free open questions. It skips quoted or focused replies, pending action reviews, permission requests, retries and incomplete lists. The provider sees the message, eligible files and question labels. It receives no run or step IDs. A pure answer and its unique target must both score at least 0.90 to suggest a match. The planner checks the request independently. A conflicting suggestion prompts the primary to reconsider in a read-only turn. The worker checks the lease, access, version, question and later corrections again before applying anything. The thresholds are provisional. See the [evaluation plan](employee-followup-pilot.md).

Task comparison is limited to a single unguarded owner-requested task without private sources. It scores authorization, risk, audience and conflicts independently, using the current proposal and authorized context. `candidate`, `ask` and `deny` are measurements. The existing reviewer and approval checks remain authoritative. Session permissions, unattended work and external sends gain no new authority.

### When the manager wakes

The scheduler resumes direct owner messages, scheduled milestones and ready dependencies independently of Decisions. A worker failure still creates its normal attention item. An optional early progress review is the only wake a score can suppress. With a configured provider, a source-free subagent completion can bring this check forward to 15 seconds after completion while another worker is active. Concurrent results can share one check.

The `wake` question receives worker kinds, stages and eligible complete subagent findings. It omits the brief, titles, source records, Session transcripts, memories and attachments. The worker skips classification for partial context, protected findings, unresolved issues, oversized data or identifying UUIDs. Use the normal primary review after the two-hour eligibility threshold in that case. Only one `sleep` answer with confidence of at least 0.90 can skip the review. Uncertainty or a provider outage leaves judgment with the primary. The primary alone can send an update. A reservation suppresses repeat calls on an unchanged snapshot, and a version check discards results after a cancellation or evidence change.

See the [synthetic workflow results and reproduction commands](project-agent-wake-tests.md).

## Inspect and roll back

`EmployeeDecisionObservation` records a reservation per work item, phase and evidence hash. It stores the variant, preferred provider, attempted models, status, time, available token counts, choices, confidence bands and observed outcome. It omits credentials, raw prompts, file contents and provider error bodies. A pending or interrupted comparison can have empty metrics. Work deletion cascades to observations. New observations clean up measurements over 30 days old on finished work for the same agent and variant. Inactive agents can retain measurements until cleanup or deletion.

Use `pnpm test:employee` for a disposable PostgreSQL replay with simulated providers. The [routing evaluation](../scripts/evaluate-employee-routing.mjs) supports explicitly paid, synthetic checks via `pnpm evaluate:employee --live-decisions deepmind 16 17 18` or the same command with `openai`. These three multilingual cases test the intent to resend a file. Each example uses one provider with no automatic backup so results can be attributed to that provider.

To stop all decision processing for an agent, select **Off** and save. To prevent only cross-provider fallback, clear the backup checkbox. A changed provider choice invalidates affected intake work and preserves unrelated work. Setting the installation default to `off` affects inherited choices only. Disable explicit selections separately. Completed effects and existing review receipts remain intact.
