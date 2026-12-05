/**
 * TON Connect session bridge for Mini Apps.
 *
 * The connector is dependency-injected so Telegram Serverless Mini Apps never
 * bundle TON Connect as a hard runtime import. Wallet accounts are never
 * equated with Telegram users. No private keys, no automatic transactions,
 * and no digital-goods payment helpers live here.
 */

/**
 * @typedef {object} TonConnectAccount
 * @property {string} [address]
 * @property {string} [chain]
 * @property {string} [publicKey]
 * @property {string} [walletStateInit]
 */

/**
 * @typedef {object} TonConnectConnector
 * @property {TonConnectAccount | null | undefined} [account]
 * @property {string | null | undefined} [wallet]
 * @property {() => Promise<TonConnectAccount | null | void>} [connect]
 * @property {() => Promise<void>} [disconnect]
 * @property {(listener: (account: TonConnectAccount | null) => void) => (() => void) | void} [onStatusChange]
 */

/**
 * @typedef {object} TonConnectSession
 * @property {number} telegramUserId
 * @property {string | null} walletAddress
 * @property {string | null} network
 * @property {string | null} chain
 * @property {boolean} connected
 */

/**
 * @param {unknown} address
 * @returns {boolean}
 */
export function isLikelyTonAddress(address) {
  if (typeof address !== "string") return false;
  // Friendly (EQ/UQ…) or raw workchain:hex — structural check only.
  if (/^(EQ|UQ)[A-Za-z0-9_-]{46}$/.test(address)) return true;
  if (/^-?\d+:[a-fA-F0-9]{64}$/.test(address)) return true;
  return false;
}

/**
 * @param {number} telegramUserId
 * @param {TonConnectAccount | null | undefined} account
 * @returns {TonConnectSession}
 */
export function sessionFromAccount(telegramUserId, account) {
  if (!Number.isInteger(telegramUserId) || telegramUserId <= 0) {
    throw new Error("telegramUserId must be a positive integer");
  }
  const walletAddress =
    account && typeof account.address === "string" ? account.address : null;
  const chain =
    account && typeof account.chain === "string" ? account.chain : null;
  return {
    telegramUserId,
    walletAddress,
    network: chain,
    chain,
    connected: Boolean(walletAddress),
  };
}

/**
 * @param {object} options
 * @param {TonConnectConnector} options.connector Injected TON Connect connector/UI
 * @param {number} options.telegramUserId Authenticated Telegram user id (from initData)
 * @returns {{
 *   getSession: () => TonConnectSession,
 *   connect: () => Promise<TonConnectSession>,
 *   disconnect: () => Promise<TonConnectSession>,
 *   subscribe: (listener: (session: TonConnectSession) => void) => () => void,
 * }}
 */
export function createTonConnectBridge(options) {
  const { connector, telegramUserId } = options || {};
  if (!connector || typeof connector !== "object") {
    throw new Error("createTonConnectBridge requires an injected connector");
  }
  if (!Number.isInteger(telegramUserId) || telegramUserId <= 0) {
    throw new Error("createTonConnectBridge requires telegramUserId");
  }

  const getSession = () =>
    sessionFromAccount(telegramUserId, connector.account || null);

  return {
    getSession,

    async connect() {
      if (typeof connector.connect !== "function") {
        throw new Error("connector.connect is not available");
      }
      const account = await connector.connect();
      if (account && account.address && !isLikelyTonAddress(account.address)) {
        throw new Error("connector returned an invalid TON address");
      }
      return sessionFromAccount(telegramUserId, account || connector.account);
    },

    async disconnect() {
      if (typeof connector.disconnect === "function") {
        await connector.disconnect();
      }
      return sessionFromAccount(telegramUserId, null);
    },

    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new Error("subscribe requires a listener");
      }
      if (typeof connector.onStatusChange !== "function") {
        listener(getSession());
        return () => {};
      }
      const wrapped = (account) => {
        listener(sessionFromAccount(telegramUserId, account));
      };
      const unsubscribe = connector.onStatusChange(wrapped);
      listener(getSession());
      return typeof unsubscribe === "function" ? unsubscribe : () => {};
    },
  };
}
