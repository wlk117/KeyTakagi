export type Sprite2DLayerKey =
  | 'base'
  | 'hiss'
  | 'leftPaw'
  | 'rightPaw'
  | 'leftPawDown'
  | 'rightPawDown'
  | 'leftPawMouse'
  | 'blink'
  | 'happy'
  | 'sleep'
  | 'privacy'
  | 'tail'
  | 'eyes'
  | 'overlay';

export interface Sprite2DLayerRef {
  assetId: string;
  url?: string;
  /** Offline-cached data:image/... URL populated during import so the skin renders with zero network calls. */
  dataUrl?: string;
  x?: number;
  y?: number;
  scale?: number;
  pivotX?: number;
  pivotY?: number;
  restDeg?: number;
  tapDeg?: number;
}

export interface Sprite2DMouseSpec {
  /** Optional extra horizontal reach offset (in half-boxSize units, [-0.6, 0.6]) when gripping mouse. */
  reachX?: number;
  /** Optional extra vertical reach offset (in half-boxSize units, [-0.4, 0.4]) when gripping mouse. */
  reachY?: number;
  /** Share of horizontal mouse reach carried by body shift [0, 0.65] (default 0.36). */
  bodyShiftRatio?: number;
  /** Extra rotation degrees applied to leftPaw when gripping mouse without a custom leftPawMouse layer (default 14). */
  tiltDeg?: number;
}

export type PeripheralKeyboardTheme = 'default' | 'foundation_rgb';
export type PeripheralMouseTheme = 'default' | 'milktea_rgb';

export interface Sprite2DPeripheralTheme {
  keyboard?: PeripheralKeyboardTheme;
  mouse?: PeripheralMouseTheme;
  /** Optional custom center emblem image (data:image/... URL) rendered on themed mice such as milktea_rgb. */
  mouseBadgeDataUrl?: string;
}

export interface Sprite2DAnimeChibiSpec {
  /** Render via the full anime chibi Live2D / curved-sleeve / sailboat-fishing 2D renderer. */
  enabled: true;
  sleevePalette?: {
    top?: string;
    mid?: string;
    bright?: string;
    cuff?: string;
    rib?: string;
    outline?: string;
    skin?: string;
  };
}

export interface Sprite2DSpec {
  /** Animate hands from the built-in Takagi illustration above the keyboard. */
  takagiHands?: boolean;
  showKuroKeyboard?: boolean;
  canvasWidth?: number;
  canvasHeight?: number;
  breathAmp?: number;
  mouse?: Sprite2DMouseSpec;
  animeChibi?: Sprite2DAnimeChibiSpec;
  peripheralTheme?: Sprite2DPeripheralTheme;
  layers: Partial<Record<Sprite2DLayerKey, Sprite2DLayerRef>>;
}

