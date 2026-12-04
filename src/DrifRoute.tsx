import DrifApp from './DrifApp';
import { WalletContextProvider } from './wallet/WalletContext';

export default function DrifRoute() {
  return (
    <WalletContextProvider cluster="mainnet-beta">
      <DrifApp />
    </WalletContextProvider>
  );
}
