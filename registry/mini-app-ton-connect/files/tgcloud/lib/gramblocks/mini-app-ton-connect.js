/**
 * Server-side TON Connect account binding helpers.
 *
 * Stores an association between a Telegram user and a wallet address without
 * conflating the two identities. No private keys, mnemonics, or transaction
 * construction.
 */

/**
 * @param {unknown} address
 * @returns {boolean}
 */
export function isLikelyTonAddress(address) {
  if (typeof address !== "string") return false;
  if (/^(EQ|UQ)[A-Za-z0-9_-]{46}$/.test(address)) return true;
  if (/^-?\d+:[a-fA-F0-9]{64}$/.test(address)) return true;
  return false;
}

/**
 * Refuse payloads that try to equate wallet and Telegram identities.
 *
 * @param {object} options
 * @param {number} options.telegramUserId
 * @param {string} options.walletAddress
 * @param {new (message: string, parameters?: object) => Error} options.EndpointError
 */
export function assertDistinctIdentities(options) {
  const { telegramUserId, walletAddress, EndpointError } = options || {};
  if (typeof EndpointError !== "function") {
    throw new Error("assertDistinctIdentities requires EndpointError");
  }
  if (!Number.isInteger(telegramUserId) || telegramUserId <= 0) {
    throw new EndpointError("Invalid telegramUserId", {
      code: "INVALID_TELEGRAM_USER",
    });
  }
  if (!isLikelyTonAddress(walletAddress)) {
    throw new EndpointError("Invalid TON wallet address", {
      code: "INVALID_WALLET",
    });
  }
  if (String(telegramUserId) === String(walletAddress)) {
    throw new EndpointError("Wallet address must not equal telegramUserId", {
      code: "IDENTITY_COLLISION",
    });
  }
}

/**
 * Normalize a bind-wallet request using the authenticated actor id only.
 *
 * @param {object} options
 * @param {number} options.actorId ctx.initData.user.id
 * @param {object} options.input Client payload
 * @param {new (message: string, parameters?: object) => Error} options.EndpointError
 * @returns {{ telegramUserId: number, walletAddress: string, network: string | null }}
 */
export function bindWalletAccount(options) {
  const { actorId, input, EndpointError } = options || {};
  if (typeof EndpointError !== "function") {
    throw new Error("bindWalletAccount requires EndpointError");
  }
  if (!Number.isInteger(actorId) || actorId <= 0) {
    throw new EndpointError("Invalid actor", { code: "INVALID_ACTOR" });
  }
  if (!input || typeof input !== "object") {
    throw new EndpointError("input must be an object", { code: "BAD_INPUT" });
  }
  if (
    input.telegramUserId !== undefined &&
    input.telegramUserId !== actorId
  ) {
    throw new EndpointError("telegramUserId is assigned from initData only", {
      code: "USER_CLAIM_REJECTED",
      claimed: input.telegramUserId,
      actorId,
    });
  }

  const walletAddress = input.walletAddress;
  const network =
    typeof input.network === "string"
      ? input.network
      : typeof input.chain === "string"
        ? input.chain
        : null;

  assertDistinctIdentities({
    telegramUserId: actorId,
    walletAddress,
    EndpointError,
  });

  return {
    telegramUserId: actorId,
    walletAddress: /** @type {string} */ (walletAddress),
    network,
  };
}
