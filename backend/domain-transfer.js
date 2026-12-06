import { requireAdmin } from "./access.js";
import { invalid, transaction } from "./domain-db.js";
import {
  auditEvent,
  checkVersion,
  machineRow,
  patchRow,
  requireObject,
  validOwner,
} from "./domain-common.js";
import { mappedItem } from "./domain-dictionaries.js";
import { assertNoUnsettledOrder } from "./renewal-orders.js";

export async function transferMachine(actor, id, input) {
  requireAdmin(actor);
  return transaction(async (db) => {
    const machine = await machineRow(db, actor, id);
    checkVersion(machine, input.version);
    const ownerId = await validOwner(db, input.ownerId);
    if (ownerId === machine.ownerId) invalid("请选择一位不同的接收人");
    const categoryId = await mappedItem(
      db,
      actor,
      "categories",
      machine.categoryId,
      ownerId,
      input.categoryId,
    );
    const typeMap = requireObject(input.typeMap ?? {});
    const [[claudeType]] = await db.execute(
      "SELECT id FROM account_types WHERE systemKey='claude'",
    );
    const [accounts] = await db.execute(
      "SELECT id,typeId,expiresOn,billingCycle,autoRenew FROM machine_accounts WHERE machineId=? ORDER BY typeId,id FOR UPDATE",
      [id],
    );
    const mapped = new Map();
    for (const account of accounts) {
      if (!mapped.has(account.typeId)) {
        mapped.set(
          account.typeId,
          await mappedItem(
            db,
            actor,
            "accountTypes",
            account.typeId,
            ownerId,
            typeMap[account.typeId],
          ),
        );
      }
      const typeId = mapped.get(account.typeId);
      const data = { typeId };
      const changes = { typeId: [account.typeId, typeId] };
      if (
        typeId !== account.typeId &&
        [typeId, account.typeId].includes(claudeType?.id)
      ) {
        await assertNoUnsettledOrder(db, account.id);
        const toClaude = typeId === claudeType.id;
        data.billingCycle = toClaude ? "monthly" : null;
        data.billingAnchorOn = toClaude ? account.expiresOn : null;
        data.autoRenew = false;
        data.autoRenewRevision = null;
        data.subscriptionRef = null;
        data.productCode = null;
        data.renewalAmount = null;
        data.renewalCurrency = null;
        changes.billingCycle = [account.billingCycle, data.billingCycle];
        if (account.autoRenew) changes.autoRenew = [true, false];
      }
      // All open account forms become stale on a handover, including administrator forms.
      await patchRow(db, "machine_accounts", account.id, data);
      if (typeId !== account.typeId)
        await auditEvent(
          db,
          actor,
          machine,
          "account.updated",
          changes,
          "account",
          account.id,
        );
    }
    await patchRow(db, "machines", id, { ownerId, categoryId });
    await db.execute(
      "UPDATE leases SET version=version+1 WHERE machineId=? AND returnedAt IS NULL",
      [id],
    );
    await auditEvent(
      db,
      actor,
      { ...machine, ownerId },
      "machine.transferred",
      {
        ownerId: [machine.ownerId, ownerId],
        ...(categoryId !== machine.categoryId && {
          categoryId: [machine.categoryId, categoryId],
        }),
      },
    );
    return { id, ownerId, categoryId, version: machine.version + 1 };
  });
}
