import { useCallback, useEffect, useRef, useState } from 'react';
import { FaCheck } from 'react-icons/fa6';
import { BodyPortal } from './BackgroundBlurLayer';

const SUCCESS_HUD_VISIBLE_MS = 2_300;
const SUCCESS_HUD_FADE_MS = 260;

export function useSuccessHud(suspended = false) {
  const [phase, setPhase] = useState<'visible' | 'fading' | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const cancelTimers = useRef<(() => void) | null>(null);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  const clear = useCallback(() => {
    cancelTimers.current?.();
    cancelTimers.current = null;
    setPhase(null);
    setAnnouncement('');
  }, []);

  const show = useCallback((message: string) => {
    if (suspendedRef.current) return;
    cancelTimers.current?.();
    setPhase('visible');
    setAnnouncement('');

    const announce = setTimeout(() => setAnnouncement(message), 0);
    let timer = setTimeout(() => {
      setPhase('fading');
      timer = setTimeout(clear, SUCCESS_HUD_FADE_MS);
    }, SUCCESS_HUD_VISIBLE_MS);
    const cancel = () => {
      clearTimeout(announce);
      clearTimeout(timer);
    };
    cancelTimers.current = cancel;
    return () => {
      if (cancelTimers.current === cancel) clear();
    };
  }, [clear]);

  useEffect(() => {
    if (suspended) clear();
  }, [clear, suspended]);

  useEffect(() => () => cancelTimers.current?.(), []);

  return {
    phase: suspended ? null : phase,
    announcement: suspended ? '' : announcement,
    show,
  };
}

interface SuccessHudProps {
  phase: 'visible' | 'fading' | null;
  announcement: string;
  className?: string;
}

export function SuccessHud({ phase, announcement, className }: SuccessHudProps) {
  return (
    <BodyPortal>
      <div className="success-announcer" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {phase ? (
        <div
          className={`success-hud${phase === 'fading' ? ' success-hud--hidden' : ''}${
            className ? ` ${className}` : ''
          }`}
          aria-hidden="true"
        >
          <FaCheck aria-hidden="true" focusable="false" />
        </div>
      ) : null}
    </BodyPortal>
  );
}
