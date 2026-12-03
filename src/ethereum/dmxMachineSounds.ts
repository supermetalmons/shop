const clips = {
  coin: '/dmx/sounds/coin.mp3',
  catch: '/dmx/sounds/catch.mp3',
  dispense: '/dmx/sounds/dispense.mp3',
  cardOpen: '/dmx/sounds/paper-open.mp3',
  cardReturn: '/dmx/sounds/paper-return.mp3',
  cardSwap: '/dmx/sounds/paper-swap.mp3',
};
const turns = ['/dmx/sounds/turn-a.mp3', '/dmx/sounds/turn-b.mp3', '/dmx/sounds/turn-c.mp3'];
const volume = { coin: 0.42, turn: 0.32, catch: 0.38, dispense: 0.42, cardOpen: 0.30, cardReturn: 0.30, cardSwap: 0.28 };
let nextTurn = 0;

async function visiblePlayer() {
  if (typeof window === 'undefined' || document.visibilityState !== 'visible' ||
    !('AudioContext' in window || 'webkitAudioContext' in window)) return null;
  return import('../lib/SoundPlayer').then(module => module.soundPlayer, () => null);
}

export async function preloadDmxMachineSounds(): Promise<void> {
  const soundPlayer = await visiblePlayer();
  if (!soundPlayer) return;
  await Promise.allSettled([...Object.values(clips), ...turns].map(url => soundPlayer.preloadSound(url)));
}

export async function playDmxMachineSound(cue: keyof typeof volume, isActive: () => boolean): Promise<void> {
  if (!isActive()) return;
  const expires = performance.now() + 180;
  const canPlay = () => isActive() && performance.now() <= expires && document.visibilityState === 'visible';
  const soundPlayer = await visiblePlayer();
  if (!soundPlayer || !canPlay()) return;
  if (!soundPlayer.isInitialized) await soundPlayer.initializeOnUserInteraction(true).catch(() => undefined);
  if (!canPlay()) return;
  const url = cue === 'turn' ? turns[nextTurn] : clips[cue];
  if (cue === 'turn') nextTurn = (nextTurn + 1) % turns.length;
  await soundPlayer.playSound(url, volume[cue], canPlay);
}
