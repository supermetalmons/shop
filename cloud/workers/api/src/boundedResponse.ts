export type ProfileProviderFetch = typeof fetch;

export {
  cancelResponseBody, readBoundedResponseBytes, readBoundedResponseJson, readBoundedResponseText,
  type ResponseBodyFailure,
} from '../../../../shared/boundedResponse.js';
