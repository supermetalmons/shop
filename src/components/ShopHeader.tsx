import type React from 'react';
import { FaXTwitter } from 'react-icons/fa6';
import { navigate } from '../navigation';
import { BackgroundLayerPortal } from './BackgroundBlurLayer';

type ShopHeaderProps = {
  onNavigateHome?: () => void;
  renderRight?: (options: { interactive: boolean; xLink: React.ReactNode }) => React.ReactNode;
  scrollHomeToTop?: boolean;
  variant?: 'default' | 'drif';
  hidden?: boolean;
  showXLink?: boolean;
};

export function ShopHeaderXLink({ interactive }: { interactive: boolean }) {
  return (
    <a
      href={interactive ? 'https://x.com/monsdotshop' : undefined}
      className="top__settings"
      target="_blank"
      rel="noopener noreferrer"
      aria-label={interactive ? 'mons.shop on X' : undefined}
      tabIndex={interactive ? undefined : -1}
    >
      <FaXTwitter size={16} aria-hidden />
    </a>
  );
}

function ShopHeaderBrand({
  interactive,
  onNavigateHome,
  scrollHomeToTop,
}: {
  interactive: boolean;
  onNavigateHome?: () => void;
  scrollHomeToTop: boolean;
}) {
  const handleHomeClick = (evt: React.MouseEvent<HTMLAnchorElement>) => {
    if (!interactive) return;
    if (evt.defaultPrevented || evt.button !== 0 || evt.metaKey || evt.altKey || evt.ctrlKey || evt.shiftKey) {
      return;
    }

    evt.preventDefault();
    if (scrollHomeToTop) {
      window.scrollTo({ top: 0, left: 0 });
    } else {
      onNavigateHome?.();
    }
    navigate('/');
  };

  return (
    <div className="brand">
      <a
        href="/"
        className="brand__home-link"
        aria-label={interactive ? 'Go to mons.shop home' : undefined}
        draggable={false}
        tabIndex={interactive ? undefined : -1}
        onClick={handleHomeClick}
        onDragStart={(evt) => {
          evt.preventDefault();
        }}
      >
        <h1>
          <img src="https://cdn.lil.org/mons/shop/favicon/logo.webp" alt="" className="brand-icon" draggable={false} />
          <span>mons.shop</span>
        </h1>
      </a>
    </div>
  );
}

function HeaderContent({
  interactive,
  onNavigateHome,
  renderRight,
  scrollHomeToTop = false,
  variant = 'default',
  hidden = false,
  showXLink = Boolean(renderRight),
  actionsRef,
}: ShopHeaderProps & { interactive: boolean; actionsRef?: React.Ref<HTMLDivElement> }) {
  const xLink = showXLink ? <ShopHeaderXLink interactive={interactive} /> : null;
  const right = renderRight ? renderRight({ interactive, xLink }) : xLink;
  const headerClassName = `top--shop${variant === 'drif' ? ' top--drif' : ''}${showXLink ? ' top--with-x' : ''}`;

  return (
    <header
      className={`top ${interactive ? 'top--fixed' : 'top--spacer'} ${headerClassName}`}
      aria-hidden={interactive ? undefined : true}
      hidden={hidden}
    >
      {interactive && <div className="top__backdrop" aria-hidden="true" />}
      <ShopHeaderBrand interactive={interactive} onNavigateHome={onNavigateHome} scrollHomeToTop={scrollHomeToTop} />
      {actionsRef || right ? <div className="top__right" ref={actionsRef}>{actionsRef ? null : right}</div> : null}
    </header>
  );
}

export function ShopHeaderBar(props: ShopHeaderProps & { actionsRef?: React.Ref<HTMLDivElement> }) {
  return (
    <BackgroundLayerPortal placement="leading">
      <HeaderContent {...props} interactive />
    </BackgroundLayerPortal>
  );
}

export function ShopHeaderSpacer(props: ShopHeaderProps) {
  return <HeaderContent {...props} interactive={false} />;
}

export function ShopHeader(props: ShopHeaderProps) {
  return (
    <>
      <ShopHeaderBar {...props} />
      <ShopHeaderSpacer {...props} />
    </>
  );
}
