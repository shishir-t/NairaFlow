"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { readDb } from "@/lib/db";
import { getSessionUserId } from "@/lib/auth";
import {
  assertNotDuplicate,
  creditWallet,
  debitWallet,
  lockWallets,
  recordTransaction,
  runLedger,
} from "@/lib/ledger";
import { isSimulatedMoneyEnabled, SIMULATION_OFF_MESSAGE } from "@/lib/simulation";
import type { FormState } from "@/lib/actions/state";

const AGENT_COMMISSION_PCT = 0.5;

const cashSchema = z.object({
  agentId: z.string().min(1, "Select an agent"),
  direction: z.enum(["cash_in", "cash_out"]),
  amount: z.coerce
    .number()
    .int("Enter a whole naira amount")
    .positive("Enter an amount above ₦0")
    .max(2_000_000, "Amount too large"),
});

export async function agentCashAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  // No agent confirms either direction yet, so neither can move real money.
  if (!isSimulatedMoneyEnabled()) return { error: SIMULATION_OFF_MESSAGE };

  const parsed = cashSchema.safeParse({
    agentId: formData.get("agentId"),
    direction: formData.get("direction"),
    amount: formData.get("amount"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { agentId, direction, amount } = parsed.data;
  const db = await readDb();
  const agent = db.agents.find((a) => a.id === agentId);
  if (!agent) return { error: "Agent not found" };

  const commission = Math.round(amount * (AGENT_COMMISSION_PCT / 100));
  const txnType = direction === "cash_out" ? "agent_cash_out" : "agent_cash_in";

  const result = await runLedger(async (tx) => {
    await lockWallets(tx, [userId]);
    await assertNotDuplicate(tx, userId, txnType, amount);
    if (direction === "cash_out") {
      await debitWallet(tx, userId, amount + commission);
    } else {
      await creditWallet(tx, userId, amount);
    }
    await recordTransaction(tx, {
      userId,
      type: txnType,
      amountNgn: amount,
      feeNgn: commission,
      counterpartyName: agent.name,
      method: `${agent.area}, ${agent.city}`,
      status: "completed",
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/agents");

  // TODO(notifications): wire to email/SMS provider here — send a
  // cash-in/cash-out receipt once a real provider is integrated.
  return {
    success:
      direction === "cash_out"
        ? `₦${amount.toLocaleString()} cash-out requested at ${agent.name}`
        : `₦${amount.toLocaleString()} cash-in confirmed via ${agent.name}`,
  };
}
