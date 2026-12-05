/** Observe a TON Connect UI wallet session and gate UI by chain. */
export function createTonConnectBridge({ tonConnectUI, chain = "-239" }) {
  if (typeof tonConnectUI?.onStatusChange !== "function" || typeof tonConnectUI?.openModal !== "function"
    || typeof tonConnectUI?.disconnect !== "function") {
    throw new TypeError("Pass an initialized TonConnectUI instance");
  }
  if (typeof chain !== "string" || !/^-?\d+$/.test(chain)) throw new TypeError("Invalid TON chain ID");

  function describe(account) {
    if (!account) return { state: "disconnected", address: null, chain: null };
    if (account.chain !== chain) return { state: "wrong-network", address: null, chain: account.chain ?? null };
    // TON Connect's Account.address is a raw workchain:hash address.
    if (typeof account.address !== "string" || !/^-?\d+:[0-9a-f]{64}$/i.test(account.address)) {
      return { state: "invalid-account", address: null, chain };
    }
    return { state: "connected", address: account.address, chain };
  }

  return {
    getSession: () => describe(tonConnectUI.account),
    openConnect: () => tonConnectUI.openModal(),
    disconnect: () => tonConnectUI.disconnect(),
    subscribe(listener, onError) {
      if (typeof listener !== "function") throw new TypeError("Pass a session listener");
      const stop = tonConnectUI.onStatusChange((wallet) => listener(describe(wallet?.account)), onError);
      try {
        listener(describe(tonConnectUI.account));
      } catch (error) {
        stop();
        throw error;
      }
      return stop;
    },
  };
}
