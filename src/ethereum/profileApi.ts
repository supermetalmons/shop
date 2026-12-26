import { ethereumProfileRoutes as routes } from '../../shared/api/ethereumProfile';
import type { EthereumAuthScope, EthereumSaveAddressRequest, EthereumSession } from '../../shared/ethereum/api';
import type { ShipmentPageRequest } from '../../shared/shipmentHistory';
import { requestEthereumRoute } from './request';

export const ethereumProfileApi = {
  challenge(address: string, config: EthereumAuthScope, signal?: AbortSignal) {
    const body = { dropId: config.dropId, address, chainId: config.chainId };
    return requestEthereumRoute(routes.authChallenge, body, { body, signal });
  },
  verify(challengeId: string, signature: string, signal?: AbortSignal) {
    const body = { challengeId, signature };
    return requestEthereumRoute(routes.authVerify, body, { body, signal });
  },
  profile(session: EthereumSession, signal?: AbortSignal) {
    return requestEthereumRoute(routes.profile, { address: session.address }, { session, signal });
  },
  saveAddress(body: EthereumSaveAddressRequest, session: EthereumSession) {
    return requestEthereumRoute(routes.saveAddress, body, { body, session });
  },
  shipments(session: EthereumSession, signal?: AbortSignal, page: ShipmentPageRequest = {}) {
    const query = new URLSearchParams();
    if (page.limit !== undefined) query.set('limit', String(page.limit));
    if (page.cursor) query.set('cursor', JSON.stringify(page.cursor));
    return requestEthereumRoute(routes.shipments, { address: session.address, dropId: session.dropId, limit: page.limit },
      { session, signal, query });
  },
};
