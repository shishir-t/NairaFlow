"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { genId } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import {
  assertNotDuplicate,
  creditWallet,
  lockWallets,
  recordTransaction,
  runLedger,
} from "@/lib/ledger";
import { initializeTransaction } from "@/lib/paystack";
import { isSimulatedMoneyEnabled, SIMULATION_OFF_MESSAGE } from "@/lib/simulation";
import type { FormState } from "@/lib/actions/state";

const fundSchema = z.object({
  method: z.enum(["bank_transfer", "ussd", "cash_agent"]),
  amount: z.coerce
    .number()
    .int("Enter a whole naira amount")
    .positive("Enter an amount above ₦0")
    .max(5_000_000, "Amount too large"),
});

const methodLabels: Record<string, string> = {
  bank_transfer: "Bank Transfer",
  ussd: "USSD (*347#)",
  cash_agent: "Cash Agent",
};

export async function fundWalletAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!user) return { error: "You must be signed in" };

  const parsed = fundSchema.safeParse({
    method: formData.get("method"),
    amount: formData.get("amount"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { method, amount } = parsed.data;

  if (method === "bank_transfer") {
    // Real money path: hand off to Paystack instead of crediting directly.
    // The wallet is only credited once the `charge.success` webhook fires
    // (see src/app/api/paystack/webhook/route.ts) and verifies the payment.
    const check = await runLedger((tx) => assertNotDuplicate(tx, user.id, "fund", amount));
    if (check.error) return { error: check.error };

    const init = await initializeTransaction({
      email: user.email,
      amountNgn: amount,
      reference: genId("ps"),
    });
    if ("error" in init) return { error: init.error };

    const pending = await runLedger((tx) =>
      recordTransaction(tx, {
        userId: user.id,
        type: "fund",
        amountNgn: amount,
        method: methodLabels[method],
        status: "pending",
        paystackReference: init.reference,
      })
    );
    if (pending.error) return { error: pending.error };

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/wallet");

    return { redirectUrl: init.authorizationUrl };
  }

  if (!isSimulatedMoneyEnabled()) return { error: SIMULATION_OFF_MESSAGE };

  const result = await runLedger(async (tx) => {
    await lockWallets(tx, [user.id]);
    await assertNotDuplicate(tx, user.id, "fund", amount);
    await creditWallet(tx, user.id, amount);
    await recordTransaction(tx, {
      userId: user.id,
      type: "fund",
      amountNgn: amount,
      method: methodLabels[method],
      status: "completed",
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/wallet");
  // TODO(notifications): wire to email/SMS provider here — send a funding
  // confirmation to the user once a real provider is integrated.
  return { success: `₦${amount.toLocaleString()} added via ${methodLabels[method]}` };
}
