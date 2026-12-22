/**
 * Proof or Pay — frontend configuration.
 *
 * After deploying the Soroban contract to Stellar testnet, replace
 * CONTRACT_ID (and NATIVE_TOKEN_ID if your deployment differs) with the
 * real values. Until then the UI runs in a clearly-labelled local
 * simulation mode so the full flow can still be demoed — no fake
 * transaction hashes are ever shown.
 */

// TODO(deploy): paste the deployed testnet contract id here (starts with "C", 56 chars).
export const CONTRACT_ID = 'CDF4YLMXYUKUR4KZFMYOW5DHTBDHNZQ5ULA2PZDHHXNTTIHLJ2QTXHTA';

// TODO(deploy): paste the native XLM Stellar Asset Contract id for testnet here.
export const NATIVE_TOKEN_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx';
export const EXPLORER_CONTRACT_URL = `https://stellar.expert/explorer/testnet/contract/${CONTRACT_ID}`;
export const GITHUB_URL = 'https://github.com/jiangonemm/proof-or-pay';

/** True only when CONTRACT_ID looks like a real Soroban contract id. */
export function isContractDeployed(): boolean {
  return /^C[A-Z2-7]{55}$/.test(CONTRACT_ID);
}
