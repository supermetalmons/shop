import { validTransferTicket, type PasskeyWallet, type TransferTicket } from './client';

const stores = ['localStorage', 'sessionStorage'] as const;

export function transferTicketPrefix(wallet: PasskeyWallet) {
  return 'mons.shop.passkey.transfer:' + wallet.chainId + ':' + wallet.address.toLowerCase() + ':';
}

export function savedTransferTickets(wallet: PasskeyWallet, finished: ReadonlySet<string>) {
  const prefix = transferTicketPrefix(wallet);
  const tickets = new Map<string, TransferTicket>();
  for (const name of stores) {
    try {
      const storage = window[name];
      for (const key of Object.keys(storage)) {
        if (!key.startsWith(prefix) || finished.has(key.slice(prefix.length))) continue;
        let value: unknown;
        try { value = JSON.parse(storage.getItem(key) ?? 'null'); } catch { continue; }
        if (validTransferTicket(value) && key === prefix + value.operationId) tickets.set(value.operationId, value);
      }
    } catch {}
  }
  return [...tickets.values()];
}

export function persistTransferTicket(wallet: PasskeyWallet, ticket: TransferTicket) {
  const key = transferTicketPrefix(wallet) + ticket.operationId;
  const serialized = JSON.stringify(ticket);
  for (const name of stores) {
    try {
      const storage = window[name];
      storage.setItem(key, serialized);
      return;
    } catch {}
  }
}

export function removeTransferTicket(wallet: PasskeyWallet, operationId: string) {
  const key = transferTicketPrefix(wallet) + operationId;
  for (const name of stores) {
    try { window[name].removeItem(key); } catch {}
  }
}
