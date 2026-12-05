export function supportsPasskeys(): boolean {
  return window.isSecureContext === true && typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.get === 'function' && typeof navigator.credentials?.create === 'function';
}
