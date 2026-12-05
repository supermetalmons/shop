const changeKey = 'mons.shop.passkey.session-change';

export function announcePasskeySessionChange() {
  try {
    const channel = new window.BroadcastChannel(changeKey);
    channel.postMessage('changed');
    channel.close();
    return;
  } catch {}
  try { window.localStorage.setItem(changeKey, crypto.randomUUID()); } catch {}
}

export function onPasskeySessionChange(listener: () => void) {
  let channel: BroadcastChannel | undefined;
  try {
    channel = new window.BroadcastChannel(changeKey);
    channel.onmessage = listener;
  } catch {}
  const changed = (event: StorageEvent) => { if (event.key === changeKey) listener(); };
  window.addEventListener('storage', changed);
  return () => {
    channel?.close();
    window.removeEventListener('storage', changed);
  };
}
