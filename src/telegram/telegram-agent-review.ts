import { BadRequestException, ConflictException } from "@nestjs/common";
import { InlineKeyboard } from "grammy";
import type { Scope } from "../employees/employee-access";
import type { AgentLink } from "../employees/employee-channels";
import type { EmployeesService } from "../employees/employees.service";
import { stoppedRuns } from "../employees/employee-runs";
import { validateAnswers } from "../employees/employee-interactions";
import { historyText } from "../sessions/session-history";
import { record } from "./telegram-rendering";

type Snapshot = Awaited<ReturnType<EmployeesService["snapshot"]>>;
type Work = NonNullable<Snapshot["runs"]>[number]["work"][number];
type Interaction = Work["interactions"][number];
type Question = Pick<NonNullable<Work["question"]>, "question" | "options">;
export type AgentReview = {
  kind: "work" | "interaction";
  id: string;
  revision: number;
  // Work fence or delegated Session interaction version, as originally shown.
  version: number;
};
type Pending = {
  review: AgentReview;
  work: Work;
  interaction?: Interaction;
};

// Use only the authorized inbox projection. It hides removed sources and
// Session requests the owner can no longer manage.
function pending(snapshot: Snapshot): Pending[] {
  const items: Pending[] = [];
  const employee = snapshot.employee;
  if (!employee || employee.paused) return items;
  for (const run of snapshot.runs ?? []) {
    if (
      run.policyRevision !== employee.revision ||
      stoppedRuns.includes(run.status) ||
      run.status === "paused" ||
      run.status === "stale"
    )
      continue;
    const { revision } = run;
    for (const work of run.work) {
      if (work.state === "review")
        items.push({
          work,
          review: { kind: "work", id: work.id, revision, version: work.fence },
        });
      if (
        work.kind !== "session" ||
        !["queued", "working"].includes(work.state)
      )
        continue;
      for (const interaction of work.interactions) {
        if (
          interaction.state !== "pending" ||
          !(interaction.expiresAt > new Date()) ||
          !["question", "command", "file", "mcp"].includes(interaction.kind)
        )
          continue;
        items.push({
          work,
          interaction,
          review: {
            kind: "interaction",
            id: interaction.id,
            revision,
            version: interaction.version,
          },
        });
      }
    }
  }
  return items;
}

export function agentReviews(snapshot: Snapshot): AgentReview[] {
  return pending(snapshot).map(({ review }) => review);
}

function current(snapshot: Snapshot, expected: AgentReview) {
  const item = pending(snapshot).find(
    ({ review }) =>
      review.id === expected.id &&
      review.kind === expected.kind &&
      review.version === expected.version &&
      review.revision === expected.revision,
  );
  if (!item)
    throw new ConflictException(
      "This request has expired or changed. Check /pending.",
    );
  return item;
}

function sessionDetails(work: Work) {
  const t = record(work.target);
  return [
    [t.plugin, t.providerId, t.model, t.reasoningEffort]
      .filter(Boolean)
      .join(" · "),
    [t.permissionMode, t.sandbox].filter(Boolean).join(" · "),
    t.taskId === "new"
      ? "Creates a task visible to project members with this title and assignment."
      : t.taskId && "Task · " + t.taskId,
    t.jobId && "Project folder · " + t.jobId,
    Array.isArray(t.inputRevisionIds) &&
      t.inputRevisionIds.length &&
      "Project file revisions · " + t.inputRevisionIds.join(", "),
    Array.isArray(t.attachmentIds) &&
      t.attachmentIds.length &&
      "Private uploads · " + t.attachmentIds.join(", "),
  ]
    .filter(Boolean)
    .join("\n");
}

// Recompute eligibility on callback as well as on display. Button data is
// untrusted and cannot make an incomplete or redacted disclosure approvable.
function approval({ work, interaction }: Pending) {
  let label: string;
  let details: string;
  if (interaction) {
    if (!interaction.summary?.trim() || interaction.summary.length > 3000)
      return;
    label = "Approve once";
    details = [sessionDetails(work), interaction.summary]
      .filter(Boolean)
      .join("\n\n");
  } else {
    if (!work.digest || !work.result?.trim()) return;
    switch (work.kind) {
      case "plugin":
        label = "Approve plugin call once";
        details = work.result;
        break;
      case "task":
        label = "Create task";
        details =
          "Visible to project members" +
          (work.destination ? " · " + work.destination : "") +
          "\n\n" +
          work.result;
        break;
      case "design_review":
        if (!work.designUrl) return;
        label = "Approve design";
        details = work.designUrl + "\n\n" + work.result;
        break;
      case "schedule":
        label = "Enable schedule";
        details = work.result;
        break;
      case "session": {
        // The private app review displays the exact protected path list.
        // A generic Telegram launch button cannot authorize those deletions.
        if (!work.target || record(work.target).deletePaths) return;
        // An assignment instruction can contain any text, including the
        // worker's checkpoint marker. Only linked Sessions have output.
        const checkpoint = !!work.href;
        if (checkpoint !== (work.result === "VERIFY_SESSION_CHECKPOINT"))
          return;
        const save = checkpoint && record(work.target).plugin;
        label = save
          ? "Save export"
          : checkpoint
            ? "Accept output"
            : "Start Session";
        details =
          sessionDetails(work) +
          "\n\n" +
          (save
            ? "Save the verified export in the assigned project folder."
            : checkpoint
              ? "Record the Session checkpoint. This does not verify correctness."
              : work.result);
        break;
      }
      default:
        return;
    }
  }
  const body = work.title + "\n" + details;
  if (
    historyText(body) !== body ||
    /\[REDACTED|\[TRUNCATED\]|[\u202a-\u202e\u2066-\u2069]/iu.test(body)
  )
    return;
  return { label, body };
}

function questionText(q: Question) {
  return [
    q.question,
    ...q.options.map(
      ({ label, description }, i) =>
        `#${i + 1} · ${label}` + (description ? " — " + description : ""),
    ),
  ].join("\n");
}

export function renderAgentReview(
  snapshot: Snapshot,
  review: AgentReview,
  token: string,
) {
  const item = current(snapshot, review);
  const { work, interaction } = item;
  const kind = interaction?.kind ?? work.kind;
  const keyboard = new InlineKeyboard();
  const button = (label: string, action: string) => {
    if (keyboard.inline_keyboard[0]?.length) keyboard.row();
    keyboard.text(label, `ar:${token}:${action}`);
  };
  const lines: string[] = [];
  if (interaction)
    lines.push("Session · expires " + interaction.expiresAt.toISOString());
  if (kind === "question") {
    const questions =
      interaction?.questions ?? (work.question ? [work.question] : []);
    if (!questions.length) throw new ConflictException("Question unavailable.");
    if (questions.length === 1) {
      const q = questions[0]!;
      lines.push(questionText(q));
      q.options.forEach(({ label }, i) => {
        const short = Array.from(historyText(label).replace(/\s+/gu, " "))
          .slice(0, 48)
          .join("");
        button(`${i + 1}. ${short}`, "o" + (i + 1));
      });
      lines.push(
        interaction && q.options.length
          ? "Choose an option or reply with its number."
          : "Reply to this message with your answer.",
      );
    } else {
      lines.push(
        ...questions.map((q, i) => `Q${i + 1} · ${questionText(q)}`),
        "Reply with one answer per line in order. Use the option number for fixed choices.",
      );
    }
    if (!interaction) button("Decline", "deny");
  } else {
    const proposal = approval(item);
    lines.push(interaction ? `Session ${kind} approval` : "Approval requested");
    if (proposal) {
      lines.push(proposal.body);
      button(proposal.label, "approve");
    } else {
      lines.push(
        "Open ProboxAI to review the full request. You can decline here.",
      );
    }
    button("Decline", "deny");
  }
  return { text: historyText(lines.join("\n\n")), keyboard };
}

type Response = { action: string } | { text: string };

function answerText(input: Response, options: number) {
  if ("action" in input) {
    const choice = /^o([1-8])$/.exec(input.action);
    if (!choice || Number(choice[1]) > options)
      throw new BadRequestException("Choose a displayed option.");
    return "#" + choice[1];
  }
  const text = input.text.trim();
  if (!text || text.includes("\0"))
    throw new BadRequestException("An answer is required.");
  return text;
}

export async function answerAgentReview(
  employees: EmployeesService,
  actor: Scope,
  projectId: string,
  snapshot: Snapshot,
  review: AgentReview,
  input: Response,
  telegram?: AgentLink,
): Promise<string> {
  const channel: [AgentLink?] = telegram ? [telegram] : [];
  const item = current(snapshot, review);
  const { work, interaction } = item;
  const expectedRevision = review.revision;
  const question = (interaction?.kind ?? work.kind) === "question";
  const action = "action" in input ? input.action : null;
  if (!question || (action === "deny" && !interaction)) {
    if (action !== "deny" && !(action === "approve" && approval(item)))
      throw new BadRequestException(
        "Use the buttons on this approval request.",
      );
    if (interaction) {
      await employees.answerChild(
        actor,
        projectId,
        review.id,
        {
          expectedRevision,
          expectedVersion: review.version,
          decision: action === "approve" ? "accept" : "decline",
        },
        ...channel,
      );
    } else {
      await employees.decide(
        actor,
        projectId,
        review.id,
        {
          expectedRevision,
          expectedFence: review.version,
          decision: action,
        },
        ...channel,
      );
    }
    return action === "approve" ? "Approval recorded." : "Request declined.";
  }
  if (interaction) {
    const qs = interaction.questions;
    const text = answerText(input, qs.length === 1 ? qs[0]!.options.length : 0);
    const lines = qs.length === 1 ? [text] : text.split(/\r?\n/);
    if (!qs.length || qs.length !== lines.length)
      throw new BadRequestException("Reply with one answer per line in order.");
    const answers = Object.fromEntries(
      qs.map((q, i) => {
        const value = lines[i]!.trim();
        return [
          q.id,
          q.options.length && /^\d+$/.test(value) ? "#" + value : value,
        ];
      }),
    );
    await employees.answerChild(
      actor,
      projectId,
      review.id,
      {
        expectedRevision,
        expectedVersion: review.version,
        answers: validateAnswers(qs, answers),
      },
      ...channel,
    );
  } else {
    if (!work.question) throw new ConflictException("Question unavailable.");
    const options = work.question.options.length;
    const answer = answerText(input, options);
    if (answer.length > 3000)
      throw new BadRequestException("Use at most 3000 characters.");
    const option = Number(/^#?([1-5])$/.exec(answer)?.[1]);
    await employees.decide(
      actor,
      projectId,
      review.id,
      {
        expectedRevision,
        expectedFence: review.version,
        decision: "answer",
        ...(option <= options ? { option } : { answer }),
      },
      ...channel,
    );
  }
  return "Answer recorded.";
}
