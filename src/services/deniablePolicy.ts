export interface DeniableDmPolicyInput {
  supportsDeniableDm: boolean;
  isDirect1to1Dm: boolean;
  hasActiveDmRatchet: boolean;
}

/**
 * `deniable_dm_v1` may only omit the hybrid `sender_sig` when the server
 * advertises support, the conversation is a direct 1:1 DM, AND an active
 * SPQR Double Ratchet session is bound for that channel.
 */
export function computeShouldSendDeniableDm(input: DeniableDmPolicyInput): boolean {
  return Boolean(
    input.supportsDeniableDm && input.isDirect1to1Dm && input.hasActiveDmRatchet,
  );
}
