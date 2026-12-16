export const SIMULATION_OFF_MESSAGE = "This service isn't available yet.";

/**
 * Whether flows that move wallet money without a real payment behind them
 * (USSD, cash agent, remittance) are allowed. Off unless
 * NF_SIMULATE_MONEY=true, and always off with a live Paystack key so demo
 * money can't mix with real money.
 */
export function isSimulatedMoneyEnabled(): boolean {
  const hasLiveKey = process.env.PAYSTACK_SECRET_KEY?.startsWith("sk_live_") ?? false;
  return process.env.NF_SIMULATE_MONEY === "true" && !hasLiveKey;
}
