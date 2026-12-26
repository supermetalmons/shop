import type { FulfillmentShipStationRate } from '../../src/types.ts';

const money = { currency: 'usd', amount: 0 };

export function shipStationRate(
  rateId = 'rate-1',
  overrides: Partial<FulfillmentShipStationRate> = {},
): FulfillmentShipStationRate {
  return {
    rateId,
    shipmentId: 'shipment-1',
    carrierId: 'carrier-1',
    carrierCode: 'stamps_com',
    carrierName: 'USPS',
    serviceCode: 'usps_ground_advantage',
    serviceName: 'USPS Ground Advantage',
    shippingAmount: { currency: 'usd', amount: 6.25 },
    insuranceAmount: money,
    confirmationAmount: money,
    otherAmount: money,
    totalAmount: { currency: 'usd', amount: 6.25 },
    estimatedDeliveryDate: '2026-08-08T00:00:00Z',
    guaranteedService: false,
    warningMessages: [],
    ...overrides,
  };
}
