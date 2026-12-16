"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { readDb } from "@/lib/db";
import { getSessionUserId } from "@/lib/auth";
import { runLedger, transferP2p } from "@/lib/ledger";
import type { FormState } from "@/lib/actions/state";

const FLAT_FEE_NGN = 50;
const FEE_THRESHOLD_NGN = 5000;

const paySchema = z.object({
  recipientPhone: z
    .string()
    .trim()
    .regex(/^0[789][01]\d{8}$/, "Enter a valid Nigerian phone number"),
  amount: z.coerce
    .number()
    .int("Enter a whole naira amount")
    .positive("Enter an amount above ₦0")
    .max(2_000_000, "Amount too large"),
  note: z.string().trim().max(140).optional(),
});

export async function sendPayAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  const parsed = paySchema.safeParse({
    recipientPhone: formData.get("recipientPhone"),
    amount: formData.get("amount"),
    note: formData.get("note") ?? undefined,
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { recipientPhone, amount, note } = parsed.data;
  const db = await readDb();

  const sender = db.users.find((u) => u.id === userId);
  if (!sender) return { error: "Sender not found" };
  if (sender.phone === recipientPhone) return { error: "You can't send money to yourself" };

  const recipient = db.users.find((u) => u.phone === recipientPhone);
  if (!recipient) {
    return { error: "No NairaFlow user found with that phone number" };
  }

  const fee = amount > FEE_THRESHOLD_NGN ? FLAT_FEE_NGN : 0;

  const result = await runLedger((tx) =>
    transferP2p(tx, { sender, recipient, amountNgn: amount, feeNgn: fee, note })
  );
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/pay");
  // TODO(notifications): wire to email/SMS provider here — notify both the
  // sender and recipient of the completed transfer once a real provider is
  // integrated.
  return { success: `₦${amount.toLocaleString()} sent to ${recipient.fullName}` };
}
