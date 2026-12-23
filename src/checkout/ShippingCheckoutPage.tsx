import { useEthereumWallet } from '../ethereum/useEthereumWallet';
import { CheckoutPageContent } from './CheckoutPageContent';
import type { CheckoutLocation } from './useEthereumCheckout';

export default function ShippingCheckoutPage(location: CheckoutLocation) {
  const wallet = useEthereumWallet(true);
  return <CheckoutPageContent {...location} wallet={wallet} />;
}
