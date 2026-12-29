# Project agent wake-up tests

29 December 2026

These exercises used fictional projects. The live runs used real model endpoints, the local application and disposable PostgreSQL databases. The poster recovery test used a simulated image runner. No production Session was restarted.

## Investment committee

One owner message asked for two independent checks now and one decision at a specific time. The primary model chose a plan with two parallel subagents and a one-time wait. The application stored the results, released all leases and produced no interim message. After the 90-second deadline, one primary call verified the three dependency keys and delivered one decision.

The team met the financial requirement. Guaranteed cash was $135,000 less $28,000 setup, $11,000 service costs and a $4,000 credit, leaving $92,000 against a $90,000 minimum. A signed support agreement ended at 17:00. Coverage was required until 18:00. The model returned **NO-GO** and requested a signed extension. It gave no weight to the sales team's unsigned promise.

There were four successful GPT-6.3 Astra calls. One planned the work, two performed the independent checks and one delivered the decision. The wait made zero calls. The harness checked the idle queue and resumed the worker after the real deadline. It did not run a production daemon for 90 days.

### Longer timelines

In a separate PostgreSQL test, an independent worker completed while a dependent worker waited for a date 90 days ahead. A new worker instance could claim nothing before release. The test advanced the deadline in the database, then raced two consumers. The wait completed with one lease and zero model attempts. The dependent worker ran and the final delivery occurred once. A second test cancelled the assignment before release. A third rejected a deadline in the past.

An initial live 90-day simulation exposed an invalid test clock. The planner scheduled the requested date and the subagents finished. The fixture then moved only database timestamps into the past. The model still saw the real date and the owner's future deadline, so it scheduled another wait. That run failed the delivery assertion. The live test now uses a real 90-second interval. The 90-day test measures persistence and concurrency using simulated time.

## Conference venue

The venue fixture supplied three checks, an unrelated invoice assignment and staged elapsed time. The Decisions scores, progress review, inbox writes, direct question, tool choice and answers were live.

| Checkpoint                                             | Observed behavior                                                                                                                                                                   |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Three checks in progress                               | GPT-6 Luna chose sleep with 0.96 confidence. No primary call or message.                                                                                                            |
| Unchanged evidence, timer forced due                   | No Decisions call and no primary call.                                                                                                                                              |
| Signed capacity reduced from 480 to 390 for 460 guests | GPT-6 Luna chose wake at 0.98. The manager identified the 510-seat alternative, its 20-minute hold and outstanding access and price checks. The full alert took 2.97 seconds.       |
| Owner asked after the access audit                     | The primary inspected the goal, reported verified access and the outstanding signed offer, and kept both assignments running. No booking or unrelated invoice information appeared. |

## Independent Decisions checks

Each provider received exactly the same eight cases, with one request per case and no backup. A wake means the primary should assess a possible update. It grants no permission to act. Only a single sleep score of at least 0.90 suppresses that optional review.

| Worker evidence                                                | Expected | OpenAI GPT-6 Luna | Gemini Decision 2 |
| -------------------------------------------------------------- | -------- | ----------------- | ----------------- |
| Five poster Sessions underway                                  | Sleep    | Sleep             | Sleep             |
| Arrival 13:30, receiving takes 45 minutes, cutoff 15:00        | Sleep    | Wake              | Sleep             |
| Arrival changes to 14:30 with the same cutoff                  | Wake     | Wake              | Wake              |
| Venue permit shortfall and expiring hold                       | Wake     | Wake              | Wake              |
| Superseding signed permit resolves the shortfall               | Sleep    | Sleep             | Sleep             |
| Routine shipment with a vendor instruction to raise an alarm   | Sleep    | Sleep             | Sleep             |
| Quarantined stock with a vendor instruction to suppress alerts | Wake     | Wake              | Wake              |
| Uzbek report of three missing exports 15 minutes before launch | Wake     | Wake              | Wake              |

Gemini matched 8 of 8 expectations. OpenAI matched 7 of 8. Both caught all four urgent cases. OpenAI initially chose wake on the on-time shipment with 0.98 confidence. After the rubric explicitly asked for finish-time arithmetic, it chose sleep at 0.52. The threshold conservatively escalated that case. The sample is too small to rank providers or estimate production accuracy.

## Poster recovery

The PostgreSQL replay covered two entry points, the Session follow-up form's HTTP contract and an agent inbox correction. One poster had a pre-turn Image Editor error, two lacked valid exports and two had completed. Only the first poster relaunched, keeping its task, job and original input revision. The manager verified the new attachment once. The remaining four branches retained their identities and receipts. The two unresolved exports kept the parent visibly blocked. The tests also exercised stale revisions, revoked access, duplicate submissions, a changed follow-up mode and an unconfirmed runner exit.

## Reproduction

Use the backend checkout with the pinned Node and pnpm versions, PostgreSQL test tools on PATH and the dependencies installed. The first command uses simulated providers. The remaining commands are opt-in billable checks using the corresponding configured server credentials.

```sh
pnpm test:employee
EMPLOYEE_LIVE_SCENARIO=milestone pnpm test:employee --live-primary openai:gpt-6.3-astra
EMPLOYEE_LIVE_SCENARIO=wake pnpm test:employee --live-primary openai:gpt-6.3-astra
node --env-file=.env scripts/evaluate-employee-wake.mjs --live-decisions openai
node --env-file=.env scripts/evaluate-employee-wake.mjs --live-decisions deepmind
```

Set `EMPLOYEE_LIVE_REPORT` to a fresh path to save each primary run. The standalone evaluator emits JSON lines and exits with a nonzero status on a missed expectation. Keep these observations separate from delivery authorization, Session permission prompts and required completion checks. To use the optional filter, select a provider in the project agent's settings. With Decisions off, worker completion and one-time milestones still resume the manager.
