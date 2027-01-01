import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { handleProfileWriteRequest } from '../../cloud/workers/api/src/profileWrites.ts';
import { handleStaffReadRequest } from '../../cloud/workers/api/src/staffReads.ts';
import { OWNER, d1Dependencies, orderFixture } from '../../cloud/workers/api/test/profileWriteTestSupport.ts';
import { d1StaffDependencies } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { fulfillmentRoutes } from '../../shared/api/fulfillment.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { workerApiCall } from './workerApiCall.ts';

export function fulfillmentClient(t: TestContext, providerFetch: typeof fetch, fields: Parameters<typeof orderFixture>[1] = {}) {
  const fixture = orderFixture(t, { addressSnapshot: { countryCode: 'US' }, ...fields });
  const { env } = fixture;
  const reads = d1StaffDependencies(providerFetch, {
    verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: OWNER }),
  });
  const writes = d1Dependencies(providerFetch);
  const client = createFulfillmentApiClient(workerApiCall({ authSubject: OWNER, token: 'test-token' }, (path, request) => {
    const route = Object.values(fulfillmentRoutes).find(route => route.path === path);
    assert.ok(route, `Unexpected fulfillment route ${path}`);
    return route.path === fulfillmentRoutes.orders.path || route.path === fulfillmentRoutes.manualReview.path ||
      route.path === fulfillmentRoutes.manualReviewCount.path || route.path === fulfillmentRoutes.duplicateFigures.path
      ? handleStaffReadRequest(request, env, route.path, {}, reads)
      : handleProfileWriteRequest(request, env, route.path, {}, writes);
  }));
  async function storedTracking() {
    const document = await fixture.repository.get(fixture.key);
    assert.ok(document);
    return {
      fulfillmentTrackingCode: document.data.fulfillmentTrackingCode ?? null,
      fulfillmentTrackingVersion: document.version,
    };
  }
  return { ...client, fixture, storedTracking };
}
