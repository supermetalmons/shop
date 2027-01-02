import type { InteractiveCardPackRevealSequence as Sequence } from '../lib/interactiveCardPackReveal.ts';

type Stage = 'idle' | 'punch' | 'segment_1_1' | 'segment_1_1_hold' | 'segment_1_2' | 'segment_1_2_hold' | 'autoplay' | 'revealed';
export type Position = { stage: Stage; index: number };
export type Frame = { box: string; foreground?: string; cardVisible: boolean };

const MANUAL_FRAME_MS = 100;
const AUTOPLAY_FRAME_MS = 50;

export function isManualAnimation(stage: Stage) {
  return stage === 'punch' || stage === 'segment_1_1' || stage === 'segment_1_2';
}

export function needsAutoplayFrames(stage: Stage, cardReady: boolean) {
  return cardReady || stage === 'segment_1_2' || stage === 'segment_1_2_hold' || stage === 'autoplay' || stage === 'revealed';
}

export function advanceLocked(stage: Stage, queued: boolean) {
  return stage === 'autoplay' || (stage === 'segment_1_2_hold' && queued);
}

export function tapAction(stage: Stage, cardReady: boolean, framesReady: boolean) {
  if (stage === 'punch') return 'request';
  if (stage === 'segment_1_1' || stage === 'segment_1_2' || stage === 'autoplay' || stage === 'revealed') return 'ignore';
  if (!cardReady) return 'punch';
  if (stage === 'idle') return framesReady ? 'segment_1_1' : 'punch';
  return stage === 'segment_1_1_hold' ? 'segment_1_2' : 'autoplay';
}

export function frameDelay(stage: Stage, autoplayDelay = AUTOPLAY_FRAME_MS) {
  if (stage === 'autoplay') return autoplayDelay;
  return isManualAnimation(stage) ? MANUAL_FRAME_MS : 0;
}

export function nextPosition({ stage, index }: Position, sequence: Sequence, punch: readonly string[]): Position | null {
  switch (stage) {
    case 'punch':
      return index + 1 < punch.length ? { stage, index: index + 1 } : { stage: 'idle', index: 0 };
    case 'segment_1_1':
      return index + 1 < sequence.segment11FrameUrls.length ? { stage, index: index + 1 } : { stage: 'segment_1_1_hold', index };
    case 'segment_1_2':
      return index + 1 < sequence.segment12FrameUrls.length ? { stage, index: index + 1 } : { stage: 'segment_1_2_hold', index };
    case 'autoplay':
      return index + 1 < sequence.segmentAutoplayFrameUrls.length ? { stage, index: index + 1 } : { stage: 'revealed', index };
    default:
      return null;
  }
}

export function frameAt({ stage, index }: Position, sequence: Sequence, punch: readonly string[]): Frame {
  const current = (urls: readonly string[]) => urls[Math.min(index, urls.length - 1)];
  switch (stage) {
    case 'idle':
      return { box: sequence.initialFrameUrl, cardVisible: false };
    case 'punch':
      return { box: current(punch) || sequence.initialFrameUrl, cardVisible: false };
    case 'segment_1_1':
    case 'segment_1_1_hold':
      return { box: current(sequence.segment11FrameUrls), cardVisible: false };
    case 'segment_1_2':
    case 'segment_1_2_hold': {
      const showFront = stage === 'segment_1_2_hold' || index >= sequence.segment12FrameUrls.length - 1;
      return {
        box: current(sequence.segment12FrameUrls),
        foreground: showFront ? sequence.initialOvertopFrameUrl : undefined,
        cardVisible: false,
      };
    }
    case 'autoplay':
    case 'revealed':
      return { box: current(sequence.segmentAutoplayFrameUrls), foreground: current(sequence.segmentAutoplayOvertopFrameUrls), cardVisible: true };
  }
}

export function selectPunch(sequence: Sequence, ready: (url: string) => boolean) {
  const complete: (readonly string[])[] = [];
  const partial: string[][] = [];
  let longest = 0;
  for (const urls of sequence.punchFrameUrlsByVariant) {
    const missing = urls.findIndex(url => !ready(url));
    if (missing < 0) complete.push(urls);
    else if (missing > 0) {
      longest = Math.max(longest, missing);
      partial.push(urls.slice(0, missing));
    }
  }
  const variants = complete.length ? complete : partial.filter(urls => urls.length === longest);
  if (!variants.length) return [sequence.initialFrameUrl];
  return variants[Math.floor(Math.random() * variants.length)];
}
