"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { readDb } from "@/lib/db";
import { getSessionUserId } from "@/lib/auth";
import {
  assertNotDuplicate,
  creditWallet,
  lockWallets,
  recordTransaction,
  runLedger,
} from "@/lib/ledger";
import { isSimulatedMoneyEnabled, SIMULATION_OFF_MESSAGE } from "@/lib/simulation";
import type { FormState } from "@/lib/actions/state";
import { CORRIDORS, NAIRAFLOW_FX_FEE_PCT, type Corridor } from "@/lib/fx";
import { verifyQuote } from "@/lib/fx-quote";

export async function sendRemitAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  // The sender isn't charged yet, so this would credit money nobody paid.
  if (!isSimulatedMoneyEnabled()) return { error: SIMULATION_OFF_MESSAGE };

  const parsed = z
    .object({
      corridor: z.enum(["GBP", "USD", "EUR", "CAD"]),
      sourceAmount: z.coerce.number().positive("Enter an amount above 0").max(50_000, "Amount too large"),
      quoteToken: z.string().min(1, "Quote expired, refresh and try again"),
      recipientPhone: z
        .string()
        .trim()
        .regex(/^0[789][01]\d{8}$/, "Enter a valid Nigerian phone number"),
    })
    .safeParse({
      corridor: formData.get("corridor"),
      sourceAmount: formData.get("sourceAmount"),
      quoteToken: formData.get("quoteToken") ?? "",
      recipientPhone: formData.get("recipientPhone"),
    });

  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { corridor, sourceAmount, quoteToken, recipientPhone } = parsed.data;
  const corridorMeta = CORRIDORS.find((c) => c.code === (corridor as Corridor));
  if (!corridorMeta) return { error: "Unsupported corridor" };
  const lockedRate = await verifyQuote(quoteToken, corridor);
  if (lockedRate === null) return { error: "Quote expired, refresh and try again" };

  const db = await readDb();
  const sender = db.users.find((u) => u.id === userId);
  if (!sender) return { error: "Sender not found" };

  const grossNgn = sourceAmount * lockedRate;
  const feeNgn = Math.round(grossNgn * (NAIRAFLOW_FX_FEE_PCT / 100));
  const netNgn = Math.round(grossNgn - feeNgn);

  const recipient = db.users.find((u) => u.phone === recipientPhone);

  const result = await runLedger(async (tx) => {
    await lockWallets(tx, recipient ? [userId, recipient.id] : [userId]);
    await assertNotDuplicate(tx, userId, "remit_send", netNgn);

    if (recipient) {
      await creditWallet(tx, recipient.id, netNgn);
      await recordTransaction(tx, {
        userId: recipient.id,
        type: "remit_receive",
        amountNgn: netNgn,
        feeNgn,
        fxRate: lockedRate,
        sourceCurrency: corridor,
        sourceAmount,
        counterpartyName: sender.fullName,
        counterpartyPhone: sender.phone,
        method: `${corridorMeta.country} → Nigeria`,
        status: "completed",
      });
    }

    await recordTransaction(tx, {
      userId,
      type: "remit_send",
      amountNgn: netNgn,
      feeNgn,
      fxRate: lockedRate,
      sourceCurrency: corridor,
      sourceAmount,
      counterpartyPhone: recipientPhone,
      counterpartyName: recipient?.fullName ?? "Pending pickup",
      method: `${corridorMeta.country} → Nigeria`,
      status: recipient ? "completed" : "pending",
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/remit");

  // TODO(notifications): wire to email/SMS provider here — alert the
  // recipient (or prompt them to sign up) once a real provider is
  // integrated.
  return recipient
    ? { success: `₦${netNgn.toLocaleString()} delivered to ${recipient.fullName} at a locked rate of ${lockedRate}` }
    : {
        success: `Transfer locked at rate ${lockedRate}. ₦${netNgn.toLocaleString()} will be credited once ${recipientPhone} joins NairaFlow.`,
      };
}
