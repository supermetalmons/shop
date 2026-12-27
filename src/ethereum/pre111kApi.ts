import { pre111kRoutes as routes } from '../../shared/api/pre111k';
import type { Pre111kConfig, Pre111kNetwork, Pre111kPrepareResponse } from '../../shared/ethereum/pre111k';
import { decodeEthereumResponse, requestEthereumRoute } from './request';

const messages = {
  invalidResponse: 'The relic service returned an invalid response. Please try again.',
  fallbackMessage: 'Couldn’t reach the relic service. Please try again.',
};

export class Pre111kPriceChanged extends Error {
  constructor() { super('The reservation price changed. Review the new price and try again.'); }
}

export function checkedPre111kReservation(value: Pre111kPrepareResponse, expected: Pre111kConfig, wallet: string, nonce: number) {
  const { transaction } = decodeEthereumResponse(routes.prepare, value,
    { network: expected.network, wallet, nonce, config: expected }, messages.invalidResponse);
  if (BigInt(transaction.value) !== BigInt(expected.priceWei)) throw new Pre111kPriceChanged();
  return transaction;
}

export const pre111kApi = {
  verifyAccess(code: string, signal?: AbortSignal) {
    return requestEthereumRoute(routes.access, undefined, { ...messages, body: { code }, signal });
  },
  status(network: Pre111kNetwork, wallet: string | null, signal?: AbortSignal) {
    const query = new URLSearchParams({ network });
    if (wallet) query.set('wallet', wallet);
    return requestEthereumRoute(routes.status, { network, wallet }, { ...messages, query, signal });
  },
  prepare(network: Pre111kNetwork, wallet: string, code: string, signal?: AbortSignal) {
    return requestEthereumRoute(routes.prepare, { network, wallet }, { ...messages, body: { network, wallet, code }, signal });
  },
  confirm(network: Pre111kNetwork, wallet: string, transactionHash: string, signal?: AbortSignal) {
    const body = { network, wallet, transactionHash };
    return requestEthereumRoute(routes.confirm, body, { ...messages, body, signal });
  },
};
