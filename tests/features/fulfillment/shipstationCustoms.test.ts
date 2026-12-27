import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SHIPSTATION_CUSTOMS_CATALOG,
  buildShipStationCustomsDeclaration,
  shipStationCustomsCatalogEntry,
  shipStationPhysicalProductQuantity,
} from '../../../shared/shipstationCustoms.ts';
import { DEPLOYMENT_DROPS } from '../../../shared/deploymentRegistry.ts';
import { ETHEREUM_FULFILLMENT_PRODUCTS } from '../../../shared/fulfillmentProducts.ts';

test('the ShipStation customs catalog contains every mainnet-deployed drop family', () => {
  const deployedFamilies = Array.from(new Set(
    Object.values(DEPLOYMENT_DROPS).filter(drop => drop.solanaCluster === 'mainnet-beta').map((drop) => drop.dropFamily),
  )).sort();
  for (const family of deployedFamilies) {
    assert.ok(SHIPSTATION_CUSTOMS_CATALOG[family], `${family} requires customs defaults before mainnet fulfillment`);
  }
  for (const product of ETHEREUM_FULFILLMENT_PRODUCTS.filter(product => !product.testnet)) {
    assert.ok(shipStationCustomsCatalogEntry(product.dropId), `${product.dropId} requires customs defaults before mainnet fulfillment`);
  }
  assert.deepEqual(SHIPSTATION_CUSTOMS_CATALOG, {
    little_swag_boxes: {
      contentDescription: 'Painted collectible resin figure',
      description: 'Painted collectible resin figure',
      harmonizedTariffCode: '9503.00',
      netWeightOunces: 3.5,
      sku: 'lsb-figure',
      unitValueUsd: 33.33,
    },
    poncho_drifella: {
      contentDescription: 'Printed collectible art card',
      description: 'Printed collectible art card',
      harmonizedTariffCode: '4911.99',
      netWeightOunces: 0.2,
      sku: 'poncho-card',
      unitValueUsd: 69,
    },
    drifella_shirt: {
      contentDescription: 'Printed cotton T-shirt',
      description: 'Printed cotton T-shirt',
      harmonizedTariffCode: '6109.10',
      netWeightOunces: 10,
      sku: 'drifella-shirt',
      unitValueUsd: 144,
    },
    little_swag_hoodies: {
      contentDescription: 'Printed cotton hooded sweatshirt',
      description: 'Printed cotton hooded sweatshirt',
      harmonizedTariffCode: '6110.20',
      netWeightOunces: 24,
      sku: 'swag-hoodie',
      unitValueUsd: 219,
    },
    card_nft_2: {
      contentDescription: 'Printed collectible art card',
      description: 'Printed collectible art card',
      harmonizedTariffCode: '4911.99',
      netWeightOunces: 0.2,
      sku: 'card-nft-2',
      unitValueUsd: 14.67,
    },
    mi_note_cards: {
      contentDescription: 'Printed collectible art card',
      description: 'Printed collectible art card',
      harmonizedTariffCode: '4911.99',
      netWeightOunces: 0.2,
      sku: 'mi-note-card',
      unitValueUsd: 14.67,
    },
    divination_machina_x: {
      contentDescription: 'Printed collectible art card',
      description: 'Printed collectible art card',
      harmonizedTariffCode: '4911.99',
      netWeightOunces: 0.2,
      sku: 'dmx-card',
      unitValueUsd: 199,
    },
    clear_cards: {
      contentDescription: 'Printed plastic collectible card',
      description: 'Printed plastic collectible card',
      harmonizedTariffCode: '4911.99',
      netWeightOunces: 0.3,
      sku: 'clear-card',
      unitValueUsd: 50,
    },
    card_nft_binder: {
      contentDescription: 'Zippered textile card binder',
      description: 'Zippered textile card binder',
      harmonizedTariffCode: '4202.92',
      netWeightOunces: 20,
      sku: 'card-binder',
      unitValueUsd: 100,
    },
  });
});

test('mainnet DMX customs count each physical card at its USD200 sale value', () => {
  const catalog = shipStationCustomsCatalogEntry('divination_machina_x')!;
  assert.deepEqual(catalog, {...SHIPSTATION_CUSTOMS_CATALOG.card_nft_2, sku: 'dmx-card', unitValueUsd: 199});
  for (const quantity of [1, 5, 15]) {
    const declaration = buildShipStationCustomsDeclaration('divination_machina_x', 0, quantity)!;
    assert.equal(declaration.product.quantity, quantity);
    assert.deepEqual(declaration.product.value, {amount: 199, currency: 'usd'});
    assert.deepEqual(declaration.product.weight, {value: 0.2, unit: 'ounce'});
    assert.equal(declaration.product.country_of_origin, 'US');
    assert.equal(declaration.product.harmonized_tariff_code, '4911.99');
    assert.equal(declaration.totalNetWeightOunces, quantity * 0.2);
    assert.equal(declaration.minimumPackageWeightOunces, quantity * 0.2 + 1);
  }
  assert.equal(buildShipStationCustomsDeclaration('divination_machina_x', 0, 0), undefined);
  assert.equal(shipStationCustomsCatalogEntry('divination_machina_x_testnet'), undefined);
});

test('physical customs quantities expand boxes and count loose products individually', () => {
  assert.equal(shipStationPhysicalProductQuantity('mi_note_cards_devnet', 2, 1), 5);
  assert.equal(shipStationPhysicalProductQuantity('card_nft_2', 2, 1), 7);
  assert.equal(shipStationPhysicalProductQuantity('little_swag_boxes', 3, 2), 11);
  assert.equal(shipStationPhysicalProductQuantity('poncho_drifella', 2, 1), 3);
  assert.equal(shipStationPhysicalProductQuantity('clear_cards_devnet_v3', 2, 1), 3);
  assert.equal(shipStationPhysicalProductQuantity('drifella_shirt', 2, 3), 5);
  assert.equal(shipStationPhysicalProductQuantity('little_swag_hoodies', 2, 3), 5);
  assert.equal(shipStationPhysicalProductQuantity('card_nft_binder', 2, 3), 5);
  assert.equal(shipStationPhysicalProductQuantity('unknown', 2, 3), 3);
});

for (const dropId of ['mi_note_cards', 'mi_note_cards_devnet']) {
  test(`${dropId} uses Card NFT 2 customs defaults with two-card pack quantities`, () => {
    assert.deepEqual(shipStationCustomsCatalogEntry(dropId), { ...SHIPSTATION_CUSTOMS_CATALOG.card_nft_2, sku: 'mi-note-card' });
    const pack = buildShipStationCustomsDeclaration(dropId, 1, 0)!;
    assert.equal(pack.product.quantity, 2);
    assert.deepEqual(pack.product.value, { amount: 14.67, currency: 'usd' });
    assert.deepEqual(pack.product.weight, { value: 0.2, unit: 'ounce' });
    assert.equal(pack.product.harmonized_tariff_code, '4911.99');
    assert.equal(pack.totalNetWeightOunces, 0.4);
    assert.equal(pack.minimumPackageWeightOunces, 1.4);
    assert.deepEqual(buildShipStationCustomsDeclaration(dropId, 0, 2), pack);
    assert.equal(buildShipStationCustomsDeclaration(dropId, 2, 1)!.product.quantity, 5);
  });
}

test('customs declarations use family defaults and add one ounce of packaging', () => {
  assert.deepEqual(buildShipStationCustomsDeclaration('little_swag_boxes', 2, 1), {
    contentDescription: 'Painted collectible resin figure',
    minimumPackageWeightOunces: 25.5,
    product: {
      description: 'Painted collectible resin figure',
      quantity: 7,
      value: { amount: 33.33, currency: 'usd' },
      weight: { value: 3.5, unit: 'ounce' },
      harmonized_tariff_code: '9503.00',
      country_of_origin: 'US',
      sku: 'lsb-figure',
    },
    totalNetWeightOunces: 24.5,
  });
  assert.deepEqual(buildShipStationCustomsDeclaration('drifella_shirt_devnet', 4, 2), {
    contentDescription: 'Printed cotton T-shirt',
    minimumPackageWeightOunces: 61,
    product: {
      description: 'Printed cotton T-shirt',
      quantity: 6,
      value: { amount: 144, currency: 'usd' },
      weight: { value: 10, unit: 'ounce' },
      harmonized_tariff_code: '6109.10',
      country_of_origin: 'US',
      sku: 'drifella-shirt',
    },
    totalNetWeightOunces: 60,
  });
  assert.equal(shipStationCustomsCatalogEntry('card_nft_binder_devnet')?.sku, 'card-binder');
  assert.equal(buildShipStationCustomsDeclaration('drifella_shirt', 2, 0)?.product.quantity, 2);
  assert.equal(buildShipStationCustomsDeclaration('unknown', 2, 1), undefined);
});
