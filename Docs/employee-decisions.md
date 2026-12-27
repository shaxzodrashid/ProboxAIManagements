# Decisions for project employees

The same settings apply to every project employee. They belong to one owner in one project. A decision service classifies a specific question. The selected planner still writes the reply and the chosen worker still executes the work. No prompt, owner ID or project ID is hard-coded.

## Set up a provider

1. Apply migrations through `20261227030000_employee_decisions` with `pnpm prisma:deploy`, regenerate the client with `pnpm prisma:generate` and build the API and all worker replicas from the same revision. Update the inbox after the API. Keep provider configuration consistent across replicas.
2. Use the existing shared server keys and native catalog. From the built release, `pnpm check:employee` lists the default and eligible decision providers without sending prompts. It checks configuration. Actual model access depends on the provider account.
3. In **Settings → Agents → Decision provider**, select **OpenAI** or **Google DeepMind**. The named backup is on initially. Clear its checkbox to prevent sending decision evidence to that provider. Save settings. The usual planner and worker selections do not change.
4. Optionally enable **Compare automatic task reviews** under **Approve for me** with task creation delegated. This records a second opinion only. It cannot grant, deny or change an approval.

| Service                                                                      | Native requirements                                                                                                                         | Inputs used by this integration                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions)  | `OPENAI_API_KEY` and an eligible `openai:gpt-6-luna`                                                                                        | Text, structured data and validated still images           |
| [Google DeepMind Decisions](https://ai.google.dev/gemini-api/docs/decisions) | `GEMINI_API_KEY` and an eligible native Gemini catalog entry. An explicit `gemini-decision-2` entry takes precedence, including retirement. | Text and images, plus supported audio, video and PDF files |

A native Anthropic, Gemini or OpenAI planner can use either eligible decision provider. A gateway installation never calls these native services. The Gemini scoring model never appears as a generation model.

### Defaults and overrides

| Setting                                    | Behavior                                                                                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PROBOXAI_EMPLOYEE_DECISIONS_PROVIDER`     | Installation default of `off`, `openai` or `deepmind`. Unset leaves the feature off unless the legacy flag applies. Setting a provider here enrolls employees that inherit the default, including existing employees.          |
| `PROBOXAI_EMPLOYEE_OPENAI_DECISIONS=on`    | The older switch applies only with no new default and no employee override. Only legacy OpenAI routing can use it, without backup sharing or new file transfer.                                                                |
| `PROBOXAI_EMPLOYEE_PRO_DECISIONS_MODE`     | For employees with a provider, use `off`, `context` (question wording only), `shadow` (background comparison), or `advice` (default). Applies to Pro follow-ups. Task comparison and the legacy router have separate controls. |
| `PROBOXAI_EMPLOYEE_DECISIONS_SHADOW_LIMIT` | Per employee, per UTC day, across both comparisons. Defaults to 100 provider requests including backups. Use 0 to disable comparisons, or an integer from 1 to 10000.                                                          |

The normal employee settings endpoint accepts `decisionProvider` (`null` to inherit, `"off"`, `"openai"` or `"deepmind"`), `decisionFallback` (default true) and `decisionReview` (default false). Include them in the existing revision-checked settings update. Omitted fields preserve the saved values. A new unavailable selection returns HTTP 409. The inbox advertises `runtime.decisionProviders` and `runtime.defaultDecisionProvider`. The runtime label `legacy` cannot be saved as a selection.

### What happens if a request fails

For a message with text or an image, a Google outage can trigger one OpenAI request with the same complete evidence. An OpenAI outage can likewise trigger one Google request. A valid low-confidence result is an abstention. A refusal, policy block or cancellation ends the classifier chain. The worker never asks another provider to overturn a verdict.

- If OpenAI is preferred but a voice recording is required, Google alone can classify it when allowed. If Google fails on audio, video or a PDF, OpenAI cannot receive a caption-only substitute. Unsupported or incomplete inputs skip classification.
- Current owner uploads only are eligible for binary transfer. Images use the existing normalized JPEG preview. Complete text files must match their stored digest. The decision path limits text attachments to 36,000 characters and binary parts to 14 MiB. It excludes historical uploads, linked library revisions, redacted or truncated evidence, multi-frame previews and unsupported Office formats.
- Availability, provider keys, permissions, evidence, lease and budget are checked before the backup. Network errors, timeouts, rate limits, authentication failures, service outages, unusable answers and certain endpoint or input-limit errors qualify. There are at most two providers, with a two-second timeout per live attempt and a shared two-second window for background work.
- Each live provider attempt has its own reservation. Pro reserves its planner first and can continue with question wording if no suggestion is available. Legacy routing retries through the original planner with a fresh reservation after provider failure. Refusals retain the existing stop behavior on the legacy path. No failed classifier dispatches an action.

## What the service can decide

Legacy routing uses the existing checked intent, target and output contract. It skips pending changes and historical upload choices. A request for an earlier delivery has a separate read-only path. See [retrieving a previous file](project-employee.md#resending-an-earlier-file).

Pro considers ordinary first-turn owner replies of up to 2,000 characters with two to four complete, previously displayed, source-free open questions. It skips quoted or focused replies, pending action reviews, permission requests, retries and incomplete lists. The provider sees the message, eligible files and question labels. It receives no run or step IDs. A pure answer and its unique target must both score at least 0.90 to suggest a match. The planner checks the request independently. A conflicting answer triggers a clarification when budget permits. The worker checks the lease, access, version, question and later corrections again before applying anything. The thresholds are provisional. See the [evaluation plan](employee-pro-decisions-pilot.md).

Task comparison is limited to a single unguarded owner-requested task without private sources. It scores authorization, risk, audience and conflicts independently, using the current proposal and authorized context. `candidate`, `ask` and `deny` are measurements. The existing reviewer and approval checks remain authoritative. Session permissions, unattended work and external sends gain no new authority.

## Inspect and roll back

`EmployeeDecisionObservation` records a reservation per work item, phase and evidence hash. It stores the variant, preferred provider, attempted models, status, time, available token counts, choices, confidence bands and observed outcome. It omits credentials, raw prompts, file contents and provider error bodies. A pending or interrupted comparison can have empty metrics. Work deletion cascades to observations. New observations clean up measurements over 30 days old on finished work for the same employee and variant. Inactive employees can retain measurements until cleanup or deletion.

Use `pnpm test:employee` for a disposable PostgreSQL replay with simulated providers. The [routing evaluation](../scripts/evaluate-employee-routing.mjs) supports explicitly paid, synthetic checks via `pnpm evaluate:employee --live-decisions deepmind 16 17 18` or the same command with `openai`. These three multilingual cases test the intent to resend a file. Each example uses one provider with no automatic backup so results can be attributed to that provider.

To stop all decision processing for an employee, select **Off** and save. To prevent only cross-provider fallback, clear the backup checkbox. A changed routing choice invalidates leased routing work and preserves unrelated work. Setting the installation default to `off` affects inherited choices only. Disable explicit selections separately. Completed effects and existing review receipts remain intact.
