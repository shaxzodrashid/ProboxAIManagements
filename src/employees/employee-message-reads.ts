import { ConflictException } from "@nestjs/common";
import type { EmployeeMessage } from "@prisma/client";
import type { Tx } from "./employee-access";

type Revision = Pick<
  EmployeeMessage,
  "id" | "editRevision" | "reactionRevision" | "reaction" | "resultWorkId"
>;

export class ConversationChanged extends ConflictException {
  constructor() {
    super("SOURCE_CHANGED");
  }
}

// Private, turn-local read set. Never put revisions in model input, use
// reactions as authority, or make past conversation depend on future feedback.
export class MessageReads {
  private readonly seen = new Map<string, Revision>();
  record(row: Revision) {
    const prior = this.seen.get(row.id);
    if (prior && !same(prior, row)) throw new ConversationChanged();
    const { id, editRevision, reactionRevision, reaction, resultWorkId } = row;
    this.seen.set(id, {
      id,
      editRevision,
      reactionRevision,
      reaction,
      resultWorkId,
    });
  }
  async verify(tx: Tx, employeeId: string) {
    if (!this.seen.size) return;
    const ids = [...this.seen.keys()];
    const rows = await tx.$queryRaw<
      Revision[]
    >`SELECT m.id, m."editRevision", m."reactionRevision", m.reaction, m."resultWorkId"
      FROM "EmployeeMessage" m JOIN "EmployeeTopic" t ON t.id=m."topicId"
      WHERE t."employeeId"=${employeeId} AND m.id=ANY(${ids}::text[]) ORDER BY m.id FOR SHARE OF m`;
    if (rows.length !== ids.length)
      throw new ConflictException("SOURCE_CHANGED");
    if (rows.some((row) => !same(this.seen.get(row.id)!, row)))
      throw new ConversationChanged();
  }
}

function same(prior: Revision, now: Revision) {
  return (
    prior.editRevision === now.editRevision &&
    prior.reactionRevision === now.reactionRevision &&
    prior.reaction === now.reaction &&
    prior.resultWorkId === now.resultWorkId
  );
}
