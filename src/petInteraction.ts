export type PetEmotionId =
  | 'happy'
  | 'angry'
  | 'boop'
  | 'chin'
  | 'dizzy'
  | 'sleep'
  | 'curious'
  | 'wake';

export type PetTapZone = 'nose' | 'tail' | 'head' | 'chin' | 'body';

export type PetInteractionEvent =
  | {
      kind: 'emotion';
      emotion: PetEmotionId | string;
      source?: 'hotkey' | 'menu' | 'desktop';
      durationMs?: number;
    }
  | {
      kind: 'pet';
      zone: 'head' | 'chin';
      petX?: number;
    }
  | {
      kind: 'tap';
      zone: PetTapZone;
    }
  | {
      kind: 'drag';
      active: boolean;
      vx?: number;
      vy?: number;
    }
  | {
      kind: 'callName';
    };

