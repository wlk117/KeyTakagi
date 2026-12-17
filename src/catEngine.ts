import { KEYBOARD_LAYOUTS, getKeyboardLayout, normalizeKeyboardLayout, type KeySpec, type KeyboardLayoutId, formatBubbleForVk, resolveKeyByVk } from './keyboardLayout';
import { macbookFinishes } from './macbookFinish';
import { paintMacBookLegend } from './macbookLegend';
import { drawClickMark, PAD_DEPTH_RATIO, PAD_USABLE, padCenterDepth, padPosition, Trackpad, type PadPoint } from './trackpad';
import { catAudio, sampleTailYowlMouth } from './audio';
import { t } from './i18n';
import type { PetInteractionEvent, PetTapZone } from './petInteraction';
import { DEFAULT_TAIL_KEY_IDS, type KeyboardOrientation, type TailKeyMode } from './tailKeyTypes';
import { computeAnchoredScreenGaze, type ScreenGazeAnchorPoint } from './obsEyeAnchor';
import { computeDesktop2DViewportTransform } from './cat2dMath';
import { PlazaSprite2DRenderer } from './plazaSprite2dRenderer';
import type { Sprite2DSpec } from './wardrobeTypes';
const EDGE_PROTECTED_WASD_IDS = new Set(['q', 'w', 'e', 'a', 's', 'd', 'z', 'x', 'c', 'space']);
interface Vec2 {
    x: number;
    y: number;
}
interface SmearFrame {
    sx: number;
    sy: number;
    px: number;
    py: number;
    alpha: number;
}
export type CatHitZone = 'nose' | 'chin' | 'tail' | 'head' | 'body' | null;
type PawMode = 'idle' | 'curled' | 'poke' | 'mouse' | 'gamepad' | 'privacy' | 'groom' | 'stretch' | 'knead' | 'scruff' | 'peek' | 'treat' | 'think' | 'lamp_pull' | 'wave' | 'cheer';
interface PawState {
    side: 'left' | 'right';
    shoulderNormY: number; // vertical fraction along spine (0=ear tips, 1=base)
    shoulderHalfX: number;
    pos: Vec2;
    vel: Vec2;
    target: Vec2;
    mode: PawMode;
    idleWeight: number;
    curlWeight: number;
    pokeTime: number;
    impactSquash: number;
    lastActiveAt: number;
    smears: SmearFrame[];
}
interface KeyBubble {
    id: number;
    label: string;
    isSpace: boolean;
    x: number;
    targetX: number;
    y: number;
    targetY: number;
    rot: number;
    createdAt: number;
    lifetime: number;
}
interface KeyAnim {
    pressed: boolean;
    pressAmount: number;
    lastHitAt: number;
}
/**
 * 240Hz sub-stepped second-order damped harmonic spring.
 * Damping < 1 creates subtle organic weight & follow-through overshoot at any frame rate.
 */
class Spring {
    public x: number;
    public v = 0;
    public hz: number;
    public damping: number;
    constructor(initial = 0, hz = 2.4, damping = 0.72) {
        this.x = initial;
        this.hz = hz;
        this.damping = damping;
    }
    public step(target: number, dt: number): number {
        const w = 2 * Math.PI * this.hz;
        const n = Math.max(1, Math.ceil(dt * 240));
        const h = dt / n;
        for (let i = 0; i < n; i++) {
            this.v += (w * w * (target - this.x) - 2 * this.damping * w * this.v) * h;
            this.x += this.v * h;
        }
        return this.x;
    }
    public kick(dv: number): void {
        this.v += dv;
    }
    public set(val: number): void {
        this.x = val;
        this.v = 0;
    }
}
interface CatFxParticle {
    kind: 'bang' | 'dust' | 'z' | 'heart' | 'sparkle' | 'sneeze' | 'think';
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    createdAt: number;
    lifetime: number;
}
interface IdleFidget {
    kind: 'tilt' | 'ear' | 'slowBlink' | 'look' | 'tail' | 'doze' | 'yawn' | 'stretch' | 'groom' | 'knead' | 'wave' | 'cheer';
    t0: number;
    dur: number;
    side: -1 | 1;
}
type RenderPacingTier = 'action' | 'ambient' | 'idle' | 'sleep';
export class KuroCatEngine {
    private canvas: HTMLCanvasElement;
    private ctx: CanvasRenderingContext2D;
    private running = false;
    private hibernated = false;
    private displaySleeping = false;
    private rafId: number | null = null;
    private idleFrameTimer: number | null = null;
    private pacingTier: RenderPacingTier = 'action';
    private directRafPrevMs = 0;
    private lastRenderMs = 0;
    private lastRenderPerfMs = 0;
    private vsyncMs = 16.67;
    private vsyncSamples = 0;
    private highRefreshHits = 0;
    private gameActive = false;
    private kbCacheCanvas: HTMLCanvasElement | null = null;
    private kbCacheKey = '';
    private gradCache = new Map<string, CanvasGradient>();
    private lastActionAt = 0;
    private lastAmbientAt = 0;
    private deepSleepSinceMs = 0;
    private lastTime = 0;
    private elapsed = 0;
    public showKeyBubbles = true;
    public privacyMode = false;
    public onAfterRender: (() => void) | null = null;
    private whiteKeyboard = false;
    private readonly pad = new Trackpad();
    private readonly padWidth = 80;
    private get padDepth(): number {
        const layout = getKeyboardLayout(this.keyboardLayout);
        const unitWidth = this.kbWidth / layout.totalUnits;
        const unitDepth = this.kbHeight / layout.totalRows;
        return (this.padWidth * PAD_DEPTH_RATIO * unitDepth) / unitWidth;
    }
    private deskWidthScale(y: number): number {
        return 0.995 + (0.08 * y) / this.kbHeight;
    }
    private get padCenterX(): number {
        return -(this.kbWidth + this.padWidth) / 2 - 7;
    }
    private get padCenterY(): number {
        return padCenterDepth(this.kbHeight, this.padDepth);
    }
    private get padShear(): number {
        return (this.padCenterX * 0.08) / this.kbHeight;
    }
    private get padTravel(): number {
        return this.pad.pressed || this.mouseLeftDown || this.mouseRightDown ? 0.8 : 0;
    }
    private padOffset(point = this.pad.target) {
        const p = padPosition(point, this.keyboardOrientation === 'cat', this.padWidth * PAD_USABLE, this.padDepth * PAD_USABLE);
        return {
            x: p.x * this.deskWidthScale(this.padCenterY + p.y) + this.padShear * p.y,
            y: p.y + this.padTravel,
        };
    }
    private padWorldPoint(point = this.pad.target) {
        const p = this.padOffset(point);
        const c = Math.cos(this.kbTiltRad);
        const s = Math.sin(this.kbTiltRad);
        return {
            x: this.mouseBaseX + p.x * c - p.y * s,
            y: this.mouseBaseY + this.deskHopY + p.x * s + p.y * c,
        };
    }
    public keyboardLayout: KeyboardLayoutId = '65';
    public keyboardOrientation: KeyboardOrientation = 'cat';
    public tailKeyMode: TailKeyMode = 'smart';
    private tailKeyIdSet = new Set<string>(DEFAULT_TAIL_KEY_IDS);
    private renderScale = 1.0;
    private chromaKeyBg: string | null = null;
    private embedded = false;
    private allowDeepSleepFreeze = true;
    private readonly plazaSprite2d = new PlazaSprite2DRenderer();
    private foundationRgbPhase = 0;
    private foundationKnobAngle = 0;
    private purrAllowed = true;
    private isFoundationRgbKeyboard(): boolean {
        return false;
    }
    private isMilkTeaRgbMouse(): boolean {
        return false;
    }
    private catTail = {
        heldVks: new Set<number>(),
        targetX: 320,
        targetY: 345,
        tipX: 320,
        tipY: 250,
        reach: 0,
        hover: 0,
        tapAt: -10000,
        patAt: -10000,
        releaseAt: -10000,
        impactSquash: 0,
        active: false,
    };
    private tailCrossLeft = 0;
    private privacyClose = 0;
    private privacyTypingAt = -10000;
    private lastMouseNX = 0.5;
    private hasGlobalScreenCursor = false;
    private eyeGazeMode: 'screen' | 'window' = 'screen';
    private screenGazeAnchor: ScreenGazeAnchorPoint | null = null;
    private lastDt = 1 / 60;
    public setPrivacyMode(active: boolean): void {
        this.wakeAction();
        this.privacyMode = active;
        if (active) {
            this.dizzyUntil = -10000;
            this.dizzyAmount = 0;
            this.tailYowlStartAt = -10000;
            this.tailYowlAmount = 0;
            this.tailYowlWidth = 1;
            this.resetScruffShakeDetector();
            this.heldKeys.clear();
            this.catTail.heldVks.clear();
            this.catTailHeldAt.clear();
            this.catTail.active = false;
            this.bubbles.length = 0;
            for (const anim of this.keyAnims.values()) {
                anim.pressed = false;
                anim.pressAmount = 0;
            }
        }
    }
    public onPrivacyTyping(): void {
        this.privacyTypingAt = performance.now();
        this.wakeAction(this.privacyTypingAt);
        const peekCalm = 1 - Math.max(0, Math.min(1, 0));
        if (peekCalm > 0.2) {
            this.squashSpring.kick(0.65 * peekCalm);
        }
    }
    public setTailKeyConfig(mode: TailKeyMode, keyIds: readonly string[]): void {
        const valid: TailKeyMode = mode === 'custom' || mode === 'edge' || mode === 'off' ? mode : 'smart';
        this.tailKeyMode = valid;
        this.tailKeyIdSet = new Set((Array.isArray(keyIds) ? keyIds : []).map((id) => String(id).trim().toLowerCase()).filter(Boolean));
        if (this.tailKeyMode === 'off') {
            this.catTail.active = false;
            this.catTail.heldVks.clear();
            this.catTailHeldAt.clear();
        }
        this.wakeAction();
    }
    private getTailTargetPoint(spec: KeySpec): Vec2 {
        if (spec.id === 'space') {
            const isCatFacing = this.keyboardOrientation === 'cat';
            const spaceU = isCatFacing
                ? spec.uStart + spec.uWidth * 0.24
                : spec.uStart + spec.uWidth * 0.76;
            const rY = spec.rowY ?? spec.row;
            return this.clampToKeyboardSurface(this.projectKeyboardPoint(spaceU, rY + 0.50));
        }
        return this.clampToKeyboardSurface(this.getKeyWorldCenter(spec));
    }
    private getViewportTransform(): {
        offsetX: number;
        offsetY: number;
        uniformScale: number;
    } {
        const cw = this.canvas.width;
        const ch = this.canvas.height;
        if (this.embedded) {
            const baseFit = Math.min((cw * 0.86) / this.logicalW, (ch * 0.86) / this.logicalH);
            const effectiveMul = this.renderScale <= 1.0 ? this.renderScale : 1.0 + (this.renderScale - 1.0) * 0.30;
            const uniformScale = baseFit * effectiveMul;
            const drawW = this.logicalW * uniformScale;
            const drawH = this.logicalH * uniformScale;
            return {
                offsetX: (cw - drawW) * 0.5,
                offsetY: (ch - drawH) * 0.52,
                uniformScale,
            };
        }
        const parent = this.canvas.parentElement;
        const stageCssW = Math.max(1, parent?.clientWidth || this.canvas.clientWidth || window.innerWidth);
        return computeDesktop2DViewportTransform({
            canvasWidth: cw,
            canvasHeight: ch,
            stageCssWidth: stageCssW,
            logicalWidth: this.logicalW,
            logicalHeight: this.logicalH,
            renderScale: this.renderScale,
        });
    }
    public hitTestKeyAtClientPoint(clientX: number, clientY: number): KeySpec | null {
        if ((this.privacyMode || false || false || this.isDragging)) {
            return null;
        }
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2)
            return null;
        const scaleX = this.canvas.width / rect.width;
        const scaleY = this.canvas.height / rect.height;
        const canvasX = (clientX - rect.left) * scaleX;
        const canvasY = (clientY - rect.top) * scaleY;
        const { offsetX, offsetY, uniformScale } = this.getViewportTransform();
        if (uniformScale <= 0.001)
            return null;
        const lx = (canvasX - offsetX) / uniformScale;
        const ly = (canvasY - offsetY) / uniformScale;
        const dx = lx - this.kbCenterX;
        const dy = ly - (this.kbCenterY + this.kbBounce * 1.1 + this.deskHopY);
        const cos = Math.cos(-this.kbTiltRad);
        const sin = Math.sin(-this.kbTiltRad);
        const kx = dx * cos - dy * sin;
        const ky = dx * sin + dy * cos;
        const padX = 7;
        const padY = 6;
        const innerW = this.kbWidth - 7 * 2;
        const innerH = this.kbHeight - 6 * 2;
        if (Math.abs(kx) > this.kbWidth * 0.54 ||
            Math.abs(ky) > this.kbHeight * 0.56) {
            return null;
        }
        const layout = getKeyboardLayout(this.keyboardLayout);
        const isCatFacing = this.keyboardOrientation === 'cat';
        const isCompactWide = this.keyboardLayout === '108' || this.keyboardLayout === '98';
        const rowH = innerH / layout.totalRows;
        const unitW = innerW / layout.totalUnits;
        const gap = isCompactWide ? 0.85 : 0.9;
        const hitPad = 0.75;
        for (const key of layout.keys) {
            const rY = key.rowY ?? key.row;
            const rSpan = key.rowSpan ?? 1;
            const screenRowTop = isCatFacing ? layout.totalRows - (rY + rSpan) : rY;
            const screenUStart = isCatFacing
                ? layout.totalUnits - (key.uStart + key.uWidth)
                : key.uStart;
            const rowCenterFrac = (screenRowTop + rSpan * 0.5) / layout.totalRows;
            const depthScale = 0.94 + rowCenterFrac * 0.09;
            const rawX = -innerW / 2 + screenUStart * unitW + gap * 0.5;
            const rawW = key.uWidth * unitW - gap;
            const x = rawX * depthScale;
            const w = rawW * depthScale;
            const y = -innerH / 2 + screenRowTop * rowH + gap * 0.5;
            const h = rSpan * rowH - gap - 0.8;
            if (kx >= x - 0.75 &&
                kx <= x + w + 0.75 &&
                ky >= y - 0.75 &&
                ky <= y + h + 0.75) {
                return key;
            }
        }
        return null;
    }
    public clientToLogical(clientX: number, clientY: number): Vec2 | null {
        const rect = this.canvas.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2)
            return null;
        const scaleX = this.canvas.width / rect.width;
        const scaleY = this.canvas.height / rect.height;
        const canvasX = (clientX - rect.left) * scaleX;
        const canvasY = (clientY - rect.top) * scaleY;
        const { offsetX, offsetY, uniformScale } = this.getViewportTransform();
        if (uniformScale <= 0.001)
            return null;
        const rawX = (canvasX - offsetX) / uniformScale;
        const rawY = (canvasY - offsetY) / uniformScale;
        return { x: rawX, y: rawY };
    }
    private computePeekTransform2D(): {
        tx: number;
        ty: number;
        rot: number;
        pivotX: number;
        pivotY: number;
    } {
        const p = Math.max(0, Math.min(1, 0));
        const isDafeiyu = false;
        const headY = this.catTopY + 0.24 * this.catHeight;
        const pivotX = this.catCenterX;
        const pivotY = headY;
        if (p <= 0.001) {
            return { tx: 0, ty: 0, rot: 0, pivotX, pivotY };
        }
        const { offsetX, offsetY, uniformScale } = this.getViewportTransform();
        const s = Math.max(0.001, uniformScale);
        const leftEdge = -offsetX / s;
        const rightEdge = (this.canvas.width - offsetX) / s;
        const topEdge = -offsetY / s;
        const bottomEdge = (this.canvas.height - offsetY) / s;
        const midY = (topEdge + bottomEdge) * 0.5;
        const extraPop = this.peekHover * 14;
        const edgeInset = 44;
        const tiltRad = 1.28;
        let goalTx = 0;
        let goalTy = 0;
        let goalRot = 0;
        {
            // Mirrored sideways wall-peek from the right edge!
            goalTx = rightEdge - 44 - extraPop - pivotX;
            goalTy = midY - pivotY;
            goalRot = -1.28;
        }
        return {
            tx: goalTx * p,
            ty: goalTy * p,
            rot: goalRot * p,
            pivotX,
            pivotY,
        };
    }
    public getCatHitZonesLogical(): {
        nose: {
            x: number;
            y: number;
            rx: number;
            ry: number;
        };
        chin: {
            x: number;
            y: number;
            rx: number;
            ry: number;
        };
        head: {
            x: number;
            y: number;
            rx: number;
            ry: number;
        };
        body: {
            x: number;
            y: number;
            rx: number;
            ry: number;
        };
        tailPts: Vec2[];
    } {
        const breath = Math.sin(this.breathPhase) * (1.0 + this.sleepAmount * 0.65);
        const headPt = this.spinePoint(0.24, breath);
        const wShift = this.faceTurnX * 0.72;
        const cos = Math.cos(this.headTilt);
        const sin = Math.sin(this.headTilt);
        const rotHead = (lx: number, ly: number): Vec2 => ({
            x: headPt.x + lx * cos - ly * sin,
            y: headPt.y + lx * sin + ly * cos,
        });
        const noseC = rotHead(wShift, 11);
        const chinC = rotHead(wShift * 0.75, 41);
        const headC = rotHead(0, -14);
        const torsoC = this.spinePoint(0.72, breath);
        return {
            nose: { x: noseC.x, y: noseC.y, rx: 34, ry: 28 },
            chin: { x: chinC.x, y: chinC.y, rx: 35, ry: 19 },
            head: { x: headC.x, y: headC.y, rx: 58, ry: 38 },
            body: { x: torsoC.x, y: torsoC.y, rx: 68, ry: 56 },
            tailPts: this.liveTailCurvePts,
        };
    }
    public hitTestCatZoneLogical(lx: number, ly: number): CatHitZone {
        const z = this.getCatHitZonesLogical();
        const inEllipse = (c: {
            x: number;
            y: number;
            rx: number;
            ry: number;
        }) => {
            const dx = (lx - c.x) / c.rx;
            const dy = (ly - c.y) / c.ry;
            return dx * dx + dy * dy <= 1.0;
        };
        if (inEllipse(z.nose))
            return 'nose';
        if (z.tailPts.length > 0) {
            const hitPts = (pts: readonly Vec2[], rad: number) => {
                for (let i = 0; i < pts.length; i++) {
                    const pt = pts[i];
                    if (Math.hypot(lx - pt.x, ly - pt.y) <= rad)
                        return true;
                    if (i > 0) {
                        const prev = pts[i - 1];
                        const dx = pt.x - prev.x;
                        const dy = pt.y - prev.y;
                        const lenSq = dx * dx + dy * dy;
                        const proj = lenSq > 1e-4 ? Math.max(0, Math.min(1, ((lx - prev.x) * dx + (ly - prev.y) * dy) / lenSq)) : 0;
                        if (Math.hypot(lx - (prev.x + dx * proj), ly - (prev.y + dy * proj)) <= rad)
                            return true;
                    }
                }
                return false;
            };
            if (hitPts(z.tailPts, 36) ||
                (this.tailLastPokePts.length > 0 && performance.now() - this.tailLastPokeAt < 3000 && hitPts(this.tailLastPokePts, 42))) {
                return 'tail';
            }
        }
        if (inEllipse(z.chin))
            return 'chin';
        if (inEllipse(z.head))
            return 'head';
        if (inEllipse(z.body))
            return 'body';
        return null;
    }
    public hitTestCatZoneAtClientPoint(clientX: number, clientY: number): CatHitZone {
        const pt = this.clientToLogical(clientX, clientY);
        if (!pt)
            return null;
        return this.hitTestCatZoneLogical(pt.x, pt.y);
    }
    public applyRemoteTap(zone: PetTapZone): void {
        if (!zone || this.privacyMode || false)
            return;
        if (zone === 'tail') {
            this.triggerTailPokeDemo();
        }
        else if (zone === 'nose' || zone === 'head' || zone === 'chin') {
            if ((zone === 'head' && true)) {
                this.wakeCat(performance.now(), 'gentle');
                this.registerPetSession(performance.now(), true);
                this.petEnergy = Math.max(this.petEnergy, 0.72);
                this.squashSpring.kick(1.2);
                this.wakeAction();
            }
            else {
                // Hover-rub handles petting/chin-scratch; direct click on face/head immediately triggers cross-eyed boop!
                this.triggerBoopDemo();
            }
        }
        else if (zone === 'body') {
            this.wakeCat(performance.now(), 'gentle');
            this.squashSpring.kick(1.8);
            if (Math.random() < 0.5)
                this.earTwitchLeft = 1;
            else
                this.earTwitchRight = 1;
            this.wakeAction();
        }
    }
    public applyRemotePet(zone: 'head' | 'chin', _petX = 0): void {
        if (this.privacyMode || false)
            return;
        const now = performance.now();
        if (zone === 'chin' && true) {
            this.chinScratchEnergy = Math.min(1.4, Math.max(this.chinScratchEnergy + 0.42, 0.92));
            this.nextHeartAt = Math.min(this.nextHeartAt, now + 140);
        }
        else {
            this.registerPetSession(now);
            this.petEnergy = Math.min(1, Math.max(this.petEnergy + 0.34, 0.72));
            if (this.petEnergy > 0.55) {
                this.hadHeartyPet = true;
            }
        }
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.isCross = false;
        this.annoy = 0;
        this.wakeAction(now);
    }
    public setDragging(dragging: boolean, velX = 0): void {
        const now = performance.now();
        const wasActive = this.isDragging || now < this.scruffDemoUntil;
        this.isDragging = Boolean(dragging);
        if (dragging) {
            this.scruffDemoUntil = -10000;
            this.wakeCat(now, 'gentle');
            this.wakeAt = -10000;
            this.isCross = false;
            this.annoy = 0;
            this.idleAct = null;
            this.curiousUntil = -10000;
            this.tailYowlStartAt = -10000;
            this.tailYowlAmount = 0;
            this.tailYowlWidth = 1;
            this.scruffDragVelX = Math.max(-2.8, Math.min(2.8, velX));
            if (!wasActive) {
                this.resetScruffShakeDetector();
                this.scruffSpring.kick(2.6);
                this.scruffSwingSpring.kick((Math.random() < 0.5 ? -1 : 1) * 1.9);
            }
            this.wakeAction(now);
        }
        else {
            this.scruffDemoUntil = -10000;
            this.scruffDragVelX = 0;
            this.resetScruffShakeDetector();
            if (wasActive && this.scruffAmount > 0.22) {
                this.onScruffLand(now);
            }
            this.wakeAction(now);
        }
    }
    public updateDragVelocity(velX: number, velY = 0): void {
        if (!this.isDragging)
            return;
        const clampedX = Math.max(-2.8, Math.min(2.8, velX));
        const clampedY = Math.max(-2.8, Math.min(2.8, velY));
        this.scruffDragVelX = this.scruffDragVelX * 0.40 + clampedX * 0.60;
        this.scruffSwingSpring.kick(-clampedX * 2.1);
        if (!this.privacyMode) {
            this.recordScruffShake(clampedX, clampedY, performance.now());
        }
        this.wakeAction();
    }
    private resetScruffShakeDetector(): void {
        this.scruffShakeXDir = 0;
        this.scruffShakeXOpp = 0;
        this.scruffShakeXTimes = [];
        this.scruffShakeYDir = 0;
        this.scruffShakeYOpp = 0;
        this.scruffShakeYTimes = [];
        this.scruffShakeLastAt = -10000;
    }
    private recordScruffShake(velX: number, velY: number, now: number): void {
        if (now - this.scruffShakeLastAt > 700) {
            this.scruffShakeXDir = 0;
            this.scruffShakeXOpp = 0;
            this.scruffShakeYDir = 0;
            this.scruffShakeYOpp = 0;
        }
        this.scruffShakeLastAt = now;
        const checkAxis = (vel: number, dir: -1 | 0 | 1, opp: number, times: number[]): {
            dir: -1 | 0 | 1;
            opp: number;
            times: number[];
            triggered: boolean;
        } => {
            const mag = Math.abs(vel);
            if (mag < 0.08)
                return { dir, opp, times, triggered: false };
            const sign: -1 | 1 = vel > 0 ? 1 : -1;
            if (dir === 0) {
                const nextOpp = opp + mag;
                if (nextOpp >= 0.80)
                    return { dir: sign, opp: 0, times, triggered: false };
                return { dir: 0, opp: nextOpp, times, triggered: false };
            }
            if (sign === dir) {
                return { dir, opp: Math.max(0, opp - mag * 0.5), times, triggered: false };
            }
            const nextOpp = opp + mag;
            if (nextOpp >= 1.15) {
                const lastTs = times.length > 0 ? times[times.length - 1] : -10000;
                const recent = times.filter((ts) => now - ts <= 2400);
                if (now - lastTs >= 90) {
                    recent.push(now);
                }
                const triggered = recent.length >= 3;
                return {
                    dir: sign,
                    opp: 0,
                    times: triggered ? recent.slice(-2) : recent,
                    triggered,
                };
            }
            return { dir, opp: nextOpp, times, triggered: false };
        };
        const rx = checkAxis(velX, this.scruffShakeXDir, this.scruffShakeXOpp, this.scruffShakeXTimes);
        this.scruffShakeXDir = rx.dir;
        this.scruffShakeXOpp = rx.opp;
        this.scruffShakeXTimes = rx.times;
        const ry = checkAxis(velY, this.scruffShakeYDir, this.scruffShakeYOpp, this.scruffShakeYTimes);
        this.scruffShakeYDir = ry.dir;
        this.scruffShakeYOpp = ry.opp;
        this.scruffShakeYTimes = ry.times;
        if (rx.triggered || ry.triggered) {
            this.triggerDizzyDemo(3800);
            this.onInteractionSync?.({ kind: 'emotion', emotion: 'dizzy', source: 'desktop' });
        }
    }
    private onScruffLand(now: number): void {
        this.wakeAction(now);
        if (now < this.dizzyUntil) {
            this.dizzyUntil = Math.max(this.dizzyUntil, now + 2800);
        }
        this.squashSpring.kick(4.6);
        this.deskHopSpring.kick(-16);
        catAudio.playSoftLand();
        const basePt = this.spinePoint(1.0, 0);
        for (const s of [-1, 1] as const) {
            this.fxParticles.push({
                kind: 'dust',
                x: basePt.x + s * 44,
                y: basePt.y - 2,
                vx: s * 42,
                vy: -16 - Math.random() * 10,
                size: 6.2,
                createdAt: now,
                lifetime: 440,
            });
        }
    }
    private shouldUseTailForKey(spec: KeySpec, targetPoint: Vec2, activelyMousing: boolean, prevAnyKeyAt: number, now: number): boolean {
        if (this.tailKeyMode === 'off' || undefined)
            return false;
        if (this.tailKeyMode === 'custom') {
            return this.tailKeyIdSet.has(spec.id);
        }
        if (this.tailKeyMode === 'edge') {
            if (EDGE_PROTECTED_WASD_IDS.has(spec.id))
                return false;
            const edgeThresholdX = this.keyboardLayout === '108'
                ? this.kbCenterX + this.kbWidth * 0.22
                : this.keyboardLayout === '98'
                    ? this.kbCenterX + this.kbWidth * 0.26
                    : this.kbCenterX + this.kbWidth * 0.34;
            return targetPoint.x >= edgeThresholdX;
        }
        // 'smart' (第三只手 · 智能忙碌时出尾):
        // 1) Both hands occupied -> tail leaps in as a real third hand for any extra key!
        let leftHeld = 0;
        let rightHeld = 0;
        let rightBusy = false;
        {
            for (const h of this.heldKeys.values()) {
                if (h.side === 'left')
                    leftHeld += 1;
                else
                    rightHeld += 1;
            }
            rightBusy =
                rightHeld > 0 || (this.rightPaw.mode === 'poke' && now - this.rightPaw.lastActiveAt < 135);
        }
        const thirdHandBusy = (activelyMousing && rightBusy) ||
            (leftHeld > 0 && rightHeld > 0) ||
            leftHeld + rightHeld >= 2;
        if (thirdHandBusy)
            return true;
        // 2) Satisfying punctuation flourish: tail slaps Enter / Numpad Enter right after typing a burst!
        if ((spec.id === 'enter' || spec.id === 'np_ent') &&
            (this.typingEnergy > 0.24 ||
                (now - prevAnyKeyAt < 450 && (this.recentKeyTimes.length >= 2 || this.lastKeySynthetic)))) {
            return true;
        }
        return false;
    }
    private syncLayoutPositions(): void {
        const isBigFish = false;
        const isAnimeChibi = false;
        if (this.keyboardLayout === '108') {
            this.logicalW = 540;
            this.logicalH = 456;
            this.catCenterX = 278;
            this.catTopY = 66;
            this.catBaseY = 292;
            this.kbCenterX = 286;
            this.kbCenterY = 346;
            this.kbWidth = 310;
            this.kbHeight = 76;
            this.kbTiltRad = (2.4 * Math.PI) / 180;
            this.mouseBaseX = 101;
            this.mouseBaseY = 332;
        }
        else if (this.keyboardLayout === '98') {
            this.logicalW = 480;
            this.logicalH = 450;
            this.catCenterX = 238;
            this.catTopY = 74;
            this.catBaseY = 300;
            this.kbCenterX = 246;
            this.kbCenterY = 347;
            this.kbWidth = 288;
            this.kbHeight = 80;
            this.kbTiltRad = (2.8 * Math.PI) / 180;
            this.mouseBaseX = 72;
            this.mouseBaseY = 330;
        }
        else {
            this.logicalW = 420;
            this.logicalH = 440;
            this.catCenterX = 196;
            this.catTopY = 82;
            this.catBaseY = 308;
            this.kbCenterX = 214;
            this.kbCenterY = 353;
            this.kbWidth = 266;
            this.kbHeight = this.keyboardLayout === 'macbook' ? 88 : 74;
            this.kbTiltRad = (3.4 * Math.PI) / 180;
            this.mouseBaseX = 54;
            this.mouseBaseY = 334;
        }
        if (!this.mouseVisible && true) {
            this.kbCenterX = this.logicalW * 0.5;
            this.catCenterX = this.logicalW * 0.5 - 6;
        }
        else
            ;
        this.peekTransform = this.computePeekTransform2D();
    }
    public setPlazaSprite2D(spec: Sprite2DSpec | null): void {
        this.plazaSprite2d.setSpec(spec);
        this.wakeAction();
    }
    public setMouseVisible(visible: boolean): void {
        const next = Boolean(visible);
        if (this.mouseVisible === next)
            return;
        this.mouseVisible = next;
        if (!next) {
            this.mouseLeftDown = false;
            this.mouseRightDown = false;
            this.mouseMiddleDown = false;
            this.mouseLeftPress = 0;
            this.mouseRightPress = 0;
            this.mouseMiddlePress = 0;
            this.mouseScrollFlash = 0;
            this.lastMouseMoveAt = -10000;
            this.lastMouseClickAt = -10000;
            this.mouseBadges.length = 0;
            if (this.leftPaw.mode === 'mouse') {
                this.leftPaw.mode = 'idle';
            }
        }
        this.syncLayoutPositions();
        this.wakeAction();
    }
    public setKeyboardConfig(layout: KeyboardLayoutId, orientation: KeyboardOrientation, white = false): void {
        this.whiteKeyboard = white && layout === 'macbook';
        const nextLayout: KeyboardLayoutId = normalizeKeyboardLayout(layout);
        const nextOrientation: KeyboardOrientation = orientation === 'viewer' ? 'viewer' : 'cat';
        const layoutChanged = this.keyboardLayout !== nextLayout;
        const orientationChanged = this.keyboardOrientation !== nextOrientation;
        this.keyboardLayout = nextLayout;
        this.keyboardOrientation = nextOrientation;
        if (orientationChanged) {
            this.mouseTargetOffsetX = -this.mouseTargetOffsetX;
            this.mouseTargetOffsetY = -this.mouseTargetOffsetY;
        }
        this.syncLayoutPositions();
        if (layoutChanged) {
            for (const anim of this.keyAnims.values()) {
                anim.pressed = false;
                anim.pressAmount = 0;
            }
            this.heldKeys.clear();
            this.catTail.heldVks.clear();
            this.catTailHeldAt.clear();
            this.leftPaw.pos = { x: this.catCenterX - 18, y: this.catBaseY };
            this.leftPaw.target = { x: this.catCenterX - 18, y: this.catBaseY };
            this.rightPaw.pos = { x: this.catCenterX + 18, y: this.catBaseY };
            this.rightPaw.target = { x: this.catCenterX + 18, y: this.catBaseY };
        }
        this.wakeAction();
    }
    // Dynamic logical proportions (65% compact = 420x440; 108-key full-size = 540x456)
    private logicalW = 420;
    private logicalH = 440;
    private lastStageCssW = 420;
    private catCenterX = 196;
    private catTopY = 82;
    private catBaseY = 308;
    private readonly catHeight = 226;
    // Mechanical keyboard deck below the sitting cat
    private kbCenterX = 214;
    private kbCenterY = 353;
    private kbWidth = 266;
    private kbHeight = 74;
    private kbTiltRad = (3.4 * Math.PI) / 180;
    // True-scale white oval mouse / optional drawing tablet to the left of keyboard + optional 2D Pro Gamepad
    private mouseVisible = true;
    private tabletStrokes: Array<{
        u: number;
        v: number;
        at: number;
        breakLine: boolean;
    }> = [];
    private mouseBaseX = 54;
    private mouseBaseY = 334;
    private mouseOffsetX = 0;
    private mouseOffsetY = 0;
    private mouseTargetOffsetX = 0;
    private mouseTargetOffsetY = 0;
    private mouseLeftDown = false;
    private mouseRightDown = false;
    private mouseMiddleDown = false;
    private mouseDownAt: Record<'left' | 'right' | 'middle', number> = {
        left: 0,
        right: 0,
        middle: 0,
    };
    private mouseLeftPress = 0;
    private mouseRightPress = 0;
    private mouseMiddlePress = 0;
    private lastMouseClickAt = -10000;
    private mouseScrollFlash = 0;
    private lastMouseMoveAt = -10000;
    private lastMouseNY = 0.5;
    private lastCursorEyeAt = -10000;
    private mouseBadges: Array<{
        id: number;
        label: string;
        color: string;
        x: number;
        y: number;
        createdAt: number;
        lifetime: number;
    }> = [];
    // Cursor & 100% live eye tracking + 2.5D head turn
    private cursorRelX = 0.5;
    private cursorRelY = 0.5;
    private hasPointerPosition = false;
    private cursorOverCat = false;
    private eyeLookX = 0;
    private eyeLookY = 0;
    private faceTurnX = 0;
    // Staggered 240Hz spring hierarchy: eyes fastest (9.5Hz near-critically damped -> liquid silky!) -> ears (5.2Hz) -> head (2.6Hz) -> spine (1.9Hz)
    private eyeXSpring = new Spring(0, 9.5, 0.96);
    private eyeYSpring = new Spring(0, 9.5, 0.96);
    private earPerkSpring = new Spring(0, 5.2, 0.36);
    private headTiltSpring = new Spring(0, 2.6, 0.62);
    private faceTurnSpring = new Spring(0, 2.9, 0.74);
    private spineLeanSpring = new Spring(0, 1.9, 0.72);
    private hunchSpring = new Spring(0, 2.0, 0.68);
    private squashSpring = new Spring(0, 2.6, 0.54);
    private curiousSpring = new Spring(0, 3.8, 0.72);
    private crossSpring = new Spring(0, 1.9, 0.86);
    private deskHopSpring = new Spring(0, 9.2, 0.34);
    private headsetSpring = new Spring(0, 5.4, 0.70);
    private scruffSpring = new Spring(0, 5.0, 0.72);
    private scruffSwingSpring = new Spring(0, 2.9, 0.24);
    private tailRecoilSpring = new Spring(0, 7.6, 0.42);
    private peekSpring = new Spring(0, 4.4, 0.72);
    private peekHoverSpring = new Spring(0, 5.8, 0.74);
    private headphonesOn = false;
    // Alive cat emotional state machine: curious (laser-pointer eyes), sleepy loaf (Zzz), idle fidgets, cross (airplane ears + tail desk-thump!)
    private lastInputAt = performance.now();
    private asleep = false;
    private sleepAmount = 0;
    private breathPhase = 0;
    private tailDriftPhase = 0;
    private wakeAt = -10000;
    private nextZAt = 0;
    private pointerSamples: Array<{
        t: number;
        dist: number;
    }> = [];
    private lastPointerSampleX: number | null = null;
    private lastPointerSampleY: number | null = null;
    private lastPointerSampleAt = -10000;
    private curiousUntil = -10000;
    private curiousAmount = 0;
    private annoy = 0;
    private lastPokeAt = -10000;
    private isCross = false;
    private crossSince = -10000;
    private crossCooldownUntil = -10000;
    private crossAmount = 0;
    private crossHuffDir: -1 | 1 = -1;
    private thumpPhase = 0;
    private thumpLift = 0;
    private thumpLash = 0;
    private lastSlamAt = -10000;
    private deskHopY = 0;
    private idleAct: IdleFidget | null = null;
    private nextIdleActAt = performance.now() + 4500;
    private fxParticles: CatFxParticle[] = [];
    // New rich idle vignettes (doze nod-off, yawn, stretch, groom face-wash, biscuit knead)
    private dozeLidClose = 0;
    private dozeNod = 0;
    private dozeJoltFired = false;
    private yawnAmount = 0;
    private stretchAmount = 0;
    private groomAmount = 0;
    private groomLickAmount = 0;
    private groomEarPressLeft = 0;
    private groomEarPressRight = 0;
    private groomSparkleSpawned = false;
    private kneadAmount = 0;
    private kneadPhase = 0;
    private waveAmount = 0;
    private wavePhase = 0;
    private cheerAmount = 0;
    private cheerPhase = 0;
    private celebrateFxSpawned = false;
    private hadHeartyPet = false;
    private petEndedAt = -10000;
    private yawnDoneThisIdle = false;
    private dozeDoneThisIdle = false;
    // New interactive states: scruffed drag + body-zone boop / chin scratch / tail poke
    private isDragging = false;
    private scruffDemoUntil = -10000;
    private scruffAmount = 0;
    private scruffSwing = 0;
    private scruffDragVelX = 0;
    private dizzyUntil = -10000;
    private dizzyAmount = 0;
    private dizzyPhase = 0;
    private dizzyWobblePhase = 0;
    private dizzyStarPhase = 0;
    private lastDizzySfxAt = -10000;
    private scruffShakeXDir: -1 | 0 | 1 = 0;
    private scruffShakeXOpp = 0;
    private scruffShakeXTimes: number[] = [];
    private scruffShakeYDir: -1 | 0 | 1 = 0;
    private scruffShakeYOpp = 0;
    private scruffShakeYTimes: number[] = [];
    private scruffShakeLastAt = -10000;
    private boopStartAt = -10000;
    private boopUntil = -10000;
    private boopAmount = 0;
    private boopCrossEye = 0;
    private boopSneezeFired = false;
    private boopShake = 0;
    private chinScratchEnergy = 0;
    private companionPurrUntil = -10000;
    private chinAmount = 0;
    private habitChinAnticipate = false;
    private habitTailGuard = false;
    private chinHoverSince = -10000;
    private tailGuardAmount = 0;
    private nextHeartAt = 0;
    private tailRecoil = 0;
    private tailGlanceUntil = -10000;
    private tailGlanceAmount = 0;
    private tailPokeTimes: number[] = [];
    private tailLastPokePts: Vec2[] = [];
    private tailLastPokeAt = -10000;
    private tailYowlStartAt = -10000;
    private tailYowlAmount = 0;
    private tailYowlWidth = 1;
    private liveTailCurvePts: Vec2[] = [];
    private peekHover = 0;
    private peekTransform = { tx: 0, ty: 0, rot: 0, pivotX: 196, pivotY: 136 };
    // Spine-shear deformation state (exact measured flexible cat spine + playful typing body/head sway!)
    private spineLean = 0; // -1 (mouse lean: head shifts -46px left while hips stay anchored!) .. +1
    private headTilt = 0;
    private typingHunch = 0; // 0..1 lowers head & rounds posture slightly when typing
    private typingSway = 0; // -1..+1 lively left-right torso & head sway while typing!
    private typingSwayVel = 0;
    private typingGroovePhase = 0;
    private lastKeyBias = 0;
    private strikeRock = 0;
    private strikeRockVel = 0;
    private bodyBob = 0;
    private kbBounce = 0;
    // Blinking, petting, ear micro-twitch, typing rhythm
    private nextBlinkAt = 2.8;
    private blinkProgress = 0;
    private isBlinking = false;
    private lastPetCursorX: number | null = null;
    private lastPetCursorY: number | null = null;
    private petAnchorX: number | null = null;
    private petAnchorY: number | null = null;
    private petStrokeDirX = 0;
    private petStrokeDirY = 0;
    private petStrokeTravel = 0;
    private petReverseTravel = 0;
    private petStrokeCount = 0;
    private lastPetMoveAt = -10000;
    private petEnergy = 0;
    private petSessionId = 0;
    private lastPetContactAt = -10000;
    private registerPetSession(now: number, discrete = false): void {
        if (discrete || now - this.lastPetContactAt > 900)
            this.petSessionId++;
        this.lastPetContactAt = now;
    }
    private squintAmount = 0;
    private earTwitchLeft = 0;
    private earTwitchRight = 0;
    private recentKeyTimes: number[] = [];
    private typingEnergy = 0;
    private lastAnyKeyAt = -10000;
    private lastRealKeyAt = -10000;
    private lastKeySynthetic = false;
    // Paws & continuous held-key tracking (Fixes #3)
    private leftPaw: PawState;
    private rightPaw: PawState;
    private lastSpacePaw: 'left' | 'right' = 'left';
    private heldKeys = new Map<number, {
        side: 'left' | 'right';
        specId: string;
        x: number;
        y: number;
        at: number;
    }>();
    private catTailHeldAt = new Map<number, number>();
    // Keys & bubbles
    private keyAnims = new Map<string, KeyAnim>();
    private bubbles: KeyBubble[] = [];
    private nextBubbleId = 1;
    private fpsCap = 0;
    private sleepTrimSent = false;
    public onDeepSleep: (() => void) | null = null;
    public onInteractionSync: ((ev: PetInteractionEvent) => void) | null = null;
    public setFpsCap(cap: number): void {
        this.fpsCap = cap === 30 ? 30 : cap === 60 ? 60 : 0;
    }
    constructor(canvas: HTMLCanvasElement, options?: {
        embedded?: boolean;
        allowDeepSleepFreeze?: boolean;
    }) {
        this.canvas = canvas;
        this.embedded = Boolean(options?.embedded);
        this.allowDeepSleepFreeze =
            options?.allowDeepSleepFreeze !== undefined ? Boolean(options.allowDeepSleepFreeze) : !this.embedded;
        // On macOS WKWebView, opting the compact 2D pet canvas out of WebKit GPU acceleration via
        // `willReadFrequently: true` keeps rendering on lean CPU CoreGraphics bitmaps (<1 ms/frame on
        // Apple Silicon) and avoids GPU-process RemoteImageBuffer / IOSurface / Metal buildup (#161).
        const ctx = canvas.getContext('2d');
        if (!ctx)
            throw new Error('Could not initialize 2D canvas context');
        this.ctx = ctx;
        for (const layout of Object.values(KEYBOARD_LAYOUTS)) {
            for (const k of layout.keys) {
                if (!this.keyAnims.has(k.id)) {
                    this.keyAnims.set(k.id, { pressed: false, pressAmount: 0, lastHitAt: -10000 });
                }
            }
        }
        this.leftPaw = {
            side: 'left',
            shoulderNormY: 0.65,
            shoulderHalfX: -43,
            pos: { x: this.catCenterX - 18, y: this.catBaseY },
            vel: { x: 0, y: 0 },
            target: { x: this.catCenterX - 18, y: this.catBaseY },
            mode: 'idle',
            idleWeight: 1,
            curlWeight: 0,
            pokeTime: 1,
            impactSquash: 0,
            lastActiveAt: -10000,
            smears: [],
        };
        this.rightPaw = {
            side: 'right',
            shoulderNormY: 0.65,
            shoulderHalfX: 43,
            pos: { x: this.catCenterX + 18, y: this.catBaseY },
            vel: { x: 0, y: 0 },
            target: { x: this.catCenterX + 18, y: this.catBaseY },
            mode: 'idle',
            idleWeight: 1,
            curlWeight: 0,
            pokeTime: 1,
            impactSquash: 0,
            lastActiveAt: -10000,
            smears: [],
        };
        this.plazaSprite2d.setOnImageReady(() => this.wakeAction());
        this.resize();
        window.addEventListener('resize', () => this.resize());
    }
    public resize(): void {
        // Cap macOS 2D backing store at 1.5x DPR (44% smaller pixel/IOSurface footprint on Retina
        // while keeping vector paths and key legends crisp, matching 3D mode's 1.25x DPR cap, #161).
        const maxDpr = 2;
        const dpr = Math.min(2, Math.max(window.devicePixelRatio || 1, 1));
        const parent = this.canvas.parentElement;
        const cssW = Math.max(1, this.embedded
            ? (this.canvas.clientWidth || 420)
            : (parent?.clientWidth || this.canvas.clientWidth || window.innerWidth));
        this.lastStageCssW = cssW;
        const cssH = Math.max(1, this.embedded
            ? (this.canvas.clientHeight || 440)
            : (parent?.clientHeight || this.canvas.clientHeight || window.innerHeight));
        const nextW = Math.round(cssW * dpr);
        const nextH = Math.round(cssH * dpr);
        if (this.canvas.width !== nextW || this.canvas.height !== nextH) {
            this.canvas.width = nextW;
            this.canvas.height = nextH;
            this.clearGradCache();
        }
        this.wakeAction();
    }
    public start(): void {
        this.running = true;
        this.hibernated = false;
        if (this.displaySleeping)
            return;
        if (this.rafId !== null || this.idleFrameTimer !== null)
            return;
        const now = performance.now();
        this.lastTime = now;
        this.lastActionAt = now;
        this.lastAmbientAt = now;
        this.deepSleepSinceMs = 0;
        this.lastRenderMs = 0;
        this.lastRenderPerfMs = 0;
        this.directRafPrevMs = 0;
        this.pacingTier = 'action';
        this.rafId = requestAnimationFrame(this.renderFrame);
    }
    public stop(): void {
        this.running = false;
        this.hibernated = false;
        if (this.rafId !== null)
            cancelAnimationFrame(this.rafId);
        if (this.idleFrameTimer !== null)
            window.clearTimeout(this.idleFrameTimer);
        this.rafId = null;
        this.idleFrameTimer = null;
        this.pacingTier = 'action';
        this.deepSleepSinceMs = 0;
        this.directRafPrevMs = 0;
        this.lastRenderMs = 0;
        this.lastRenderPerfMs = 0;
    }
    public setDisplaySleeping(sleeping: boolean): void {
        const next = Boolean(sleeping);
        if (this.displaySleeping === next)
            return;
        this.displaySleeping = next;
        if (next) {
            if (this.rafId !== null)
                cancelAnimationFrame(this.rafId);
            if (this.idleFrameTimer !== null)
                window.clearTimeout(this.idleFrameTimer);
            this.rafId = null;
            this.idleFrameTimer = null;
            this.directRafPrevMs = 0;
            this.releaseOffscreenCaches();
        }
        else if (this.running && this.rafId === null && this.idleFrameTimer === null) {
            this.hibernated = false;
            this.lastTime = performance.now();
            this.lastRenderMs = 0;
            this.lastRenderPerfMs = 0;
            this.directRafPrevMs = 0;
            this.rafId = requestAnimationFrame(this.renderFrame);
        }
    }
    private clearGradCache(): void {
        if (this.gradCache.size > 0) {
            this.gradCache.clear();
        }
    }
    private releaseOffscreenCaches(): void {
        if (this.kbCacheCanvas) {
            this.kbCacheCanvas.width = 0;
            this.kbCacheCanvas.height = 0;
            this.kbCacheCanvas = null;
            this.kbCacheKey = '';
        }
        this.clearGradCache();
    }
    private cachedLinearGradient(key: string, x0: number, y0: number, x1: number, y1: number, stops: readonly [
        number,
        string
    ][]): CanvasGradient {
        const cached = this.gradCache.get(key);
        if (cached)
            return cached;
        if (this.gradCache.size >= 64) {
            this.gradCache.clear();
        }
        const g = this.ctx.createLinearGradient(x0, y0, x1, y1);
        for (let i = 0; i < stops.length; i++) {
            g.addColorStop(stops[i][0], stops[i][1]);
        }
        this.gradCache.set(key, g);
        return g;
    }
    private getNightLampHandle2D(): Vec2 {
        const baseX = Math.max(40, this.mouseBaseX - 2);
        const baseY = this.mouseBaseY + 52;
        const scale = 0.72;
        const anchorX = baseX + 18 * 0.72;
        const anchorY = baseY - 86 * 0.72;
        const chainLen = (34 + 0 * 20) * 0.72;
        const swing = 0 + 0 * 0.14;
        return {
            x: anchorX + Math.sin(swing) * chainLen,
            y: anchorY + Math.cos(swing) * chainLen + 4 * 0.72,
        };
    }
    private computePacingTier(now: number): RenderPacingTier {
        const wakeElapsed = now - this.wakeAt;
        const peekTransitioning = Math.abs(this.peekSpring.v) > 0.02;
        // Keep 60 FPS through paw retraction and idle/curl blend so mouse->idle never freezes mid-fade (#126)
        const pawAnimating = this.plazaSprite2d.isAnimating() ||
            (this.leftPaw.idleWeight > 0.01 && this.leftPaw.idleWeight < 0.99) ||
            (this.rightPaw.idleWeight > 0.01 && this.rightPaw.idleWeight < 0.99) ||
            (this.leftPaw.curlWeight > 0.01 && this.leftPaw.curlWeight < 0.99) ||
            (this.rightPaw.curlWeight > 0.01 && this.rightPaw.curlWeight < 0.99) ||
            this.leftPaw.smears.length > 0 ||
            this.rightPaw.smears.length > 0 ||
            Math.hypot(this.leftPaw.pos.x - this.leftPaw.target.x, this.leftPaw.pos.y - this.leftPaw.target.y) > 1.5 ||
            Math.hypot(this.rightPaw.pos.x - this.rightPaw.target.x, this.rightPaw.pos.y - this.rightPaw.target.y) > 1.5;
        const is2dCat = true;
        const dafeiyuAnimating = false;
        const catBodySettling = !this.asleep && true &&
            this.idleAct === null &&
            (Math.abs(this.spineLeanSpring.v) > 0.04 || Math.abs(this.headTiltSpring.v) > 0.04);
        const mouseAge = (this.mouseVisible || false) && this.lastMouseMoveAt > 0
            ? now - this.lastMouseMoveAt
            : -1;
        // 100ms pre-return VSync warm-up window guarantees frame 0 of return-to-rest starts at 60 FPS (#234)
        const mouseReturnWarmup = mouseAge >= 0 &&
            (mouseAge >= 2120 && mouseAge <= 2280);
        const hasActiveAction = now - this.lastActionAt < 2200 ||
            pawAnimating || false ||
            catBodySettling ||
            mouseReturnWarmup ||
            this.heldKeys.size > 0 ||
            this.catTail.heldVks.size > 0 ||
            this.catTail.reach > 0.02 ||
            this.mouseLeftDown ||
            this.mouseRightDown ||
            this.mouseMiddleDown ||
            this.tabletStrokes.length > 0 || false ||
            this.bubbles.length > 0 ||
            this.mouseBadges.length > 0 ||
            this.petEnergy > 0.12 ||
            this.isCross ||
            this.crossAmount > 0.03 ||
            now < this.curiousUntil ||
            this.curiousAmount > 0.02 ||
            this.isDragging ||
            now < this.scruffDemoUntil ||
            this.scruffAmount > 0.02 ||
            this.dizzyAmount > 0.02 ||
            this.boopAmount > 0.02 ||
            this.chinAmount > 0.02 ||
            this.tailRecoil > 0.02 ||
            this.tailGlanceAmount > 0.02 ||
            this.tailYowlAmount > 0.02 || false || false || false || false ||
            peekTransitioning ||
            (this.sleepAmount > 0.02 && this.sleepAmount < 0.98) ||
            (this.privacyClose > 0.01 && this.privacyClose < 0.99) ||
            (this.privacyMode && now - this.privacyTypingAt < 450) ||
            (wakeElapsed >= 0 && wakeElapsed < 650) ||
            Math.abs(this.deskHopY) > 0.15 ||
            Math.abs(this.headsetSpring.v) > 0.02 ||
            Math.abs(this.headsetSpring.x - (this.headphonesOn ? 1 : 0)) > 0.01 || false || false ||
            this.waveAmount > 0.02 ||
            this.cheerAmount > 0.02 || false ||
            Math.abs(0) > 0.008 ||
            now < this.companionPurrUntil ||
            this.fxParticles.some((fx) => fx.kind !== 'z');
        if (hasActiveAction)
            return 'action';
        if (this.sleepAmount > 0.95)
            return 'sleep';
        const hasAmbientMotion = now - this.lastAmbientAt < 1800 ||
            this.idleAct !== null || false ||
            this.yawnAmount > 0.02 ||
            this.stretchAmount > 0.02 ||
            this.groomAmount > 0.02 ||
            this.kneadAmount > 0.02 ||
            Math.abs(this.dozeNod) > 0.02 ||
            (this.peekHover > 0.01 && this.peekHover < 0.99) ||
            Math.abs(this.peekHoverSpring.v) > 0.02 || false ||
            this.isBlinking ||
            Math.abs(this.eyeXSpring.v) > 0.02 ||
            Math.abs(this.eyeYSpring.v) > 0.02 ||
            Math.abs(this.faceTurnSpring.v) > 0.05;
        if (hasAmbientMotion)
            return 'ambient';
        return 'idle';
    }
    private getAmbientFrameMs(): number {
        return 44;
    }
    private getIdleFrameMs(): number {
        return 66;
    }
    private getDeepSleepZeroFpsAfterMs(): number {
        return 120000;
    }
    private getTargetIntervalMs(tier: RenderPacingTier, eco30: boolean, now = performance.now()): number {
        switch (tier) {
            case 'action':
                return eco30 ? 33.33 : 16.67;
            case 'ambient':
                return this.getAmbientFrameMs();
            case 'idle':
                return this.getIdleFrameMs();
            case 'sleep': {
                const sleepDur = this.deepSleepSinceMs > 0 ? Math.max(0, now - this.deepSleepSinceMs) : 0;
                const hibernateAfter = 75000;
                if (sleepDur >= 75000)
                    return 500;
                if (sleepDur >= 20000)
                    return 250;
                return 100;
            }
        }
    }
    private scheduleNextFrame(tier: RenderPacingTier, sleepMs: number): void {
        this.rafId = null;
        this.pacingTier = tier;
        if (!this.running || this.displaySleeping)
            return;
        if (this.idleFrameTimer !== null) {
            window.clearTimeout(this.idleFrameTimer);
        }
        this.idleFrameTimer = window.setTimeout(() => {
            this.idleFrameTimer = null;
            if (!this.running || this.displaySleeping)
                return;
            this.rafId = requestAnimationFrame(this.renderFrame);
        }, sleepMs);
    }
    private readonly renderFrame = (now: number): void => {
        if (!this.running || this.displaySleeping) {
            this.rafId = null;
            return;
        }
        const frameId = this.rafId;
        const workStart = performance.now();
        // Continuously adapt to VRR / ProMotion (24-120Hz) and display switches:
        // if direct rAF ever observes >=2 short intervals (<13.5ms), lock vsyncMs down immediately
        // so 120-240Hz displays never run uncapped even if startup happened at 60Hz (#59).
        if (this.directRafPrevMs > 0) {
            const gap = now - this.directRafPrevMs;
            if (gap >= 3.2 && gap <= 25) {
                if (gap < 13.5) {
                    this.highRefreshHits = Math.min(4, this.highRefreshHits + 1);
                    if (this.highRefreshHits >= 2) {
                        this.vsyncMs = Math.min(this.vsyncMs, gap);
                    }
                }
                else {
                    this.highRefreshHits = Math.max(0, this.highRefreshHits - 1);
                    if (this.highRefreshHits === 0) {
                        this.vsyncMs = this.vsyncSamples === 0 ? gap : this.vsyncMs * 0.75 + gap * 0.25;
                    }
                }
                if (this.vsyncSamples < 8) {
                    this.vsyncSamples += 1;
                }
            }
        }
        const gameEcoActive = this.gameActive && this.fpsCap !== 60;
        const eco30 = gameEcoActive || this.fpsCap === 30;
        const preTier = this.computePacingTier(now);
        if (preTier === 'sleep') {
            if (this.deepSleepSinceMs === 0)
                this.deepSleepSinceMs = now;
        }
        else {
            this.deepSleepSinceMs = 0;
        }
        const sleepTargetMs = preTier === 'sleep' ? this.getTargetIntervalMs('sleep', eco30, now) : 100;
        const ambientTargetMs = this.getAmbientFrameMs();
        const idleTargetMs = this.getIdleFrameMs();
        const minIntervalMs = preTier === 'action'
            ? eco30
                ? Math.max(20, 33.33 - this.vsyncMs * 0.45)
                : this.vsyncMs < 13.5
                    ? Math.max(10, 16.67 - this.vsyncMs * 0.45)
                    : 0
            : preTier === 'ambient'
                ? Math.max(36, ambientTargetMs - 8)
                : preTier === 'idle'
                    ? Math.max(56, idleTargetMs - 10)
                    : Math.round(sleepTargetMs * 0.85);
        if (this.lastRenderMs > 0 && minIntervalMs > 0) {
            const sinceLast = now - this.lastRenderMs;
            if (sinceLast >= 0 && sinceLast < minIntervalMs) {
                if (preTier === 'action' && !gameEcoActive) {
                    // Stay VSync-locked on rAF during active typing/animation (eliminates Windows 15.6ms setTimeout 33/50ms stutter!)
                    this.pacingTier = 'action';
                    this.directRafPrevMs = now;
                    this.rafId = requestAnimationFrame(this.renderFrame);
                }
                else {
                    const preTargetMs = preTier === 'action' && gameEcoActive ? 42 : this.getTargetIntervalMs(preTier, eco30, now);
                    const remainingMs = preTargetMs - sinceLast;
                    this.directRafPrevMs = 0;
                    this.scheduleNextFrame(preTier, Math.max(4, Math.round(remainingMs - this.vsyncMs * 0.35)));
                }
                return;
            }
        }
        const maxDt = preTier === 'sleep' ? 0.55 : 0.05;
        const dt = Math.min(maxDt, Math.max(0.001, (now - this.lastTime) / 1000));
        this.lastTime = now;
        this.lastRenderMs = now;
        this.lastRenderPerfMs = workStart;
        this.update(dt, now);
        this.render();
        this.onAfterRender?.();
        if (this.rafId !== frameId)
            return;
        if (this.sleepAmount > 0.96) {
            if (!this.sleepTrimSent) {
                this.sleepTrimSent = true;
                this.onDeepSleep?.();
            }
        }
        else if (this.sleepAmount < 0.2) {
            this.sleepTrimSent = false;
        }
        // 4-tier adaptive frame pacing:
        // - Full action (typing, clicking, scrolling, petting, scruff/boop/chin/tail/peek slides, agent/mood bursts): 60 FPS (30 FPS eco)
        //   * 60Hz normal: native direct rAF (0 timer jitter)
        //   * 120-240Hz / ProMotion VRR normal: 60 FPS paced cap
        // - Ambient cursor-gaze / mouse follow / idle vignettes / peek hover pop-out: ~23 FPS (44ms, matches 33-45ms IPC cadence)
        // - Idle awake (including calmly settled edge-peek): ~15 FPS (66ms)
        // - Deep sleep: progressive 10 FPS (first 30s) -> 4 FPS (30s-5min) -> 2 FPS (5-10min) -> 0 FPS freeze (>=10min, #161)
        const tier = this.computePacingTier(now);
        if (tier === 'sleep') {
            if (this.deepSleepSinceMs === 0)
                this.deepSleepSinceMs = now;
            const sleepDur = Math.max(0, now - this.deepSleepSinceMs);
            if (this.allowDeepSleepFreeze &&
                sleepDur >= this.getDeepSleepZeroFpsAfterMs() &&
                this.sleepAmount > 0.98 &&
                this.fxParticles.length === 0 &&
                this.bubbles.length === 0 &&
                this.mouseBadges.length === 0) {
                this.rafId = null;
                this.idleFrameTimer = null;
                this.directRafPrevMs = 0;
                this.pacingTier = 'sleep';
                this.hibernated = true;
                this.releaseOffscreenCaches();
                this.onDeepSleep?.();
                return;
            }
        }
        else {
            this.deepSleepSinceMs = 0;
        }
        if (tier === 'action' && !gameEcoActive) {
            // Pure VSync-locked rAF pacing while active: 30 FPS eco and high-Hz 60 FPS cap skip frames
            // cleanly at top of renderFrame without Windows unfocused setTimeout 15.6ms quantization jitter.
            this.pacingTier = 'action';
            this.directRafPrevMs = now;
            this.rafId = requestAnimationFrame(this.renderFrame);
            return;
        }
        this.directRafPrevMs = 0;
        const workMs = performance.now() - workStart;
        const targetMs = tier === 'action' && gameEcoActive
            ? 42
            : this.getTargetIntervalMs(tier, eco30, now);
        const sleepMs = Math.max(tier === 'action' && gameEcoActive ? 8 : 4, Math.round(targetMs - workMs - this.vsyncMs * 0.35));
        // Pause after drawing so even a slow frame leaves CPU headroom on older hardware (Fixes #9)
        // and releases VSync rAF between frames during heavy GPU / CAD / game foreground apps (#152).
        this.scheduleNextFrame(tier, sleepMs);
    };
    private wakeAction(now = performance.now()): void {
        this.lastActionAt = Math.max(this.lastActionAt, now);
        this.lastAmbientAt = Math.max(this.lastAmbientAt, now);
        this.deepSleepSinceMs = 0;
        if (this.hibernated) {
            this.hibernated = false;
            if (this.running && !this.displaySleeping && this.rafId === null && this.idleFrameTimer === null) {
                this.lastTime = now;
                this.lastRenderMs = 0;
                this.lastRenderPerfMs = 0;
                this.directRafPrevMs = 0;
                this.pacingTier = 'action';
                this.rafId = requestAnimationFrame(this.renderFrame);
            }
            return;
        }
        // Interrupt slower ambient/idle/sleep timers immediately on real action,
        // without defeating active 60/30 FPS action pacing timers.
        if (this.idleFrameTimer === null || this.pacingTier === 'action')
            return;
        window.clearTimeout(this.idleFrameTimer);
        this.idleFrameTimer = null;
        this.pacingTier = 'action';
        if (this.running && !this.displaySleeping) {
            this.rafId = requestAnimationFrame(this.renderFrame);
        }
    }
    private wakeAmbient(now = performance.now()): void {
        this.lastAmbientAt = Math.max(this.lastAmbientAt, now);
        this.deepSleepSinceMs = 0;
        if (this.hibernated) {
            this.hibernated = false;
            if (this.running && !this.displaySleeping && this.rafId === null && this.idleFrameTimer === null) {
                this.lastTime = now;
                this.lastRenderMs = 0;
                this.lastRenderPerfMs = 0;
                this.directRafPrevMs = 0;
                this.pacingTier = 'ambient';
                this.rafId = requestAnimationFrame(this.renderFrame);
            }
            return;
        }
        // Never defeat active action or ambient pacing timers on high-Hz cursor storms;
        // only promote out of slow idle/sleep timers once an ambient frame interval has elapsed.
        if (this.idleFrameTimer === null ||
            this.pacingTier === 'action' ||
            this.pacingTier === 'ambient') {
            return;
        }
        if (now - this.lastRenderPerfMs < this.getAmbientFrameMs() - 6)
            return;
        window.clearTimeout(this.idleFrameTimer);
        this.idleFrameTimer = null;
        this.pacingTier = 'ambient';
        if (this.running && !this.displaySleeping) {
            this.rafId = requestAnimationFrame(this.renderFrame);
        }
    }
    private pokeAnnoy(amount: number, now: number): void {
        if (this.privacyMode)
            return;
        if (this.isCross || now < this.crossCooldownUntil)
            return;
        this.annoy = Math.max(0, Math.min(1, this.annoy + amount));
        this.lastPokeAt = now;
    }
    private wakeCat(now = performance.now(), mode: 'gentle' | 'abrupt' = 'gentle', highActivity = true): void {
        const wasAsleep = this.asleep;
        const recentlyWoken = wasAsleep || this.sleepAmount >= 0.45 || now - this.wakeAt < 1200;
        if (highActivity || recentlyWoken) {
            this.wakeAction(now);
        }
        else {
            this.wakeAmbient(now);
        }
        if (wasAsleep) {
            this.wakeAt = now;
        }
        this.asleep = false;
        this.lastInputAt = now;
        this.idleAct = null;
        this.scruffDemoUntil = -10000;
        this.yawnDoneThisIdle = false;
        this.dozeDoneThisIdle = false;
        this.nextIdleActAt = now + 4200 + Math.random() * 4200;
        if (mode === 'abrupt' &&
            recentlyWoken && true &&
            !this.privacyMode &&
            this.petEnergy < 0.15 &&
            !this.isCross) {
            // Grumpy wake-up ("起床气"): ~3.2s airplane ears + 3-beat tail desk-thump when rudely jolted from sleep!
            this.isCross = true;
            this.crossSince = now;
            this.crossHuffDir = this.cursorRelX >= 0.5 ? -1 : 1;
            this.thumpPhase = 0;
            this.curiousUntil = -10000;
            this.annoy = Math.max(this.annoy, 0.44);
            this.lastPokeAt = now - 1200;
            this.wakeAt = -10000;
        }
    }
    private recordPointerSpeed(nx: number, ny: number, now: number): void {
        if (this.privacyMode)
            return;
        const gapMs = now - this.lastPointerSampleAt;
        if (this.lastPointerSampleX !== null &&
            this.lastPointerSampleY !== null &&
            gapMs > 0 &&
            gapMs <= 140) {
            const dist = Math.hypot(nx - this.lastPointerSampleX, ny - this.lastPointerSampleY);
            if (dist > 0.0015 && dist < 0.45) {
                this.pointerSamples.push({ t: now, dist });
            }
        }
        this.lastPointerSampleX = nx;
        this.lastPointerSampleY = ny;
        this.lastPointerSampleAt = now;
    }
    /** Interactive demo trigger: immediately shows airplane ears + 3-beat grumpy tail desk-thump! */
    public triggerCrossDemo(): void {
        const now = performance.now();
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.curiousUntil = -10000;
        this.idleAct = null;
        this.boopUntil = -10000;
        this.boopAmount = 0;
        this.boopCrossEye = 0;
        this.dizzyUntil = -10000;
        this.dizzyAmount = 0;
        this.petEnergy = 0;
        this.squintAmount = 0;
        this.chinScratchEnergy = 0;
        this.chinAmount = 0;
        this.resetPetStrokes();
        this.crossCooldownUntil = -10000;
        this.annoy = 1.0;
        this.lastPokeAt = now;
        this.isCross = true;
        this.crossSince = now;
        this.crossHuffDir = this.cursorRelX >= 0.5 ? -1 : 1;
        this.thumpPhase = 0;
        this.crossSpring.kick(2.6);
        this.earPerkSpring.kick(-1.8);
        this.wakeAction(now);
    }
    /** AI Companion trigger: cozy happy squint + soft blush celebration (without requiring cursor hover). */
    public triggerHappyDemo(durationMs = 2600): void {
        const now = performance.now();
        this.registerPetSession(now, true);
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.isCross = false;
        this.annoy = 0;
        this.curiousUntil = -10000;
        this.petEnergy = Math.max(this.petEnergy, Math.min(3.5, 0.8 + durationMs / 1000));
    }
    /** AI Companion trigger: gently wakes up the cat from sleep and clears transient expressions. */
    public triggerWakeDemo(): void {
        const now = performance.now();
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.isCross = false;
        this.annoy = 0;
        this.curiousUntil = -10000;
        this.idleAct = null;
        this.boopUntil = -10000;
        this.boopAmount = 0;
        this.boopCrossEye = 0;
        this.dizzyUntil = -10000;
        this.dizzyAmount = 0;
        this.petEnergy = 0;
        this.squintAmount = 0;
        this.chinScratchEnergy = 0;
        this.chinAmount = 0;
        this.tailYowlStartAt = -10000;
        this.tailYowlAmount = 0;
        this.tailYowlWidth = 1;
        this.wakeAction(now);
    }
    /** Interactive dizzy trigger: spinning spiral eyes + orbiting golden stars + wobbly head! */
    public triggerDizzyDemo(durationMs = 3800): void {
        if (this.privacyMode)
            return;
        const now = performance.now();
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.isCross = false;
        this.annoy = 0;
        this.idleAct = null;
        this.curiousUntil = -10000;
        this.boopUntil = -10000;
        this.boopAmount = 0;
        this.boopCrossEye = 0;
        this.petEnergy = 0;
        this.squintAmount = 0;
        this.chinScratchEnergy = 0;
        this.chinAmount = 0;
        this.yawnAmount = 0;
        this.tailYowlStartAt = -10000;
        this.tailYowlAmount = 0;
        this.tailYowlWidth = 1;
        this.stretchAmount = 0;
        this.groomAmount = 0;
        this.kneadAmount = 0;
        this.resetPetStrokes();
        this.dizzyUntil = Math.max(this.dizzyUntil, now + durationMs);
        this.headTiltSpring.kick((Math.random() < 0.5 ? -1 : 1) * 1.45);
        this.earTwitchLeft = 1;
        this.earTwitchRight = 1;
        if (now - this.lastDizzySfxAt > 2400) {
            this.lastDizzySfxAt = now;
            catAudio.playDizzy();
        }
        this.wakeAction(now);
    }
    /** Interactive demo trigger: nose boop -> adorable cross-eyed stare + tiny kitten sneeze! */
    public triggerBoopDemo(): void {
        if (this.privacyMode)
            return;
        const now = performance.now();
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.isCross = false;
        this.annoy = 0;
        this.idleAct = null;
        this.curiousUntil = -10000;
        // Immediately clear petting / chin-scratch / squint / dizzy so cross-eyes are always wide open & crisp!
        this.petEnergy = 0;
        this.squintAmount = 0;
        this.chinScratchEnergy = 0;
        this.chinAmount = 0;
        this.dizzyUntil = -10000;
        this.dizzyAmount = 0;
        this.yawnAmount = 0;
        this.tailYowlStartAt = -10000;
        this.tailYowlAmount = 0;
        this.tailYowlWidth = 1;
        this.stretchAmount = 0;
        this.groomAmount = 0;
        this.kneadAmount = 0;
        this.resetPetStrokes();
        this.boopStartAt = now;
        this.boopUntil = now + 1650;
        this.boopSneezeFired = false;
        this.squashSpring.kick(-1.5);
        this.headTiltSpring.kick((Math.random() < 0.5 ? -1 : 1) * 1.15);
        this.earTwitchLeft = 1;
        this.earTwitchRight = 1;
        catAudio.playBoopSneeze();
        this.wakeAction(now);
    }
    /** Interactive demo trigger: poke tail -> instant recoil tuck + suspicious side-eye (3x within 6s = grumpy!) */
    public triggerTailPokeDemo(): void {
        if (this.privacyMode)
            return;
        const now = performance.now();
        this.wakeCat(now, 'gentle');
        this.wakeAt = -10000;
        this.idleAct = null;
        this.curiousUntil = -10000;
        this.tailPokeTimes = this.tailPokeTimes.filter((t) => now - t < 6000);
        if (this.tailPokeTimes.length === 0 || this.tailRecoilSpring.x < 0.25) {
            this.tailLastPokePts = this.liveTailCurvePts.map((p) => ({ x: p.x, y: p.y }));
        }
        this.tailLastPokeAt = now;
        this.tailPokeTimes.push(now);
        this.tailRecoilSpring.kick(5.2);
        this.tailGlanceUntil = now + 1550;
        this.earTwitchRight = 1;
        this.squashSpring.kick(-0.9);
        const tip = this.liveTailCurvePts[this.liveTailCurvePts.length - 1] ?? {
            x: this.catCenterX + 110,
            y: this.catBaseY - 40,
        };
        this.fxParticles.push({
            kind: 'sparkle',
            x: tip.x,
            y: tip.y - 8,
            vx: 14,
            vy: -26,
            size: 10,
            createdAt: now,
            lifetime: 420,
        });
        if (this.tailPokeTimes.length >= 3) {
            this.tailPokeTimes = [];
            this.tailYowlStartAt = now;
            catAudio.playTailFlick(true, () => {
                const ts = performance.now();
                this.tailYowlStartAt = ts;
                this.wakeAction(ts);
            });
            this.triggerCrossDemo();
        }
        else {
            catAudio.playTailFlick(false);
        }
        this.wakeAction(now);
    }
    // ---- Flexible spine coordinate system (exact match to measured 0.3s -> 2.2s shear!) ----
    private spinePoint(t: number, breath: number): Vec2 {
        // t in [0..1]: 0 = ear tips, 1 = seated base on desk
        const u = Math.max(0, Math.min(1, 1 - t)); // 0 at hips, 1 at head
        const shearCurve = u * u * (3 - 2 * u); // smoothstep from hips up to head!
        // Measured mouse-lean shift (-46px at head) + lively typing left-right body/head sway (+-25px)!
        const leanAmp = this.keyboardLayout === '108' ? 76 : this.keyboardLayout === '98' ? 62 : 46;
        const scruffSwingX = this.scruffAmount * this.scruffSwing * 30 * Math.pow(Math.max(0, t - 0.14), 1.3);
        const peekCalm = 1 - Math.max(0, Math.min(1, 0));
        const leanX = (this.spineLean * leanAmp + this.typingSway * 25 + this.strikeRock * 10) * shearCurve * peekCalm +
            scruffSwingX;
        const swayDipY = Math.abs(this.typingSway) * 4.0 * shearCurve;
        const sleepSinkY = this.sleepAmount * 16.5 * shearCurve;
        const squashDipY = this.squashSpring.x * 6.5 * shearCurve;
        const dozeDropY = this.dozeNod * 15.5 * shearCurve;
        const yawnLiftY = -(this.yawnAmount * 6.5 + this.tailYowlAmount * 3.8) * shearCurve;
        const chinLiftY = -this.chinAmount * 7.5 * shearCurve;
        // Stretch: head lifts slightly while lower chest bows gently forward; Scruff: lifts gently inside top headroom & stretches lower body!
        const stretchCurveY = this.stretchAmount * (-9.5 * shearCurve + 8.5 * Math.sin(t * Math.PI));
        const scruffLiftY = Math.min(1, this.scruffAmount) * (-14 + (t - 0.18) * 16);
        const hunchY = (this.typingHunch * 13 + this.bodyBob * 3.2 + breath) * shearCurve +
            swayDipY +
            sleepSinkY +
            squashDipY +
            dozeDropY +
            yawnLiftY +
            chinLiftY +
            stretchCurveY +
            scruffLiftY;
        // Slight forward drop when leaning deeply to the mouse
        const leanDropY = Math.abs(this.spineLean) * 6 * shearCurve;
        return {
            x: this.catCenterX + leanX,
            y: this.catTopY + t * this.catHeight + hunchY + leanDropY,
        };
    }
    private getLiveShoulder(paw: PawState, breath: number): Vec2 {
        const sp = this.spinePoint(paw.shoulderNormY, breath);
        return {
            x: sp.x + paw.shoulderHalfX,
            y: sp.y,
        };
    }
    private getLiveCurledPawPos(paw: PawState, breath: number): Vec2 {
        // Bent forearm elbow -> cute curled paw sitting near lower belly (matches 8.3s / 10.6s!)
        const sp = this.spinePoint(0.84, breath);
        const bob = Math.sin(this.elapsed * 12 + (paw.side === 'left' ? 0 : Math.PI)) * (1.5 + this.typingEnergy * 2.0);
        const xOff = paw.side === 'left' ? -24 : 24;
        return {
            x: sp.x + xOff,
            y: sp.y + bob,
        };
    }
    // ---- Input event handlers ----
    private getSmallStageAtten(): number {
        if (!this.canvas || !Number.isFinite(this.renderScale))
            return 1;
        const cw = this.canvas.width;
        const ch = this.canvas.height;
        const cssW = Math.max(1, this.lastStageCssW || 420);
        let drawCssW: number;
        if (cw <= 0 || ch <= 0) {
            drawCssW = Math.min(cssW, this.logicalW * this.renderScale);
        }
        else {
            const dpr = cw / cssW;
            if (this.embedded) {
                const baseFit = Math.min((cw * 0.86) / this.logicalW, (ch * 0.86) / this.logicalH);
                const effectiveMul = this.renderScale <= 1.0 ? this.renderScale : 1.0 + (this.renderScale - 1.0) * 0.30;
                drawCssW = (this.logicalW * baseFit * effectiveMul) / Math.max(1e-3, dpr);
            }
            else {
                const fitScale = Math.min(cw / this.logicalW, ch / this.logicalH);
                const uniformScale = Math.min(fitScale, this.renderScale * dpr);
                drawCssW = (this.logicalW * uniformScale) / Math.max(1e-3, dpr);
            }
        }
        if (drawCssW >= 220)
            return 1;
        const u = Math.max(0, Math.min(1, (drawCssW - 150) / (220 - 150)));
        return 0.35 + 0.65 * u;
    }
    public onKeyDown(vk: number, repeat = false, fromDirectClick = false, synthetic = false): void {
        if (this.privacyMode) {
            if (!repeat && !synthetic)
                this.onPrivacyTyping();
            return;
        }
        const now = performance.now();
        const spec = resolveKeyByVk(vk, this.keyboardLayout);
        if (!spec)
            return;
        if (fromDirectClick && !repeat) {
            // User clicked a key directly on KuroCat's desktop keyboard: free the left paw from the mouse
            // so both paws and tail animate naturally just like real typing.
            this.lastMouseMoveAt = -10000;
            this.mouseLeftDown = false;
        }
        this.wakeCat(now, repeat || synthetic ? 'gentle' : 'abrupt');
        const anim = this.keyAnims.get(spec.id);
        if (anim) {
            anim.pressed = true;
            anim.pressAmount = 1;
            anim.lastHitAt = now;
        }
        if (repeat) {
            this.lastAnyKeyAt = now;
            const held = this.heldKeys.get(vk);
            if (held)
                held.at = now;
            if (this.catTail.heldVks.has(vk)) {
                this.catTailHeldAt.set(vk, now);
            }
            return;
        }
        const prevAnyKeyAt = this.lastAnyKeyAt;
        this.lastAnyKeyAt = now;
        this.lastKeySynthetic = synthetic;
        if (!synthetic) {
            this.lastRealKeyAt = now;
            this.recentKeyTimes.push(now);
            if (this.recentKeyTimes.length > 26)
                this.recentKeyTimes.shift();
            // Key mashing (4+ keys within 180ms) irritates the cat slightly!
            let burstCount = 0;
            for (let i = this.recentKeyTimes.length - 1; i >= 0; i--) {
                if (now - this.recentKeyTimes[i] <= 180)
                    burstCount++;
                else
                    break;
            }
            if (burstCount >= 4) {
                this.pokeAnnoy(0.32, now);
            }
        }
        const impulseScale = (synthetic ? 0.42 : 1.0) * this.getSmallStageAtten();
        this.bodyBob = Math.min(1.15, this.bodyBob + 0.65 * impulseScale);
        this.kbBounce = Math.min(1, this.kbBounce + 0.45 * impulseScale);
        this.squashSpring.kick(1.85 * impulseScale);
        const activelyMousing = this.mouseLeftDown || this.mouseRightDown || now - this.lastMouseMoveAt < 320;
        const rawKeyPt = this.getKeyWorldCenter(spec);
        const useTail = this.shouldUseTailForKey(spec, rawKeyPt, activelyMousing, prevAnyKeyAt, now);
        if (Math.random() < 0.16) {
            if (Math.random() < 0.5)
                this.earTwitchLeft = 1;
            else
                this.earTwitchRight = 1;
        }
        const layout = getKeyboardLayout(this.keyboardLayout);
        const isCatFacing = this.keyboardOrientation === 'cat';
        const keyColCenter = spec.uStart + spec.uWidth * 0.5;
        const screenKeyCol = isCatFacing ? layout.totalUnits - keyColCenter : keyColCenter;
        const midCol = layout.totalUnits * 0.5;
        const keyBias = Math.max(-1, Math.min(1, (screenKeyCol - midCol) / (layout.totalUnits * 0.34)));
        this.lastKeyBias = keyBias;
        this.typingGroovePhase += 1.22 * (synthetic ? 0.55 : 1);
        let targetPoint = rawKeyPt;
        let chosen: PawState;
        if (useTail) {
            const clampedTailPt = this.getTailTargetPoint(spec);
            if (!this.catTail.active && this.catTail.reach < 0.08) {
                const hipRight = this.spinePoint(0.84, 0);
                this.catTail.tipX = hipRight.x + 126;
                this.catTail.tipY = hipRight.y - 37;
            }
            this.catTail.active = true;
            this.catTail.heldVks.add(vk);
            this.catTailHeldAt.set(vk, now);
            this.catTail.targetX = clampedTailPt.x;
            this.catTail.targetY = clampedTailPt.y;
            // Continuous typing keeps the tip planted on the keycaps: only a key that arrives after a real pause
            // gets the lift-and-slap windup, otherwise the tip would buzz at the keystroke rate.
            const sinceLastPat = now - this.catTail.patAt;
            this.catTail.patAt = now;
            if (sinceLastPat >= 260)
                this.catTail.tapAt = now;
            this.catTail.impactSquash = 1.0;
            // Subtle playful hip shift & rock as the tail pats the chosen key!
            const tailSideSign = clampedTailPt.x >= this.catCenterX ? 1 : -1;
            this.strikeRockVel += tailSideSign * (0.95 + this.typingEnergy * 0.65) * impulseScale;
            this.squashSpring.kick(0.95 * impulseScale);
            this.headTiltSpring.kick(tailSideSign * 0.32 * impulseScale);
            if (!activelyMousing) {
                this.typingSwayVel +=
                    (keyBias * 1.15 + Math.cos(this.typingGroovePhase) * 0.75) *
                        (0.85 + this.typingEnergy * 0.35) *
                        impulseScale;
            }
            if (this.showKeyBubbles) {
                const label = formatBubbleForVk(vk, spec, this.keyboardLayout);
                if (label) {
                    this.spawnBubble(label, spec.id === 'space', clampedTailPt.x, now);
                }
            }
            return;
        }
        const splitCol = this.keyboardLayout === '108'
            ? isCatFacing
                ? 12.2
                : 8.4
            : this.keyboardLayout === '98'
                ? isCatFacing
                    ? 10.6
                    : 8.0
                : 7.5;
        if (spec.id === 'space') {
            if (activelyMousing) {
                chosen = this.rightPaw;
            }
            else {
                this.lastSpacePaw = this.lastSpacePaw === 'left' ? 'right' : 'left';
                chosen = this.lastSpacePaw === 'left' ? this.leftPaw : this.rightPaw;
            }
            const spaceU = isCatFacing
                ? chosen.side === 'left'
                    ? spec.uStart + spec.uWidth * 0.68
                    : spec.uStart + spec.uWidth * 0.32
                : chosen.side === 'left'
                    ? spec.uStart + spec.uWidth * 0.32
                    : spec.uStart + spec.uWidth * 0.68;
            const rY = spec.rowY ?? spec.row;
            targetPoint = this.projectKeyboardPoint(spaceU, rY + 0.50);
        }
        else if (activelyMousing) {
            chosen = this.rightPaw;
        }
        else if (screenKeyCol < splitCol) {
            chosen = this.leftPaw;
        }
        else {
            chosen = this.rightPaw;
        }
        const sideSign = chosen.side === 'left' ? -1 : 1;
        this.strikeRockVel += sideSign * (1.75 + this.typingEnergy * 1.25) * impulseScale;
        this.headTiltSpring.kick(sideSign * 0.42 * impulseScale);
        if (!activelyMousing) {
            // Lively groove impulse: rocks head & upper body back and forth as the cat types!
            this.typingSwayVel +=
                (keyBias * 2.1 + Math.cos(this.typingGroovePhase) * 1.65) *
                    (0.9 + this.typingEnergy * 0.45) *
                    impulseScale;
        }
        const prevShoulder = this.getLiveShoulder(chosen, 0);
        if (chosen.mode === 'poke' && Math.hypot(targetPoint.x - chosen.pos.x, targetPoint.y - chosen.pos.y) > 22) {
            chosen.smears.push({
                sx: prevShoulder.x,
                sy: prevShoulder.y,
                px: chosen.pos.x,
                py: chosen.pos.y,
                alpha: 0.28,
            });
            if (chosen.smears.length > 3)
                chosen.smears.shift();
        }
        if (chosen.mode === 'curled' || chosen.mode === 'idle') {
            const startPt = this.getLiveCurledPawPos(chosen, 0);
            chosen.pos = { x: startPt.x, y: startPt.y };
            chosen.vel = { x: 0, y: 0 };
        }
        const clampedTarget = this.clampToKeyboardSurface(targetPoint);
        chosen.mode = 'poke';
        chosen.target = clampedTarget;
        chosen.pokeTime = 0;
        chosen.impactSquash = 0.85;
        chosen.lastActiveAt = now;
        this.heldKeys.set(vk, {
            side: chosen.side,
            specId: spec.id,
            x: clampedTarget.x,
            y: clampedTarget.y,
            at: now,
        });
        const other = chosen.side === 'left' ? this.rightPaw : this.leftPaw;
        if (other.mode === 'idle' && !activelyMousing) {
            other.mode = 'curled';
            other.lastActiveAt = now;
        }
        if (this.showKeyBubbles) {
            const label = formatBubbleForVk(vk, spec, this.keyboardLayout);
            if (label) {
                this.spawnBubble(label, spec.id === 'space', targetPoint.x, now);
            }
        }
    }
    public onKeyUp(vk: number): void {
        this.heldKeys.delete(vk);
        if (this.catTail.heldVks.has(vk)) {
            this.catTail.heldVks.delete(vk);
            this.catTailHeldAt.delete(vk);
            if (this.catTail.heldVks.size === 0) {
                this.catTail.releaseAt = performance.now();
            }
        }
        if (this.privacyMode)
            return;
        const spec = resolveKeyByVk(vk, this.keyboardLayout);
        if (!spec)
            return;
        this.wakeAction();
        let stillHeldSameSpec = false;
        for (const h of this.heldKeys.values()) {
            if (h.specId === spec.id) {
                stillHeldSameSpec = true;
                break;
            }
        }
        if (!stillHeldSameSpec) {
            const anim = this.keyAnims.get(spec.id);
            if (anim)
                anim.pressed = false;
        }
    }
    public onGlobalMouseMove(nx: number, ny: number): void {
        const now = performance.now();
        const moveDelta = Math.hypot(nx - this.lastMouseNX, ny - this.lastMouseNY);
        // Always capture full-screen cursor position for screen-center eye tracking even when desktop mouse is hidden
        if (!this.embedded) {
            this.hasGlobalScreenCursor = true;
        }
        // Ignore 0px synthetic repeats & tiny optical-sensor micro-jitter (~3-4px; ~7-8px when napping)
        // so the sleep countdown is never silently reset and a desk bump never wakes a sleeping cat!
        const jitterThreshold = this.asleep || this.sleepAmount > 0.35 ? 0.006 : 0.0028;
        if (moveDelta < jitterThreshold) {
            return;
        }
        this.lastMouseNX = nx;
        this.lastMouseNY = ny;
        this.lastCursorEyeAt = now;
        if (!this.mouseVisible && true) {
            if (!(this.asleep && this.sleepAmount > 0.92)) {
                this.wakeAmbient(now);
            }
            return;
        }
        // Ignore micro-jitter while actively typing so a tiny desk bump never hijacks the typing paw
        const typingNow = now - this.lastAnyKeyAt < 500 || this.heldKeys.size > 0;
        if (typingNow && moveDelta < 0.015) {
            return;
        }
        // Casual mouse travel uses ambient (~23 FPS) pacing unless it wakes a sleeping cat
        // or triggers laser-pointer Curious mode in update().
        this.wakeCat(now, 'abrupt', false);
        // On desktop, onGlobalMouseMove carries true full-screen 0..1 coords; on embedded web, window pointermove feeds onPointerSpeedSample directly
        if (!this.embedded) {
            this.recordPointerSpeed(nx, ny, now);
        }
        const dir = this.keyboardOrientation === 'cat' ? -1 : 1;
        this.mouseTargetOffsetX = (nx - 0.5) * 20 * dir;
        this.mouseTargetOffsetY = (ny - 0.5) * 18 * dir;
        this.lastMouseMoveAt = now;
        this.leftPaw.mode = 'mouse';
        this.leftPaw.lastActiveAt = now;
    }
    private getMouseButtonColors(): {
        left: string;
        right: string;
        middle: string;
    } {
        const primary = '#d4f044';
        const scroll = '#92ba12';
        // Pick a high-contrast complementary color for RMB so Left vs Right click are unmistakable on every skin
        const isWarmAccent = /^#(f[a-f0-9][89a-c]|ff[789a-c]|e[89a-f][789a])/i.test("#d4f044");
        const rightColor = isWarmAccent ? '#58c7ff' : '#ff7b3b';
        return { left: "#d4f044", right: rightColor, middle: "#92ba12" };
    }
    private spawnMouseBadge(button: 'left' | 'right' | 'middle', now: number): void {
        if (!this.showKeyBubbles)
            return;
        const colors = this.getMouseButtonColors();
        const label = button === 'left' ? 'LMB' : button === 'right' ? 'RMB' : 'MMB';
        const color = button === 'left' ? colors.left : button === 'right' ? colors.right : colors.middle;
        const mx = this.mouseBaseX + this.mouseOffsetX;
        const my = this.mouseBaseY + this.mouseOffsetY;
        // Mouse stays cat-facing in both keyboard orientations (#92): LMB = inner/+X, RMB = outer/-X
        const sideShift = button === 'left' ? 10 : button === 'right' ? -10 : 0;
        if (this.mouseBadges.length >= 2) {
            this.mouseBadges.shift();
        }
        this.mouseBadges.push({
            id: this.nextBubbleId++,
            label,
            color,
            x: Math.max(24, mx + sideShift),
            y: my - 30,
            createdAt: now,
            lifetime: 560,
        });
    }
    public onMouseDown(button: string, point?: PadPoint): void {
        if (!this.mouseVisible && true)
            return;
        const now = performance.now();
        this.wakeCat(now, 'abrupt');
        this.squashSpring.kick(1.2);
        if (button === 'left') {
            this.mouseLeftDown = true;
            this.mouseDownAt.left = now;
            this.mouseLeftPress = 1;
            this.spawnMouseBadge('left', now);
        }
        else if (button === 'right') {
            this.mouseRightDown = true;
            this.mouseDownAt.right = now;
            this.mouseRightPress = 1;
            this.spawnMouseBadge('right', now);
        }
        else if (button === 'middle') {
            this.mouseMiddleDown = true;
            this.mouseDownAt.middle = now;
            this.mouseMiddlePress = 1;
            this.spawnMouseBadge('middle', now);
        }
        this.lastMouseMoveAt = now;
        this.lastMouseClickAt = now;
        this.leftPaw.mode = 'mouse';
        this.leftPaw.impactSquash = 0.72;
        this.leftPaw.lastActiveAt = now;
    }
    public onMouseUp(button: string): void {
        if (!this.mouseVisible && true)
            return;
        this.wakeAction();
        if (button === 'left') {
            this.mouseLeftDown = false;
            this.mouseDownAt.left = 0;
        }
        else if (button === 'right') {
            this.mouseRightDown = false;
            this.mouseDownAt.right = 0;
        }
        else if (button === 'middle') {
            this.mouseMiddleDown = false;
            this.mouseDownAt.middle = 0;
        }
    }
    public onMouseWheel(delta = 0): void {
        if (!this.mouseVisible && true)
            return;
        const now = performance.now();
        if (delta !== 0) {
            this.foundationKnobAngle = (this.foundationKnobAngle + Math.sign(delta) * 0.48) % (Math.PI * 2);
        }
        this.wakeCat(now, 'abrupt');
        this.mouseScrollFlash = 1;
        this.lastMouseMoveAt = now;
        this.lastMouseClickAt = now;
        this.leftPaw.mode = 'mouse';
        this.leftPaw.lastActiveAt = now;
    }
    private resetPetStrokes(): void {
        this.lastPetCursorX = null;
        this.lastPetCursorY = null;
        this.petAnchorX = null;
        this.petAnchorY = null;
        this.petStrokeDirX = 0;
        this.petStrokeDirY = 0;
        this.petStrokeTravel = 0;
        this.petReverseTravel = 0;
        this.petStrokeCount = 0;
    }
    private isCursorNearDafeiyuPeekHead(relX: number, relY: number): boolean {
        return false;
    }
    public onWindowCursor(relX: number, relY: number, overCat: boolean, input: 'pointer' | 'touch' = 'pointer'): void {
        const now = performance.now();
        const cursorDelta = Math.hypot(relX - this.cursorRelX, relY - this.cursorRelY);
        const hasPointerPosition = input === 'pointer';
        const effectiveOverCat = overCat || (hasPointerPosition && this.isCursorNearDafeiyuPeekHead(relX, relY));
        if (relX !== this.cursorRelX ||
            relY !== this.cursorRelY ||
            effectiveOverCat !== this.cursorOverCat ||
            hasPointerPosition !== this.hasPointerPosition) {
            // Ambient cursor gaze runs at ~23 FPS instead of forcing 60-120 FPS redraws;
            // while deeply asleep with eyes closed and cursor outside the cat, skip waking entirely.
            if (!(this.asleep && this.sleepAmount > 0.92 && !effectiveOverCat)) {
                this.wakeAmbient(now);
            }
            if (cursorDelta > 0.0015) {
                this.lastCursorEyeAt = now;
            }
        }
        this.hasPointerPosition = hasPointerPosition;
        this.cursorRelX = relX;
        this.cursorRelY = relY;
        this.cursorOverCat = effectiveOverCat;
        if (effectiveOverCat && true && !this.mouseLeftDown && !this.mouseRightDown && now >= this.boopUntil) {
            const now = performance.now();
            const px = relX * this.logicalW;
            const py = relY * this.logicalH;
            if (this.lastPetCursorX !== null && this.lastPetCursorY !== null) {
                const dx = px - this.lastPetCursorX;
                const dy = py - this.lastPetCursorY;
                const dist = Math.hypot(dx, dy);
                if (dist > 1.5 && dist < 80) {
                    this.lastPetMoveAt = now;
                    const MIN_STROKE_PX = 14;
                    const REQUIRED_STROKES = 2;
                    if (this.petAnchorX === null || this.petAnchorY === null) {
                        this.petAnchorX = this.lastPetCursorX;
                        this.petAnchorY = this.lastPetCursorY;
                    }
                    if (this.petStrokeDirX === 0 && this.petStrokeDirY === 0) {
                        const vx = px - this.petAnchorX;
                        const vy = py - this.petAnchorY;
                        const segLen = Math.hypot(vx, vy);
                        if (segLen >= 14) {
                            this.petStrokeDirX = vx / segLen;
                            this.petStrokeDirY = vy / segLen;
                            this.petStrokeTravel = segLen;
                            this.petReverseTravel = 0;
                        }
                    }
                    else {
                        const ux = dx / dist;
                        const uy = dy / dist;
                        const dot = ux * this.petStrokeDirX + uy * this.petStrokeDirY;
                        if (dot >= 0.35) {
                            // Continuing along the same straight pass across the cat
                            this.petStrokeTravel += dist;
                            this.petReverseTravel = Math.max(0, this.petReverseTravel - dist * 0.5);
                        }
                        else {
                            // Reversing or curving (back-and-forth petting / circular rub)
                            this.petReverseTravel += dist;
                            if (this.petStrokeTravel >= 14 && this.petReverseTravel >= 14) {
                                this.petStrokeCount += 1;
                                this.petStrokeDirX = ux;
                                this.petStrokeDirY = uy;
                                this.petStrokeTravel = this.petReverseTravel;
                                this.petReverseTravel = 0;
                                this.petAnchorX = this.lastPetCursorX;
                                this.petAnchorY = this.lastPetCursorY;
                            }
                        }
                    }
                    // Only unlock petting energy & purring after intentional back-and-forth / circular strokes (Fixes #13)
                    if (this.petStrokeCount >= 2) {
                        const zone = this.hitTestCatZoneLogical(px, py);
                        if (zone === 'chin') {
                            this.chinScratchEnergy = Math.min(1.4, this.chinScratchEnergy + dist * 0.018);
                            this.nextHeartAt = Math.min(this.nextHeartAt, now + 180);
                            this.onInteractionSync?.({ kind: 'pet', zone: 'chin' });
                        }
                        else {
                            this.registerPetSession(now);
                            this.petEnergy = Math.min(1, this.petEnergy + dist * 0.015);
                            if (this.petEnergy > 0.55) {
                                this.hadHeartyPet = true;
                            }
                            this.onInteractionSync?.({ kind: 'pet', zone: 'head' });
                        }
                        this.wakeCat(now, 'gentle');
                        this.wakeAt = -10000;
                        this.isCross = false;
                        this.annoy = 0;
                    }
                }
            }
            else {
                this.petAnchorX = px;
                this.petAnchorY = py;
            }
            this.lastPetCursorX = px;
            this.lastPetCursorY = py;
        }
        else {
            this.resetPetStrokes();
        }
    }
    // ---- Keyboard projection ----
    private projectKeyboardPoint(uCol: number, rowPos: number): Vec2 {
        const layout = getKeyboardLayout(this.keyboardLayout);
        const isCatFacing = this.keyboardOrientation === 'cat';
        const screenU = isCatFacing ? layout.totalUnits - uCol : uCol;
        const screenRow = isCatFacing ? layout.totalRows - rowPos : rowPos;
        const padX = 7;
        const padY = 6;
        const innerW = this.kbWidth - 7 * 2;
        const innerH = this.kbHeight - 6 * 2;
        const localX = -innerW / 2 + (screenU / layout.totalUnits) * innerW;
        const localY = -innerH / 2 + (screenRow / layout.totalRows) * innerH;
        const depthFactor = 0.94 + (screenRow / layout.totalRows) * 0.09;
        const px = localX * depthFactor;
        const py = localY;
        const cos = Math.cos(this.kbTiltRad);
        const sin = Math.sin(this.kbTiltRad);
        return {
            x: this.kbCenterX + px * cos - py * sin,
            y: this.kbCenterY + px * sin + py * cos,
        };
    }
    private getKeyWorldCenter(spec: KeySpec): Vec2 {
        const layout = getKeyboardLayout(this.keyboardLayout);
        const isCatFacing = this.keyboardOrientation === 'cat';
        const uClamped = Math.max(0.65, Math.min(layout.totalUnits - 0.65, spec.uStart + spec.uWidth * 0.5));
        const rY = spec.rowY ?? spec.row;
        const rSpan = spec.rowSpan ?? 1;
        let rowPos = rY + rSpan * 0.5;
        if (isCatFacing && rY <= 0.1) {
            rowPos = rY + 0.68;
        }
        else if (!isCatFacing && rY + rSpan >= layout.totalRows - 0.1) {
            rowPos = rY + rSpan - (rSpan < 1 ? rSpan / 2 : 0.68);
        }
        return this.projectKeyboardPoint(uClamped, rowPos);
    }
    private clampToKeyboardSurface(pt: Vec2): Vec2 {
        // Transform into keyboard-local space and clamp so the plump paw pad NEVER extends past the keyboard bezel!
        const dx = pt.x - this.kbCenterX;
        const dy = pt.y - this.kbCenterY;
        const cos = Math.cos(-this.kbTiltRad);
        const sin = Math.sin(-this.kbTiltRad);
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        const maxX = this.kbWidth * 0.5 - 15;
        const minY = -this.kbHeight * 0.5 + 8;
        const maxY = this.kbHeight * 0.5 - 14;
        const cx = Math.max(-maxX, Math.min(maxX, lx));
        const cy = Math.max(minY, Math.min(maxY, ly));
        const rcos = Math.cos(this.kbTiltRad);
        const rsin = Math.sin(this.kbTiltRad);
        return {
            x: this.kbCenterX + cx * rcos - cy * rsin,
            y: this.kbCenterY + cx * rsin + cy * rcos,
        };
    }
    private spawnBubble(label: string, isSpace: boolean, keyX: number, now: number): void {
        if (this.bubbles.length >= 6) {
            this.bubbles.shift();
        }
        const minX = this.keyboardLayout === '108' ? 145 : this.keyboardLayout === '98' ? 136 : 125;
        const maxX = this.logicalW - 105;
        const baseX = Math.max(minX, Math.min(maxX, keyX * 0.45 + this.kbCenterX * 0.55));
        const staggerY = 258 + ((this.nextBubbleId % 3) - 1) * 10 + (Math.random() - 0.5) * 6;
        this.bubbles.push({
            id: this.nextBubbleId++,
            label,
            isSpace,
            x: baseX,
            targetX: baseX,
            y: 292,
            targetY: staggerY,
            rot: ((Math.random() - 0.5) * 4.5 * Math.PI) / 180,
            createdAt: now,
            lifetime: 940,
        });
        this.layoutBubbles();
    }
    private layoutBubbles(): void {
        const count = this.bubbles.length;
        if (count === 0)
            return;
        const widths = this.bubbles.map((b) => (b.isSpace ? 40 : Math.max(25, b.label.length * 7.5 + 14)));
        const gap = 3.5;
        const totalW = widths.reduce((a, b) => a + b, 0) + 3.5 * (count - 1);
        const anchor = this.kbCenterX + 12;
        const leftBound = this.keyboardLayout === '108' ? 140 : this.keyboardLayout === '98' ? 133 : 126;
        const rightBound = this.logicalW - 82;
        let cursor = Math.max(leftBound, Math.min(rightBound - totalW, anchor - totalW * 0.5));
        for (let i = 0; i < count; i++) {
            const w = widths[i];
            this.bubbles[i].targetX = cursor + w * 0.5;
            cursor += w + 3.5;
        }
    }
    // ---- Simulation update ----
    private update(dt: number, now: number): void {
        this.elapsed += dt;
        // Cross-platform lost-MouseUp safety fallback (Fixes #4 on macOS/Linux/web; Windows also reconciles via GetAsyncKeyState)
        const MOUSE_STUCK_FALLBACK_MS = 10000;
        const lastMouseActivity = Math.max(this.lastMouseMoveAt, this.lastMouseClickAt);
        if (this.mouseLeftDown &&
            now - Math.max(lastMouseActivity, this.mouseDownAt.left) > 10000) {
            this.mouseLeftDown = false;
            this.mouseDownAt.left = 0;
        }
        if (this.mouseRightDown &&
            now - Math.max(lastMouseActivity, this.mouseDownAt.right) > 10000) {
            this.mouseRightDown = false;
            this.mouseDownAt.right = 0;
        }
        if (this.mouseMiddleDown &&
            now - Math.max(lastMouseActivity, this.mouseDownAt.middle) > 10000) {
            this.mouseMiddleDown = false;
            this.mouseDownAt.middle = 0;
        }
        // Cross-platform lost-KeyUp safety fallback (Fixes #3)
        const KEY_HOLD_STALE_MS = 15000;
        for (const [vk, held] of this.heldKeys) {
            if (now - held.at > 15000) {
                this.heldKeys.delete(vk);
                const anim = this.keyAnims.get(held.specId);
                if (anim)
                    anim.pressed = false;
            }
        }
        for (const [vk, heldAt] of this.catTailHeldAt) {
            if (now - heldAt > 15000) {
                this.catTailHeldAt.delete(vk);
                this.catTail.heldVks.delete(vk);
                if (this.catTail.heldVks.size === 0) {
                    this.catTail.releaseAt = now;
                }
            }
        }
        if (this.petStrokeCount > 0 && now - this.lastPetMoveAt > 2200) {
            this.resetPetStrokes();
        }
        const mLerp = 1 - Math.exp(-28 * dt);
        const prevMouseX = this.mouseOffsetX;
        this.mouseOffsetX += (this.mouseTargetOffsetX - this.mouseOffsetX) * mLerp;
        this.mouseOffsetY += (this.mouseTargetOffsetY - this.mouseOffsetY) * mLerp;
        if (!this.mouseLeftDown && this.mouseLeftPress > 0) {
            this.mouseLeftPress = Math.max(0, this.mouseLeftPress - dt * 5.8);
        }
        if (!this.mouseRightDown && this.mouseRightPress > 0) {
            this.mouseRightPress = Math.max(0, this.mouseRightPress - dt * 5.8);
        }
        if (!this.mouseMiddleDown && this.mouseMiddlePress > 0) {
            this.mouseMiddlePress = Math.max(0, this.mouseMiddlePress - dt * 5.8);
        }
        this.mouseScrollFlash = Math.max(0, this.mouseScrollFlash - dt * 4.5);
        this.mouseBadges = this.mouseBadges.filter((b) => now - b.createdAt < b.lifetime);
        if (this.isFoundationRgbKeyboard() || this.isMilkTeaRgbMouse()) {
            this.foundationRgbPhase = (this.foundationRgbPhase + dt * 0.85) % (Math.PI * 2);
        }
        while (this.recentKeyTimes.length > 0 && now - this.recentKeyTimes[0] > 950) {
            this.recentKeyTimes.shift();
        }
        const fishing2dLocked = false;
        const targetTypingEnergy = Math.min(1, this.recentKeyTimes.length / 7);
        this.typingEnergy += (targetTypingEnergy - this.typingEnergy) * (1 - Math.exp(-9 * dt));
        const isTypingRecently = (now - this.lastAnyKeyAt < 650 ||
            this.heldKeys.size > 0 ||
            this.catTail.heldVks.size > 0);
        const isCatMode = true;
        // 1) Alive cat emotional states: sleep (loaf + Zzz), curious (laser-pointer eyes), annoy -> cross (airplane ears + tail desk-thump),
        //    rich idle vignettes (doze, yawn, stretch, groom, knead), scruffed drag, boop, chin scratch & tail poke!
        // Keep Edge-Peek docked during password privacy mode so the cat simply closes its eyes in place instead of jumping out to cover them.
        const previewWanted = false;
        const scruffWanted = !this.privacyMode && true && (this.isDragging || now < this.scruffDemoUntil);
        const peekWanted = false;
        const peekGoal = 0.0;
        const peekClamped = Math.min(1, 0);
        const peekHoverWanted = 0;
        this.peekHover = Math.max(0, Math.min(1, this.peekHoverSpring.step(0, dt)));
        this.peekTransform = this.computePeekTransform2D();
        const wasScruffDemo = !this.isDragging && this.scruffDemoUntil > 0 && now >= this.scruffDemoUntil;
        if (wasScruffDemo) {
            this.scruffDemoUntil = -10000;
            if (this.scruffAmount > 0.25) {
                this.onScruffLand(now);
            }
        }
        this.scruffAmount = Math.max(0, Math.min(1.12, this.scruffSpring.step(scruffWanted ? 1 : 0, dt)));
        const scruffClamped = Math.min(1, this.scruffAmount);
        const scruffTargetSwing = scruffWanted
            ? Math.max(-2.0, Math.min(2.0, -this.scruffDragVelX * 1.05 + Math.sin(this.elapsed * 3.9) * (now < this.scruffDemoUntil ? 1.05 : 0.44)))
            : 0;
        this.scruffSwing = Math.max(-2.2, Math.min(2.2, this.scruffSwingSpring.step(scruffTargetSwing, dt)));
        this.scruffDragVelX *= Math.exp(-5.5 * dt);
        // Scruff-shake dizzy state (spinning spiral eyes + drunken sway + orbiting stars + recovery head-shake!)
        const dizzyActive = !this.privacyMode && now < this.dizzyUntil;
        this.dizzyAmount += ((dizzyActive ? 1 : 0) - this.dizzyAmount) * (1 - Math.exp(-(dizzyActive ? 14 : 5.5) * dt));
        if (this.dizzyAmount < 0.004 && !dizzyActive)
            this.dizzyAmount = 0;
        if (this.dizzyAmount > 0.004) {
            this.dizzyPhase = (this.dizzyPhase + dt * (7.2 + this.dizzyAmount * 3.6 + Math.abs(this.scruffSwing) * 2.1)) % (Math.PI * 2);
            this.dizzyWobblePhase = (this.dizzyWobblePhase + dt * 4.4) % (Math.PI * 2);
            this.dizzyStarPhase = (this.dizzyStarPhase + dt * 3.4) % (Math.PI * 2);
        }
        // Nose Boop cross-eyed recoil + tiny kitten sneeze puff
        const boopActive = !this.privacyMode && !scruffWanted && now < this.boopUntil;
        const boopElapsed = boopActive ? (now - this.boopStartAt) / 1000 : -1;
        const targetBoop = boopActive ? 1 : 0;
        this.boopAmount += (targetBoop - this.boopAmount) * (1 - Math.exp(-(boopActive ? 18 : 8) * dt));
        if (this.boopAmount < 0.004 && !boopActive)
            this.boopAmount = 0;
        this.boopCrossEye =
            boopActive && boopElapsed >= 0 && boopElapsed < 1.62
                ? Math.sin(Math.min(1, boopElapsed / 0.08) * (Math.PI * 0.5)) * (1 - Math.max(0, (boopElapsed - 1.18) / 0.44))
                : 0;
        if (boopActive && boopElapsed >= 0.42 && !this.boopSneezeFired) {
            this.boopSneezeFired = true;
            this.squashSpring.kick(2.6);
            const headPt = this.spinePoint(0.24, 0);
            for (const s of [-1, 0, 1] as const) {
                this.fxParticles.push({
                    kind: 'sneeze',
                    x: headPt.x + this.faceTurnX * 0.7 + s * 7,
                    y: headPt.y + 14,
                    vx: s * 46 + (Math.random() - 0.5) * 14,
                    vy: 12 + Math.random() * 14,
                    size: 7.5 - Math.abs(s) * 1.4,
                    createdAt: now,
                    lifetime: 380,
                });
            }
        }
        this.boopShake =
            boopActive && boopElapsed >= 0.42 && boopElapsed < 0.84
                ? Math.sin((boopElapsed - 0.42) * 44) * 0.20 * (1 - (boopElapsed - 0.42) / 0.42)
                : 0;
        // Chin scratch energy + learned chin-anticipation hover + warm floating hearts
        this.chinScratchEnergy = Math.max(0, this.chinScratchEnergy - dt * (this.cursorOverCat ? 0.20 : 0.95));
        const chinActive = !this.privacyMode && !this.isCross && !scruffWanted && this.chinScratchEnergy > 0.22;
        const hoveringChinZone = this.habitChinAnticipate && true &&
            !this.privacyMode &&
            !this.isCross &&
            !scruffWanted && true &&
            this.cursorOverCat &&
            this.cursorRelY >= 0.44 &&
            this.cursorRelY <= 0.62 &&
            this.cursorRelX >= 0.36 &&
            this.cursorRelX <= 0.64;
        if (hoveringChinZone) {
            if (this.chinHoverSince < 0)
                this.chinHoverSince = now;
        }
        else {
            this.chinHoverSince = -10000;
        }
        const chinAnticipateNow = hoveringChinZone && now - this.chinHoverSince >= 320;
        const chinTarget = chinActive ? 1 : chinAnticipateNow ? 0.56 : 0;
        this.chinAmount += (chinTarget - this.chinAmount) * (1 - Math.exp(-(chinActive ? 10 : 6.5) * dt));
        if (this.chinAmount < 0.004 && chinTarget === 0)
            this.chinAmount = 0;
        if (chinActive && this.chinAmount > 0.42 && now >= this.nextHeartAt) {
            this.nextHeartAt = now + 440 + Math.random() * 240;
            const headPt = this.spinePoint(0.24, 0);
            const side = Math.random() < 0.5 ? -1 : 1;
            this.fxParticles.push({
                kind: 'heart',
                x: headPt.x + side * (36 + Math.random() * 14),
                y: headPt.y + 4 + Math.random() * 10,
                vx: side * 8,
                vy: -32 - Math.random() * 12,
                size: 12 + Math.random() * 3,
                createdAt: now,
                lifetime: 1450,
            });
        }
        // Tail poke recoil + learned protective tail-guard hover + suspicious side glance + synced "老吴~" angry yowl mouth envelope
        const hoveringTailZone = this.habitTailGuard && true &&
            !this.privacyMode &&
            !this.isCross &&
            !scruffWanted && true && true &&
            this.cursorRelX >= 0.66 &&
            this.cursorRelX <= 0.99 &&
            this.cursorRelY >= 0.36 &&
            this.cursorRelY <= 0.88 &&
            now - this.lastCursorEyeAt < 2200;
        this.tailGuardAmount += ((hoveringTailZone ? 1 : 0) - this.tailGuardAmount) * (1 - Math.exp(-8.5 * dt));
        if (this.tailGuardAmount < 0.004 && !hoveringTailZone)
            this.tailGuardAmount = 0;
        const rawTailRecoil = Math.max(0, Math.min(1.2, this.tailRecoilSpring.step(0, dt)));
        this.tailRecoil = Math.max(rawTailRecoil, this.tailGuardAmount * 0.58);
        const tailGlanceNow = !this.privacyMode &&
            !this.isCross &&
            !scruffWanted &&
            (now < this.tailGlanceUntil || this.tailGuardAmount > 0.35);
        this.tailGlanceAmount += ((tailGlanceNow ? 1 : 0) - this.tailGlanceAmount) * (1 - Math.exp(-12 * dt));
        if (this.tailGlanceAmount < 0.004 && !tailGlanceNow)
            this.tailGlanceAmount = 0;
        const tailYowlSample = !this.privacyMode && !scruffWanted && !boopActive && !dizzyActive
            ? sampleTailYowlMouth((now - this.tailYowlStartAt) / 1000)
            : { open: 0, width: 1 };
        this.tailYowlAmount += (tailYowlSample.open - this.tailYowlAmount) * (1 - Math.exp(-38 * dt));
        if (this.tailYowlAmount < 0.004 && tailYowlSample.open <= 0)
            this.tailYowlAmount = 0;
        this.tailYowlWidth += (tailYowlSample.width - this.tailYowlWidth) * (1 - Math.exp(-28 * dt));
        const sleepAfterMs = this.embedded ? 20000 : 28000;
        const idleMs = now - this.lastInputAt;
        const blockingSleep = scruffWanted ||
            dizzyActive || false ||
            boopActive ||
            chinActive || false ||
            this.petEnergy >= 0.15 || false ||
            (this.idleAct !== null && ['doze', 'yawn', 'stretch', 'groom', 'knead'].includes(this.idleAct.kind));
        if (!this.privacyMode && !this.asleep && !blockingSleep && idleMs > sleepAfterMs) {
            this.asleep = true;
            this.isCross = false;
            this.idleAct = null;
            this.nextZAt = now + 900;
        }
        const wantSleep = this.asleep && true && !this.privacyMode && !scruffWanted ? 1 : 0;
        this.sleepAmount += (wantSleep - this.sleepAmount) * (1 - Math.exp(-(wantSleep ? 1.5 : 6.5) * dt));
        if (this.sleepAmount < 0.002 && !wantSleep)
            this.sleepAmount = 0;
        // Phase-integrated breath & tail drift oscillators: varying frequency smoothly NEVER chirps or jitters after long uptime!
        const breathFreq = 2.1 - this.sleepAmount * 0.95;
        this.breathPhase = (this.breathPhase + dt * breathFreq) % (Math.PI * 2);
        const tailDriftFreq = 0.9 + this.typingEnergy * 1.4 + 0;
        this.tailDriftPhase = (this.tailDriftPhase + dt * tailDriftFreq) % (Math.PI * 2);
        // Fast pointer speed over last 220ms triggers Curious (laser-pointer big round eyes!)
        // Never false-trigger Curious while grumpy (isCross), scruffed, booped or actively typing!
        while (this.pointerSamples.length > 0 && now - this.pointerSamples[0].t > 220) {
            this.pointerSamples.shift();
        }
        const pointerSpeed = this.pointerSamples.reduce((acc, s) => acc + s.dist, 0) / 0.22;
        const canTriggerCurious = !this.asleep &&
            !this.privacyMode &&
            !this.isCross &&
            !scruffWanted &&
            !boopActive &&
            !chinActive &&
            now - this.lastAnyKeyAt > 900;
        if (canTriggerCurious && this.pointerSamples.length >= 4 && pointerSpeed > 0.92) {
            this.curiousUntil = Math.max(this.curiousUntil, now + 2200);
        }
        const curiousNow = !this.asleep &&
            !this.privacyMode &&
            !this.isCross &&
            !scruffWanted &&
            !boopActive &&
            (now < this.curiousUntil || false);
        this.curiousAmount = Math.max(0, Math.min(1.2, this.curiousSpring.step(curiousNow ? 1 : 0, dt)));
        const curiousClamped = Math.min(1, this.curiousAmount);
        // Annoyance accumulates from sustained furious typing (>8.5 CPS) or key mashing (in onKeyDown),
        // caps grumpy outbursts to <=4.5s with an 8s cooldown so continuous typing never traps the cat angry (#188)
        if (!this.privacyMode && !this.asleep && !scruffWanted) {
            if (this.isCross) {
                this.annoy = Math.max(0, this.annoy - 0.18 * dt);
                const crossAge = now - this.crossSince;
                if (crossAge >= 4500 || (crossAge > 3200 && this.annoy < 0.26)) {
                    this.isCross = false;
                    this.annoy = 0;
                    this.crossCooldownUntil = now + 8000;
                }
            }
            else if (now < this.crossCooldownUntil) {
                this.annoy = 0;
            }
            else {
                const cps = this.recentKeyTimes.length / 0.95;
                if (cps > 8.5) {
                    this.pokeAnnoy((cps - 8.5) * 0.055 * dt, now);
                }
                if (now - this.lastPokeAt > 2200) {
                    this.annoy = Math.max(0, this.annoy - 0.15 * dt);
                }
                if (this.annoy >= 0.62) {
                    this.isCross = true;
                    this.crossSince = now;
                    this.crossHuffDir = this.cursorRelX >= 0.5 ? -1 : 1;
                    this.thumpPhase = 0;
                    this.curiousUntil = -10000;
                    this.idleAct = null;
                }
            }
        }
        else {
            this.isCross = false;
            this.annoy = Math.max(0, this.annoy - 0.35 * dt);
        }
        // Moving the mouse never cancels grumpy mode; only cooling down naturally (or demo button) clears it
        const crossTarget = this.isCross ? 1 : 0;
        this.crossAmount = Math.max(0, Math.min(1, this.crossSpring.step(crossTarget, dt)));
        // Track hearty petting end -> naturally rewards user with cozy biscuit kneading!
        if (this.hadHeartyPet && this.petEnergy < 0.14 && this.petEndedAt < now - 8000) {
            this.petEndedAt = now;
        }
        // Continuous AI-companion "Thinking (思考中)" state (yields cleanly to user interactions, strict phase accumulation)
        const mouseHolding = this.mouseLeftDown ||
            this.mouseRightDown ||
            this.mouseMiddleDown || false ||
            now - this.lastMouseMoveAt < 2200;
        const gamepadHolding = false;
        const wantThink = false;
        if (this.idleAct && now > this.idleAct.t0 + this.idleAct.dur) {
            this.idleAct = null;
        }
        if (!this.idleAct &&
            !this.asleep &&
            !this.privacyMode &&
            !scruffWanted && true &&
            !boopActive &&
            !chinActive && true &&
            this.petEnergy < 0.15 &&
            !this.isCross &&
            !curiousNow) {
            const hour = new Date().getHours();
            const isLateNight = hour >= 23 || hour < 5;
            const dozeStartMs = this.embedded ? 13500 : isLateNight ? 16000 : 20500;
            const yawnStartMs = this.embedded ? 10000 : isLateNight ? 11500 : 14500;
            if (this.hadHeartyPet && now - this.petEndedAt > 1200 && now - this.petEndedAt < 6000) {
                this.hadHeartyPet = false;
                this.idleAct = { kind: 'knead', t0: now, dur: 3800, side: 1 };
                this.kneadPhase = 0;
                this.nextIdleActAt = now + 5600;
                this.wakeAmbient(now);
            }
            else if (!this.dozeDoneThisIdle && idleMs > dozeStartMs && idleMs < sleepAfterMs - 1500) {
                this.dozeDoneThisIdle = true;
                this.dozeJoltFired = false;
                this.idleAct = { kind: 'doze', t0: now, dur: 3500, side: Math.random() < 0.5 ? -1 : 1 };
                this.nextIdleActAt = now + 4800;
                this.wakeAmbient(now);
            }
            else if (!this.yawnDoneThisIdle && idleMs > yawnStartMs && idleMs < dozeStartMs) {
                this.yawnDoneThisIdle = true;
                this.idleAct = { kind: 'yawn', t0: now, dur: 2500, side: Math.random() < 0.5 ? -1 : 1 };
                this.nextIdleActAt = now + 4200;
                this.wakeAmbient(now);
            }
            else if (now >= this.nextIdleActAt && idleMs > 2600) {
                const pool: IdleFidget['kind'][] = idleMs > 7500
                    ? ['tilt', 'ear', 'slowBlink', 'look', 'tail', 'groom', 'groom', 'stretch', 'knead', 'yawn']
                    : ['tilt', 'tilt', 'ear', 'slowBlink', 'look', 'tail'];
                const kind = pool[Math.floor(Math.random() * pool.length)];
                const durMap: Record<IdleFidget['kind'], number> = {
                    tilt: 1900,
                    ear: 460,
                    slowBlink: 1450,
                    look: 2100,
                    tail: 1100,
                    doze: 3500,
                    yawn: 2500,
                    stretch: 2700,
                    groom: 3400,
                    knead: 3800,
                    wave: 2350,
                    cheer: 2400,
                };
                this.dozeJoltFired = false;
                this.groomSparkleSpawned = false;
                this.kneadPhase = 0;
                this.idleAct = {
                    kind,
                    t0: now,
                    dur: durMap[kind],
                    side: Math.random() < 0.5 ? -1 : 1,
                };
                this.nextIdleActAt = now + durMap[kind] + 3200 + Math.random() * 4400;
                this.wakeAmbient(now);
            }
        }
        const act = this.idleAct;
        const actU = act ? Math.max(0, Math.min(1, (now - act.t0) / act.dur)) : 0;
        const smoothstep = (a: number, b: number, x: number) => {
            const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
            return t * t * (3 - 2 * t);
        };
        const actEnv = act ? smoothstep(0, 0.25, actU) * (1 - smoothstep(0.7, 1, actU)) : 0;
        // Drive rich idle vignette continuous envelopes
        let targetDozeLid = 0;
        let targetDozeNod = 0;
        let targetYawn = 0;
        let targetStretch = 0;
        let targetGroom = 0;
        let targetGroomLick = 0;
        let targetEarPressL = 0;
        let targetEarPressR = 0;
        let targetKnead = 0;
        let groomHeadBob = 0;
        let groomHeadTilt = 0;
        let dozeTilt = 0;
        if (act && act.kind === 'doze') {
            if (actU < 0.54) {
                const p = actU / 0.54;
                // Two sleepy head-dips getting heavier before snapping awake!
                const dipWave = p < 0.42 ? Math.sin((p / 0.42) * Math.PI) * 0.45 : smoothstep(0.38, 1.0, p);
                targetDozeLid = Math.min(0.86, 0.25 + dipWave * 0.65);
                targetDozeNod = dipWave;
                dozeTilt = act.side * 0.14 * dipWave;
            }
            else {
                if (!this.dozeJoltFired) {
                    this.dozeJoltFired = true;
                    this.squashSpring.kick(-2.2);
                    this.headTiltSpring.kick(-act.side * 1.6);
                    this.earPerkSpring.kick(2.6);
                    this.earTwitchLeft = 1;
                    this.earTwitchRight = 1;
                }
                const post = (actU - 0.54) / 0.46;
                // Wide awake startled glance left/right, then soft sleepy blink at end
                targetDozeLid = post > 0.72 ? Math.sin(((post - 0.72) / 0.28) * Math.PI) * 0.75 : 0;
                targetDozeNod = -0.18 * (1 - smoothstep(0, 0.35, post));
                dozeTilt = -act.side * 0.12 * Math.sin(Math.min(1, post / 0.55) * Math.PI);
            }
        }
        else if (act && act.kind === 'yawn') {
            targetYawn = smoothstep(0.06, 0.34, actU) * (1 - smoothstep(0.68, 0.94, actU));
            if (actU > 0.82 && actU < 0.96) {
                // Cute tiny post-yawn satisfaction shiver
                dozeTilt = Math.sin((actU - 0.82) * 58) * 0.08 * (1 - (actU - 0.82) / 0.14);
            }
        }
        else if (act && act.kind === 'stretch') {
            targetStretch = smoothstep(0.06, 0.28, actU) * (1 - smoothstep(0.74, 0.96, actU));
        }
        else if (act && act.kind === 'groom') {
            targetGroom = smoothstep(0.0, 0.14, actU) * (1 - smoothstep(0.86, 1.0, actU));
            if (actU >= 0.12 && actU < 0.44) {
                // 2 rhythmic paw licks
                const lp = ((actU - 0.12) / 0.32) * 2;
                const beat = Math.sin((lp % 1) * Math.PI);
                targetGroomLick = beat;
                groomHeadBob = beat * 0.45;
                groomHeadTilt = act.side * 0.13;
            }
            else if (actU >= 0.44 && actU < 0.84) {
                // 2 sweeping face-wash wipes pressing the same-side ear softly down!
                const wp = ((actU - 0.44) / 0.40) * 2;
                const frac = wp % 1;
                const earContact = Math.sin(smoothstep(0.18, 0.78, frac) * Math.PI);
                if (act.side < 0)
                    targetEarPressL = earContact;
                else
                    targetEarPressR = earContact;
                groomHeadTilt = act.side * (-0.10 + Math.sin(frac * Math.PI) * 0.18);
            }
            else if (actU >= 0.84 && !this.groomSparkleSpawned) {
                this.groomSparkleSpawned = true;
                const headPt = this.spinePoint(0.24, 0);
                for (const k of [0, 1]) {
                    this.fxParticles.push({
                        kind: 'sparkle',
                        x: headPt.x + act.side * (34 + k * 14),
                        y: headPt.y - 10 + k * 16,
                        vx: act.side * (10 + k * 6),
                        vy: -18 - k * 8,
                        size: 10 - k * 2,
                        createdAt: now,
                        lifetime: 640,
                    });
                }
            }
        }
        else if (act && act.kind === 'knead') {
            targetKnead = smoothstep(0.0, 0.14, actU) * (1 - smoothstep(0.84, 1.0, actU));
            this.kneadPhase = (this.kneadPhase + dt * 4.4) % (Math.PI * 2);
        }
        else if (act && act.kind === 'wave') {
            this.wavePhase = (this.wavePhase + dt * 9.2) % (Math.PI * 2);
            if (actU >= 0.24 && !this.celebrateFxSpawned) {
                this.celebrateFxSpawned = true;
                const headPt = this.spinePoint(0.24, 0);
                for (const k of [0, 1]) {
                    this.fxParticles.push({
                        kind: 'sparkle',
                        x: headPt.x + 42 + k * 14,
                        y: headPt.y - 12 - k * 12,
                        vx: 8 + k * 5,
                        vy: -20 - k * 6,
                        size: 10 - k * 2,
                        createdAt: now,
                        lifetime: 800,
                    });
                }
            }
        }
        else if (act && act.kind === 'cheer') {
            this.cheerPhase = (this.cheerPhase + dt * 8.4) % (Math.PI * 2);
            if (actU >= 0.18 && !this.celebrateFxSpawned) {
                this.celebrateFxSpawned = true;
                const headPt = this.spinePoint(0.24, 0);
                for (const s of [-1, 1] as const) {
                    this.fxParticles.push({
                        kind: 'sparkle',
                        x: headPt.x + s * 38,
                        y: headPt.y - 26,
                        vx: s * 12,
                        vy: -26,
                        size: 11,
                        createdAt: now,
                        lifetime: 900,
                    });
                }
                this.fxParticles.push({
                    kind: 'heart',
                    x: headPt.x,
                    y: headPt.y - 34,
                    vx: 0,
                    vy: -24,
                    size: 12,
                    createdAt: now,
                    lifetime: 1050,
                });
            }
        }
        const targetWave2D = act && act.kind === 'wave'
            ? smoothstep(0.0, 0.16, actU) * (1 - smoothstep(0.82, 1.0, actU))
            : 0;
        const targetCheer2D = act && act.kind === 'cheer'
            ? smoothstep(0.0, 0.14, actU) * (1 - smoothstep(0.82, 1.0, actU))
            : 0;
        const vigLerp = 1 - Math.exp(-12 * dt);
        this.dozeLidClose += (targetDozeLid - this.dozeLidClose) * vigLerp;
        this.dozeNod += (targetDozeNod - this.dozeNod) * (1 - Math.exp(-9 * dt));
        this.yawnAmount += (targetYawn - this.yawnAmount) * vigLerp;
        this.stretchAmount += (targetStretch - this.stretchAmount) * (1 - Math.exp(-8 * dt));
        this.groomAmount += (targetGroom - this.groomAmount) * vigLerp;
        this.groomLickAmount += (targetGroomLick - this.groomLickAmount) * (1 - Math.exp(-18 * dt));
        this.groomEarPressLeft += (targetEarPressL - this.groomEarPressLeft) * (1 - Math.exp(-16 * dt));
        this.groomEarPressRight += (targetEarPressR - this.groomEarPressRight) * (1 - Math.exp(-16 * dt));
        this.kneadAmount += (targetKnead - this.kneadAmount) * (1 - Math.exp(-9 * dt));
        this.waveAmount += (targetWave2D - this.waveAmount) * vigLerp;
        this.cheerAmount += (targetCheer2D - this.cheerAmount) * vigLerp;
        // 2) Staggered 240Hz spring posture (body & hunch follow a beat behind head & eyes!)
        const peekCalm = 1 - peekClamped;
        const targetHunch = scruffClamped > 0.1 || false
            ? 0
            : isTypingRecently
                ? 0.45 + this.typingEnergy * 0.55
                : curiousClamped * 0.28 + groomHeadBob * 0.52 + this.kneadAmount * 0.24;
        this.typingHunch = Math.max(0, Math.min(1.2, this.hunchSpring.step(targetHunch * peekCalm, dt)));
        this.squashSpring.step((this.sleepAmount * 0.35 -
            curiousClamped * 0.25 -
            this.yawnAmount * 0.30 -
            this.stretchAmount * 0.38 -
            scruffClamped * 0.28) *
            peekCalm, dt);
        const eulerSteps = dt > 0.05 ? Math.min(16, Math.ceil(dt / 0.04)) : 1;
        const eulerDt = dt / eulerSteps;
        for (let s = 0; s < eulerSteps; s++) {
            const rockAcc = -this.strikeRock * 140 - this.strikeRockVel * 14;
            this.strikeRockVel += rockAcc * eulerDt;
            this.strikeRock = Math.max(-1, Math.min(1, this.strikeRock + this.strikeRockVel * eulerDt));
        }
        this.bodyBob = Math.max(0, this.bodyBob - dt * 11.5);
        this.kbBounce = Math.max(0, this.kbBounce - dt * 15);
        // Playful left-right body & head groove sway during pure typing (damped cleanly while peeking so head stays centered between paws!)
        const pureTypingActive = isTypingRecently && this.leftPaw.mode !== 'mouse';
        if (pureTypingActive) {
            this.typingGroovePhase += dt * (4.8 + this.typingEnergy * 5.2);
        }
        const syntheticTyping = this.lastKeySynthetic && now - this.lastRealKeyAt > 650;
        const typingMotionAtten = (syntheticTyping ? 0.42 : 1.0) * this.getSmallStageAtten();
        const grooveWave = Math.sin(this.typingGroovePhase) * (0.58 + this.typingEnergy * 0.44);
        const kneadSway = this.kneadAmount > 0.05 ? Math.sin(this.kneadPhase) * 0.22 * this.kneadAmount : 0;
        const targetTypingSway = pureTypingActive
            ? Math.max(-1.1, Math.min(1.1, grooveWave * 0.72 + this.lastKeyBias * 0.55)) * typingMotionAtten
            : this.leftPaw.mode === 'mouse' && isTypingRecently
                ? Math.sin(this.typingGroovePhase) * 0.16 * typingMotionAtten
                : kneadSway;
        for (let s = 0; s < eulerSteps; s++) {
            const swayAcc = (targetTypingSway * peekCalm - this.typingSway) * 118 - this.typingSwayVel * 12.5;
            this.typingSwayVel += swayAcc * eulerDt;
            this.typingSway = Math.max(-1.2, Math.min(1.2, this.typingSway + this.typingSwayVel * eulerDt));
        }
        // Measured spine-shear lean via 240Hz spring (1.9 Hz -> organic weighty follow-through!)
        let targetLean = 0;
        if (this.leftPaw.mode === 'mouse') {
            const mouseSweepBias = (this.mouseOffsetX / 18) * 0.22;
            targetLean = this.rightPaw.mode === 'poke'
                ? -0.52 + mouseSweepBias
                : -0.96 + mouseSweepBias;
        }
        else if (this.catTail.reach > 0.05) {
            const tailDir = Math.max(-1, Math.min(1, (this.catTail.tipX - this.catCenterX) / (this.kbWidth * 0.5)));
            targetLean = tailDir * 0.14 * this.catTail.reach;
        }
        this.spineLean = this.spineLeanSpring.step(targetLean * peekCalm, dt);
        // Screen-center gaze basis on desktop (prevents cats parked in a screen corner from
        // permanently rolling their eyes toward the opposite corner!), smoothly blending into local
        // window eye contact whenever the cursor approaches or hovers over the pet itself.
        const eyeRefRelX = this.catCenterX / this.logicalW;
        const eyeRefRelY = (this.catTopY + 0.24 * this.catHeight) / this.logicalH;
        const localDx = this.cursorRelX - eyeRefRelX;
        const localDy = this.cursorRelY - eyeRefRelY;
        const localGx = Math.tanh(localDx * 2.15);
        const localGy = Math.tanh(localDy * 2.05);
        let gx = localGx;
        let gy = localGy;
        if (this.eyeGazeMode === 'screen' && this.hasGlobalScreenCursor && !this.embedded) {
            if (this.screenGazeAnchor) {
                const anchored = computeAnchoredScreenGaze(this.lastMouseNX, this.lastMouseNY, this.screenGazeAnchor);
                gx = anchored.gx;
                gy = anchored.gyDown;
            }
            else {
                const screenDx = Math.max(-1, Math.min(1, (this.lastMouseNX - 0.5) * 2));
                const screenDy = Math.max(-1, Math.min(1, (this.lastMouseNY - 0.5) * 2));
                const screenGx = Math.tanh(screenDx * 1.15);
                const screenGy = Math.tanh(screenDy * (screenDy < 0 ? 0.85 : 1.05));
                const localDist = Math.hypot(localDx, localDy);
                const localBlend = this.cursorOverCat ? 1 : 1 - smoothstep(0.38, 0.82, localDist);
                gx = screenGx * (1 - localBlend) + localGx * localBlend;
                gy = screenGy * (1 - localBlend) + localGy * localBlend;
            }
        }
        const wakeElapsed = (now - this.wakeAt) / 1000;
        const wakeShake = wakeElapsed >= 0 && wakeElapsed < 0.55
            ? Math.sin(wakeElapsed * 36) * 0.18 * (1 - wakeElapsed / 0.55)
            : 0;
        const fidgetTilt = act && act.kind === 'tilt' ? act.side * 0.19 * actEnv : 0;
        // Continuous smooth head cock when curious (never snaps left/right across dx=0!)
        const curiousCock = curiousClamped * 0.16 * gx;
        const sleepTilt = this.sleepAmount * 0.08;
        const chinSway = this.chinAmount > 0.05 ? Math.sin(this.elapsed * 3.4) * 0.10 * this.chinAmount : 0;
        const scruffTilt = -scruffClamped * this.scruffSwing * 0.16;
        const dizzyPost = this.dizzyAmount * (1 - scruffClamped * 0.55);
        const dizzySway = dizzyPost > 0.01 ? Math.sin(this.dizzyWobblePhase) * 0.21 * dizzyPost : 0;
        const dizzyRemMs = this.dizzyUntil - now;
        const dizzyRecoveryShake = !scruffWanted && this.dizzyAmount > 0.12 && dizzyRemMs > 0 && dizzyRemMs < 420
            ? Math.sin((1 - dizzyRemMs / 420) * Math.PI * 6) * 0.24 * (dizzyRemMs / 420)
            : 0;
        const treatTilt = 0;
        const thinkTilt = 0;
        const desiredHeadTilt = this.typingSway * 0.18 +
            this.typingHunch * (this.strikeRock * 0.065 - 0.02) +
            this.spineLean * 0.085 +
            fidgetTilt +
            curiousCock +
            sleepTilt +
            dozeTilt +
            groomHeadTilt +
            chinSway +
            scruffTilt +
            dizzySway + 0 + 0;
        this.headTilt = this.headTiltSpring.step(desiredHeadTilt, dt) + wakeShake + this.boopShake + dizzyRecoveryShake;
        this.petEnergy = Math.max(0, this.petEnergy - dt * (this.cursorOverCat ? 0.22 : 1.15));
        this.lastDt = dt;
        const lampCozySquint2D = false;
        const wantSquint = (this.petEnergy > 0.3 ||
            this.chinAmount > 0.25 ||
            this.kneadAmount > 0.3 ||
            this.waveAmount > 0.25 ||
            this.cheerAmount > 0.25 || false) &&
            !this.isCross &&
            !scruffWanted &&
            !boopActive &&
            !dizzyActive
            ? 1
            : 0;
        this.squintAmount += (wantSquint - this.squintAmount) * (1 - Math.exp(-12 * dt));
        const wantPrivacy = this.privacyMode ? 1 : 0;
        this.privacyClose += (wantPrivacy - this.privacyClose) * (1 - Math.exp(-14 * dt));
        if (this.purrAllowed && true &&
            !this.privacyMode &&
            !scruffWanted &&
            !dizzyActive) {
            if (this.chinAmount > 0.25) {
                catAudio.setPurrIntensity(this.chinAmount, 'chin');
            }
            else if (this.petEnergy > 0.3 && this.squintAmount > 0.25) {
                catAudio.setPurrIntensity(this.squintAmount, 'normal');
            }
            else if (this.kneadAmount > 0.25) {
                catAudio.setPurrIntensity(this.kneadAmount * 0.72, 'knead');
            }
            else if (now < this.companionPurrUntil) {
                catAudio.setPurrIntensity(0.42, 'chin');
            }
            else {
                catAudio.setPurrIntensity(0);
            }
        }
        else {
            catAudio.setPurrIntensity(0);
        }
        // Dynamic ear spring (5.2Hz, damping 0.36): perks up when curious/excited, flattens into airplane ears when cross, droops gently when scruffed, dizzy or yawning!
        const earTarget = 0.12 * this.typingEnergy * (1 - this.crossAmount) +
            0.16 * curiousClamped +
            0.08 * 0 +
            0.14 * peekClamped * (0.4 + 0.6 * this.peekHover) * (1 - this.privacyClose) + 0 -
            0.20 * 0 -
            0.34 * 0 -
            0.18 * this.squintAmount -
            0.58 * this.crossAmount -
            0.22 * scruffClamped -
            0.28 * this.dizzyAmount -
            0.26 * this.yawnAmount -
            0.22 * this.stretchAmount -
            0.12 * this.sleepAmount;
        this.earPerkSpring.step(earTarget, dt);
        {
            // Update plush cat tail key-patting physics for keys near the tail (and Plan A gamepad 3rd-hand!)
            if (this.privacyMode || this.asleep || false) {
                this.catTail.active = false;
                this.catTail.reach = this.catTail.reach;
                this.catTail.heldVks.clear();
            }
            const tailAge = Math.max(0, now - this.catTail.tapAt);
            const sinceLastPat = now - this.catTail.patAt;
            const tailPressing = this.catTail.active && (this.catTail.heldVks.size > 0 || false || sinceLastPat < 155);
            const sinceTailRelease = this.catTail.heldVks.size > 0 || false
                ? 0
                : Math.max(0, now - Math.max(this.catTail.patAt + 155, this.catTail.releaseAt));
            const releaseHoldMs = 460;
            if (this.catTail.active && !tailPressing && sinceTailRelease > 460) {
                this.catTail.active = false;
            }
            const targetReach = this.catTail.active ? 1 : 0;
            const reachRate = this.catTail.active ? 28 : 9.5;
            this.catTail.reach += (targetReach - this.catTail.reach) * (1 - Math.exp(-reachRate * dt));
            if (this.catTail.reach < 0.002 && !this.catTail.active)
                this.catTail.reach = 0;
            let targetHover = 0;
            if (this.catTail.active) {
                if (tailAge < 75) {
                    targetHover = Math.sin((tailAge / 75) * Math.PI) * 24;
                }
                else if (tailPressing) {
                    targetHover = 0;
                }
                else {
                    targetHover = 13 + Math.sin(now * 0.012) * 2.2;
                }
            }
            const hoverRate = tailAge < 75 ? 45 : tailPressing ? 52 : 16;
            this.catTail.hover += (targetHover - this.catTail.hover) * (1 - Math.exp(-hoverRate * dt));
            const tipFollow = 1 - Math.exp(-34 * dt);
            this.catTail.tipX += (this.catTail.targetX - this.catTail.tipX) * tipFollow;
            this.catTail.tipY += (this.catTail.targetY - this.catTail.tipY) * tipFollow;
            this.catTail.impactSquash = Math.max(0, this.catTail.impactSquash - dt * 6.5);
            // Smooth the near/far bezier blend used by drawTail() so hand-alternating typing sweeps the tail
            // silhouette around the hip instead of flickering between two shapes on every keystroke.
            const tailStartX = this.spinePoint(0.84, 0).x + 56;
            const tipRel = tailStartX - 10 - this.catTail.tipX;
            const targetCrossLeft = Math.max(0, Math.min(1, tipRel / (this.kbWidth * 0.65)));
            this.tailCrossLeft +=
                (targetCrossLeft - this.tailCrossLeft) * (1 - Math.exp(-9 * dt));
            // Rhythmic 3-beat grumpy tail desk-thump when cross (lift slowly -> slam hard -> bounce keyboard & dust puffs!)
            let targetThumpLift = 0;
            let targetThumpLash = 0;
            if (this.crossAmount > 0.08 && this.catTail.reach < 0.25) {
                const prevPhase = this.thumpPhase;
                this.thumpPhase += dt * 2.55;
                const beat = Math.floor(this.thumpPhase);
                const u = this.thumpPhase - beat;
                const restingBeat = beat % 4 === 3;
                if (!restingBeat) {
                    targetThumpLift =
                        u < 0.58
                            ? smoothstep(0, 0.58, u)
                            : u < 0.72
                                ? 1 - ((u - 0.58) / 0.14) ** 2
                                : 0;
                }
                targetThumpLash = Math.sin(this.thumpPhase * Math.PI * 0.5);
                const slamAt = beat + 0.72;
                if (!restingBeat && this.isCross && prevPhase < slamAt && this.thumpPhase >= slamAt) {
                    this.onTailDeskSlam(now);
                }
            }
            this.thumpLift += (targetThumpLift - this.thumpLift) * (1 - Math.exp(-38 * dt));
            this.thumpLash += (targetThumpLash - this.thumpLash) * (1 - Math.exp(-18 * dt));
        }
        this.deskHopY = this.deskHopSpring.step(0, dt);
        this.headsetSpring.step(this.headphonesOn ? 1 : 0, dt);
        // Floating sleepy comic "Z" particles when asleep (stop spawning shortly before 0 FPS
        // deep hibernation so existing particles float away cleanly instead of pausing mid-air)
        const sleepDurMs = this.deepSleepSinceMs > 0 ? Math.max(0, now - this.deepSleepSinceMs) : 0;
        const approachingZeroFps = !this.embedded && sleepDurMs >= this.getDeepSleepZeroFpsAfterMs() - 3000;
        if (this.sleepAmount > 0.68 && !approachingZeroFps && now >= this.nextZAt) {
            this.nextZAt = now + 1350;
            const headPt = this.spinePoint(0.18, 0);
            this.fxParticles.push({
                kind: 'z',
                x: headPt.x + 42,
                y: headPt.y - 18,
                vx: 9,
                vy: -24,
                size: 13,
                createdAt: now,
                lifetime: 2400,
            });
        }
        // Update FX particles (impact starburst, dust puffs, sleep Zzz)
        for (let i = this.fxParticles.length - 1; i >= 0; i--) {
            const fx = this.fxParticles[i];
            if (now - fx.createdAt >= fx.lifetime) {
                this.fxParticles.splice(i, 1);
                continue;
            }
            fx.x += fx.vx * dt;
            fx.y += fx.vy * dt;
            if (fx.kind === 'dust') {
                fx.vx *= Math.exp(-2.2 * dt);
                fx.vy *= Math.exp(-1.5 * dt);
            }
        }
        // Note: active emotional/physics transitions (curious, cross, scruff, boop, chin, tail poke,
        // edge-peek slide, sleep transition, wake shake, desk hop, non-Z FX) and ambient gaze/fidgets
        // are evaluated directly by computePacingTier() so they never tack an extra 2.2s of 60 FPS
        // tail-off onto finished transitions, settled edge-peek, or sleep entry.
        this.earTwitchLeft = Math.max(0, this.earTwitchLeft - dt * 8);
        this.earTwitchRight = Math.max(0, this.earTwitchRight - dt * 8);
        // Pause blinking while staring curiously at fast cursor!
        if (curiousNow && this.elapsed >= this.nextBlinkAt - 0.2) {
            this.nextBlinkAt = this.elapsed + 0.6;
        }
        if (!this.isBlinking && this.elapsed >= this.nextBlinkAt) {
            this.isBlinking = true;
            this.blinkProgress = 0;
        }
        if (this.isBlinking) {
            this.blinkProgress += dt * 12;
            if (this.blinkProgress >= 2) {
                this.isBlinking = false;
                this.blinkProgress = 0;
                this.nextBlinkAt = this.elapsed + 2.8 + Math.random() * 3.6;
            }
        }
        // 3) Silky normalized eye tracking (9.5Hz critically-damped -> liquid follow!) & 2.5D face turn (2.9Hz -> follows a beat behind!)
        const cursorRecentlyMoved = now - this.lastCursorEyeAt < 2400 || now - this.lastMouseMoveAt < 2400;
        const pureTypingGlance = cursorRecentlyMoved || curiousNow ? 0 : this.typingHunch;
        let targetGazeX = gx * (1 - pureTypingGlance * 0.45) +
            pureTypingGlance * Math.max(-1, Math.min(1, this.typingSway * 0.55 + this.lastKeyBias * 0.32));
        let targetGazeY = gy * (1 - pureTypingGlance * 0.45) + pureTypingGlance * 0.72;
        if (act && act.kind === 'look') {
            targetGazeX = targetGazeX * (1 - actEnv) + act.side * 0.85 * actEnv;
            targetGazeY = targetGazeY * (1 - actEnv) - 0.22 * actEnv;
        }
        if (act && act.kind === 'doze' && actU >= 0.54) {
            const post = (actU - 0.54) / 0.46;
            const glance = Math.sin(Math.min(1, post / 0.65) * Math.PI * 2) * 0.72;
            targetGazeX = glance;
            targetGazeY = -0.14;
        }
        if (this.tailGlanceAmount > 0.05) {
            targetGazeX = targetGazeX * (1 - this.tailGlanceAmount * 0.85) + 0.92 * this.tailGlanceAmount * 0.85;
            targetGazeY = targetGazeY * (1 - this.tailGlanceAmount * 0.6) + 0.35 * this.tailGlanceAmount * 0.6;
        }
        if (this.crossAmount > 0.05) {
            // Stable huffy side-glance (locked direction -> zero sudden left/right snap when cursor crosses center!)
            const huffX = this.crossHuffDir * 0.72 * this.crossAmount;
            targetGazeX = targetGazeX * (1 - this.crossAmount * 0.62) + huffX * 0.62;
        }
        this.eyeLookX = Math.max(-1.05, Math.min(1.05, this.eyeXSpring.step(targetGazeX, dt)));
        this.eyeLookY = Math.max(-1.05, Math.min(1.05, this.eyeYSpring.step(targetGazeY, dt)));
        const huffFace = this.crossAmount * this.crossHuffDir * 7.5;
        const lookFace = act && act.kind === 'look' ? act.side * 5.5 * actEnv : 0;
        const tailGlanceFace = this.tailGlanceAmount * 7.0;
        const thinkFace = (-3.8 + Math.sin(0 * 0.5) * 2.2) * 0;
        const treatFace = 0;
        const targetFaceTurn = this.privacyMode
            ? 0
            :
                gx * (5.2 + curiousClamped * 3.8) * (1 - this.crossAmount * 0.75) * (1 - this.tailGlanceAmount * 0.7) * (1 - 0 * 0.75) +
                    huffFace +
                    lookFace +
                    tailGlanceFace +
                    thinkFace +
                    this.spineLean * 8.0 +
                    this.typingSway * 8.5 +
                    pureTypingGlance * 1.5;
        this.faceTurnX = this.faceTurnSpring.step(targetFaceTurn, dt);
        for (const anim of this.keyAnims.values()) {
            if (!anim.pressed && anim.pressAmount > 0) {
                anim.pressAmount = Math.max(0, anim.pressAmount - dt * 5.0);
            }
        }
        this.updatePaw(this.leftPaw, dt, now);
        this.updatePaw(this.rightPaw, dt, now);
        const beforeLen = this.bubbles.length;
        this.bubbles = this.bubbles.filter((b) => now - b.createdAt < b.lifetime);
        if (this.bubbles.length !== beforeLen) {
            this.layoutBubbles();
        }
        for (const b of this.bubbles) {
            const age = (now - b.createdAt) / b.lifetime;
            b.x += (b.targetX - b.x) * (1 - Math.exp(-18 * dt));
            const desiredY = b.targetY - age * 10;
            b.y += (desiredY - b.y) * (1 - Math.exp(-16 * dt));
        }
    }
    private latestHeldKeyFor(side: 'left' | 'right'): {
        side: 'left' | 'right';
        specId: string;
        x: number;
        y: number;
        at: number;
    } | null {
        let best: {
            side: 'left' | 'right';
            specId: string;
            x: number;
            y: number;
            at: number;
        } | null = null;
        for (const entry of this.heldKeys.values()) {
            if (entry.side === side && (!best || entry.at >= best.at)) {
                best = entry;
            }
        }
        return best;
    }
    private updatePaw(paw: PawState, dt: number, now: number): void {
        const liveMouseX = this.mouseBaseX + this.mouseOffsetX;
        const liveMouseY = this.mouseBaseY + this.mouseOffsetY;
        const heldKey = this.latestHeldKeyFor(paw.side);
        const sideSign = paw.side === 'left' ? -1 : 1;
        const act = this.idleAct;
        const actU = act ? Math.max(0, Math.min(1, (now - act.t0) / act.dur)) : 0;
        // Special posture overrides: privacy paw-over-eyes > scruffed dangle > edge-peek grip > groom face-wash > gamepad > stretch > knead
        if (this.privacyClose > 0.05 && true && true) {
            paw.mode = 'privacy';
            const breathNow = Math.sin(this.breathPhase);
            const headPt = this.spinePoint(0.24, breathNow);
            const wShift = this.faceTurnX * 0.72;
            const cos = Math.cos(this.headTilt);
            const sin = Math.sin(this.headTilt);
            const spacing = 1.0;
            const eyeOffY = 0;
            const shyPulse = Math.max(0, 1 - (now - this.privacyTypingAt) / 260);
            const shyBob = Math.sin(shyPulse * Math.PI) * 3.2;
            const lx = wShift + sideSign * (22.5 * 1 - shyBob * 0.35);
            const ly = -1 + 0 + 1.5 - shyBob;
            paw.target = {
                x: headPt.x + lx * cos - ly * sin,
                y: headPt.y + lx * sin + ly * cos,
            };
        }
        else if (this.scruffAmount > 0.14 && !this.privacyMode) {
            paw.mode = 'scruff';
            const chestSp = this.spinePoint(0.72, 0);
            const clampedSwing = Math.max(-1.6, Math.min(1.6, this.scruffSwing));
            const dangleSway = clampedSwing * 7.5 + Math.sin(this.elapsed * 5.2 + sideSign * 0.7) * 2.5;
            paw.target = {
                x: chestSp.x + sideSign * 22 + dangleSway,
                y: chestSp.y + 8 + Math.abs(clampedSwing) * 2.0,
            };
        }
        else if (act &&
            act.kind === 'groom' &&
            ((act.side < 0 && paw.side === 'left') || (act.side > 0 && paw.side === 'right')) &&
            this.groomAmount > 0.08 &&
            !heldKey) {
            paw.mode = 'groom';
            const headPt = this.spinePoint(0.24, 0);
            const mouthX = headPt.x + this.faceTurnX * 0.55 + sideSign * 14;
            const mouthY = headPt.y + 20;
            if (actU < 0.44) {
                // Phase 1: raise paw to mouth & bob gently while licking
                const lickBeat = actU > 0.12 ? Math.sin((((actU - 0.12) / 0.32) * 2 % 1) * Math.PI) : 0;
                paw.target = {
                    x: mouthX,
                    y: mouthY - lickBeat * 5.5,
                };
            }
            else {
                // Phase 2: lift high over ear & wipe smoothly down across cheek twice!
                const wp = Math.min(1.999, ((actU - 0.44) / 0.40) * 2);
                const frac = wp % 1;
                if (frac < 0.35) {
                    const u = frac / 0.35;
                    paw.target = {
                        x: mouthX + sideSign * 26 * u,
                        y: mouthY - 52 * u,
                    };
                }
                else {
                    const u = (frac - 0.35) / 0.65;
                    paw.target = {
                        x: headPt.x + sideSign * (42 - u * 16),
                        y: headPt.y - 34 + u * 50,
                    };
                }
            }
        }
        else if (paw.side === 'right' && true && false && false &&
            !heldKey) {
            paw.mode = 'think';
            const breathNow = Math.sin(this.breathPhase);
            const headPt = this.spinePoint(0.24, breathNow);
            const bob = Math.sin(0 * 2.0) * 2.2;
            const lx = 24 + this.faceTurnX * 0.45;
            const ly = 22 + bob;
            const cos = Math.cos(this.headTilt);
            const sin = Math.sin(this.headTilt);
            paw.target = {
                x: headPt.x + lx * cos - ly * sin,
                y: headPt.y + lx * sin + ly * cos,
            };
        }
        else if (this.stretchAmount > 0.10 && !heldKey && paw.mode !== 'mouse') {
            paw.mode = 'stretch';
            const kbTopY = this.kbCenterY - this.kbHeight * 0.28;
            const reach = this.stretchAmount;
            paw.target = {
                x: this.catCenterX + sideSign * (24 + reach * 34),
                y: this.catBaseY + reach * (kbTopY - this.catBaseY + 12),
            };
        }
        else if (paw.side === 'right' && this.waveAmount > 0.08 && !heldKey && paw.mode !== 'mouse') {
            paw.mode = 'wave';
            const headPt = this.spinePoint(0.24, 0);
            paw.target = {
                x: headPt.x + 48 + Math.sin(this.wavePhase) * 14,
                y: headPt.y + 4 + Math.cos(this.wavePhase) * 6,
            };
        }
        else if (this.cheerAmount > 0.08 && !heldKey && paw.mode !== 'mouse') {
            paw.mode = 'cheer';
            const headPt = this.spinePoint(0.24, 0);
            const hop = Math.abs(Math.sin(this.cheerPhase + (paw.side === 'left' ? 0 : 0.45)));
            paw.target = {
                x: headPt.x + sideSign * 52 + Math.sin(this.cheerPhase) * 6,
                y: headPt.y + 8 - hop * 15,
            };
        }
        else if (this.kneadAmount > 0.10 && !heldKey && paw.mode !== 'mouse') {
            paw.mode = 'knead';
            const phase = this.kneadPhase + (paw.side === 'left' ? 0 : Math.PI);
            const lift = Math.max(0, Math.sin(phase));
            const press = Math.max(0, -Math.sin(phase));
            const rimY = this.kbCenterY - this.kbHeight * 0.36;
            paw.target = {
                x: this.catCenterX + sideSign * 28,
                y: rimY - lift * 13 + press * 3.5,
            };
            if (press > 0.72) {
                paw.impactSquash = Math.max(paw.impactSquash, press * 0.55);
            }
        }
        else if (paw.side === 'left' && false &&
            !heldKey && true) {
            paw.mode = 'lamp_pull';
            const handle = this.getNightLampHandle2D();
            const approachOff = (1 - 0) * 16;
            paw.target = {
                x: handle.x + 4 + approachOff,
                y: handle.y - 2 + (1 - 0) * 8,
            };
        }
        else if (paw.mode === 'privacy' ||
            paw.mode === 'scruff' || false ||
            paw.mode === 'groom' || false ||
            paw.mode === 'stretch' ||
            paw.mode === 'knead' || false || false || false ||
            paw.mode === 'wave' ||
            paw.mode === 'cheer') {
            paw.mode = heldKey ? 'poke' : 'idle';
        }
        if (paw.mode === 'mouse') {
            {
                const lrBias = this.mouseLeftPress - this.mouseRightPress;
                const anyClickPress = Math.max(this.mouseLeftPress, this.mouseRightPress, this.mouseMiddlePress);
                // Mouse always stays cat-facing (#92): palm heel at TOP, LMB = inner/+X, RMB = outer/-X
                paw.target =
                    {
                        x: liveMouseX + 1.2 + lrBias * 6.4,
                        y: liveMouseY - 11.5 + anyClickPress * 3.6,
                    };
            }
            const stillHolding = this.mouseLeftDown ||
                this.mouseRightDown ||
                this.mouseMiddleDown || false ||
                now - this.lastMouseMoveAt < 2200;
            if (!stillHolding) {
                paw.mode = heldKey ? 'poke' : 'idle';
            }
        }
        else if (paw.mode !== 'privacy' &&
            paw.mode !== 'scruff' && true &&
            paw.mode !== 'groom' && true &&
            paw.mode !== 'stretch' &&
            paw.mode !== 'knead' && true && true && true &&
            paw.mode !== 'wave' &&
            paw.mode !== 'cheer') {
            if (heldKey) {
                // Keep paw pressed down onto the held keycap until keyUp (Fixes #3)
                paw.mode = 'poke';
                paw.target = { x: heldKey.x, y: heldKey.y };
                paw.pokeTime = Math.min(paw.pokeTime + dt, 0.10);
                paw.lastActiveAt = now;
            }
            else if (paw.mode === 'poke') {
                paw.pokeTime += dt;
                if (paw.pokeTime > 0.13) {
                    if (paw.side === 'left' && (this.mouseLeftDown || this.mouseRightDown || now - this.lastMouseMoveAt < 450)) {
                        paw.mode = 'mouse';
                    }
                    else if (now - this.lastAnyKeyAt < 650 || this.heldKeys.size > 0) {
                        paw.mode = 'curled';
                    }
                    else {
                        paw.mode = 'idle';
                    }
                }
            }
            else if (paw.mode === 'curled') {
                if (now - this.lastAnyKeyAt > 680 && this.heldKeys.size === 0) {
                    paw.mode = 'idle';
                }
            }
            if (paw.mode === 'curled') {
                paw.target = this.getLiveCurledPawPos(paw, 0);
            }
            else if (paw.mode === 'idle') {
                const baseSp = this.spinePoint(1.0, 0);
                paw.target = { x: baseSp.x + (paw.side === 'left' ? -19 : 19), y: baseSp.y };
            }
        }
        // Unconditionally stable, framerate-independent tracking (ZERO Euler spring overshoot at any FPS!)
        const followRate = paw.mode === 'poke'
            ? 42
            :
                paw.mode === 'mouse'
                    ? 32
                    : paw.mode === 'curled'
                        ? 30
                        : paw.mode === 'privacy'
                            ? 28
                            : paw.mode === 'groom' || paw.mode === 'knead' || paw.mode === 'scruff' || false
                                ? 22
                                : 26;
        const follow = 1 - Math.exp(-followRate * dt);
        paw.pos.x += (paw.target.x - paw.pos.x) * follow;
        paw.pos.y += (paw.target.y - paw.pos.y) * follow;
        paw.vel.x = 0;
        paw.vel.y = 0;
        // Retract-then-seat / retract-then-curl + instant opaque extend (#126):
        // 1) When extending into an active arm (poke/mouse/etc.), drop idle/curl immediately so the
        //    extending arm is 100% solid opaque instead of double-exposing with the chest/idle leg.
        // 2) When returning to idle/curled, wait until the arm is actually back near the torso/chest
        //    before blending in seated leg lines or curled paw — zero floating translucent afterimages.
        const distToTarget = Math.hypot(paw.target.x - paw.pos.x, paw.target.y - paw.pos.y);
        const wantIdle = paw.mode === 'idle' && (paw.idleWeight > 0.25 || distToTarget < 14) ? 1 : 0;
        const wantCurl = paw.mode === 'curled' && (paw.curlWeight > 0.25 || distToTarget < 18) ? 1 : 0;
        const settleRate = 1 - Math.exp(-32 * dt);
        if (paw.mode !== 'idle') {
            paw.idleWeight = 0;
        }
        else {
            paw.idleWeight += (wantIdle - paw.idleWeight) * settleRate;
        }
        if (paw.mode !== 'curled') {
            paw.curlWeight = 0;
        }
        else {
            paw.curlWeight += (wantCurl - paw.curlWeight) * settleRate;
        }
        if (paw.idleWeight > 0.992)
            paw.idleWeight = 1;
        else if (paw.idleWeight < 0.008)
            paw.idleWeight = 0;
        if (paw.curlWeight > 0.992)
            paw.curlWeight = 1;
        else if (paw.curlWeight < 0.008)
            paw.curlWeight = 0;
        // Hard guarantee: while poking a key, paw tip stays strictly on top of the keyboard surface
        if (paw.mode === 'poke') {
            const clamped = this.clampToKeyboardSurface(paw.pos);
            if (clamped.y < paw.pos.y || Math.abs(clamped.x - paw.pos.x) > 0.01) {
                paw.pos.x = clamped.x;
                paw.pos.y = Math.min(paw.pos.y, clamped.y);
            }
        }
        paw.impactSquash = Math.max(0, paw.impactSquash - dt * 7.5);
        const smearDecay = paw.mode === 'idle' || paw.mode === 'curled' ? 14.0 : 3.8;
        for (const s of paw.smears) {
            s.alpha -= dt * smearDecay;
        }
        paw.smears = paw.smears.filter((s) => s.alpha > 0.02);
    }
    // ---- High-fidelity true-scale rendering ----
    private render(): void {
        const ctx = this.ctx;
        const cw = this.canvas.width;
        const ch = this.canvas.height;
        if (this.chromaKeyBg) {
            ctx.fillStyle = this.chromaKeyBg;
            ctx.fillRect(0, 0, cw, ch);
        }
        else {
            ctx.clearRect(0, 0, cw, ch);
        }
        ctx.save();
        const { offsetX, offsetY, uniformScale } = this.getViewportTransform();
        ctx.translate(offsetX, offsetY);
        ctx.scale(uniformScale, uniformScale);
        const breath = Math.sin(this.breathPhase) * (1.0 + this.sleepAmount * 0.65);
        const purrShift = this.squintAmount > 0.4 ? Math.sin(this.elapsed * 22) * 0.45 * this.squintAmount : 0;
        const now = performance.now();
        const peekP = Math.max(0, Math.min(1, 0));
        let leftTapTarget = 0;
        let rightTapTarget = 0;
        for (const h of this.heldKeys.values()) {
            if (h.side === 'left')
                leftTapTarget = 1;
            else
                rightTapTarget = 1;
        }
        const spriteMouseActive = !this.privacyMode &&
            this.sleepAmount < 0.45 && true &&
            this.mouseVisible &&
            (this.mouseLeftDown ||
                this.mouseRightDown ||
                now - this.lastMouseMoveAt < 1050 ||
                now - this.lastMouseClickAt < 900);
        const spriteMouseTarget = this.mouseVisible && true
            ? {
                x: this.mouseBaseX + this.mouseOffsetX,
                y: this.mouseBaseY + this.deskHopY + this.mouseOffsetY,
            }
            : null;
        const spriteMouseHome = this.mouseVisible && true
            ? { x: this.mouseBaseX, y: this.mouseBaseY + this.deskHopY }
            : null;
        if (!spriteMouseActive &&
            ((this.leftPaw.mode === 'poke' && now - this.leftPaw.lastActiveAt < 130) ||
                this.leftPaw.impactSquash > 0.15)) {
            leftTapTarget = Math.max(leftTapTarget, 0.94);
        }
        if ((this.rightPaw.mode === 'poke' && now - this.rightPaw.lastActiveAt < 130) ||
            this.rightPaw.impactSquash > 0.15) {
            rightTapTarget = Math.max(rightTapTarget, 0.94);
        }
        const leftOffsetX = Math.max(-22, Math.min(22, (this.leftPaw.pos.x - (this.catCenterX - 24)) * 0.14));
        const rightOffsetX = Math.max(-22, Math.min(22, (this.rightPaw.pos.x - (this.catCenterX + 24)) * 0.14));
        const spriteState = {
            dt: this.lastDt,
            catCenterX: this.catCenterX,
            catTopY: this.catTopY,
            catBaseY: this.catBaseY,
            catHeight: this.catHeight,
            kbCenterY: this.kbCenterY,
            kbHeight: this.kbHeight,
            lookX: this.eyeLookX,
            lookY: this.eyeLookY,
            leftTapTarget,
            rightTapTarget,
            leftOffsetX,
            rightOffsetX,
            leftPawPosition: { x: this.leftPaw.pos.x, y: this.leftPaw.pos.y },
            rightPawPosition: { x: this.rightPaw.pos.x, y: this.rightPaw.pos.y },
            leftPawMode: this.leftPaw.mode,
            rightPawMode: this.rightPaw.mode,
            tailPosition: { x: this.catTail.tipX, y: this.catTail.tipY - this.catTail.hover - 2 },
            tailReach: this.privacyMode ? 0 : this.catTail.reach,
            tailTyping: !this.privacyMode && this.catTail.active,
            squash: this.squashSpring.x,
            headTilt: this.headTilt,
            purrShift,
            scruffAmount: this.scruffAmount,
            scruffSwing: this.scruffSwing,
            petEnergy: this.petEnergy,
            petSessionId: this.petSessionId,
            boopAmount: this.boopAmount,
            sleepAmount: this.sleepAmount,
            blinkProgress: this.blinkProgress,
            privacyMode: this.privacyMode,
            mouseActive: spriteMouseActive,
            mouseLeftDown: this.mouseLeftDown,
            mouseRightDown: this.mouseRightDown,
            mouseTarget: spriteMouseTarget,
            mouseHome: spriteMouseHome,
            thinkAmt: 0,
            thinkPhase: 0,
        };
        // Layer 1: Custom sprite body (behind mechanical keyboard)
        ctx.save();
        if (peekP > 0.004) {
            const { tx, ty, rot, pivotX, pivotY } = this.peekTransform;
            ctx.translate(pivotX + tx, pivotY + ty);
            ctx.rotate(rot);
            ctx.translate(-pivotX, -pivotY);
        }
        this.plazaSprite2d.renderBody(ctx, spriteState);
        ctx.restore();
        // Layer 2: KuroCat's real 2D mechanical keyboard, mouse/tablet or gamepad
        if (peekP < 0.78 && this.plazaSprite2d.shouldShowKeyboard()) {
            {
                ctx.save();
                if (peekP > 0.01) {
                    ctx.globalAlpha = Math.max(0, 1 - peekP * 1.35);
                    ctx.translate(0, peekP * 54);
                }
                if (this.mouseVisible) {
                    this.drawMiniMouse(ctx);
                }
                this.drawKeyboard(ctx);
                if (this.mouseVisible)
                    this.drawPadClick(ctx);
                ctx.restore();
            }
        }
        // Layer 3: Custom sprite paws slapping real keys in front of keyboard
        if (peekP < 0.35) {
            ctx.save();
            if (peekP > 0.004) {
                const { tx, ty, rot, pivotX, pivotY } = this.peekTransform;
                ctx.translate(pivotX + tx, pivotY + ty);
                ctx.rotate(rot);
                ctx.translate(-pivotX, -pivotY);
            }
            if (peekP > 0.01) {
                ctx.globalAlpha = Math.max(0, 1 - peekP * 3.0);
            }
            this.plazaSprite2d.renderPaws(ctx, spriteState);
            this.drawThinkFxParticles(ctx, now);
            ctx.restore();
        }
        // Layer 4: Keycap bubbles & mouse click badges
        if (this.showKeyBubbles && !this.privacyMode && true && peekP < 0.4) {
            this.drawKeyBubbles(ctx);
            this.drawMouseBadges(ctx);
        }
        ctx.restore();
        return;
    }
    private onTailDeskSlam(now: number): void {
        this.lastSlamAt = now;
        const hipRight = this.spinePoint(0.84, 0);
        const slamX = Math.min(this.logicalW - 22, hipRight.x + 132);
        const slamY = hipRight.y + 30;
        // Comic white starburst impact + 3 playful dust puffs!
        this.fxParticles.push({
            kind: 'bang',
            x: slamX,
            y: slamY - 4,
            vx: 0,
            vy: -8,
            size: 16,
            createdAt: now,
            lifetime: 240,
        });
        for (const s of [-1, 0, 1]) {
            this.fxParticles.push({
                kind: 'dust',
                x: slamX + s * 6,
                y: slamY,
                vx: s * 36 + (Math.random() - 0.5) * 14,
                vy: -24 - Math.random() * 18,
                size: 6.5 + Math.random() * 2.5,
                createdAt: now,
                lifetime: 460,
            });
        }
        this.deskHopSpring.kick(-38);
        this.squashSpring.kick(2.4);
    }
    private drawThinkFxParticles(ctx: CanvasRenderingContext2D, now: number): void {
        for (const fx of this.fxParticles) {
            if (fx.kind !== 'think')
                continue;
            const age = now - fx.createdAt;
            const u = Math.max(0, Math.min(1, age / fx.lifetime));
            ctx.save();
            this.renderThinkBubbleCluster(ctx, fx, age, u);
            ctx.restore();
        }
    }
    private renderThinkBubbleCluster(ctx: CanvasRenderingContext2D, fx: CatFxParticle, age: number, u: number): void {
        const swayX = Math.sin(age * 0.0026) * 4.5;
        const pop = Math.min(1, u / 0.22);
        const sc = (0.68 + 0.36 * pop + u * 0.14) * (fx.size / 16);
        const alpha = Math.min(1, u / 0.18) * Math.max(0, Math.min(1, (1 - u) / 0.32));
        ctx.globalAlpha *= alpha;
        ctx.translate(fx.x + swayX, fx.y);
        ctx.scale(sc, sc);
        const dots: Array<[
            number,
            number,
            number
        ]> = [
            [-8.5, 7.5, 2.7],
            [-1.8, 0.8, 4.2],
            [7.2, -7.2, 6.2],
        ];
        for (const [cx, cy, r] of dots) {
            const grad = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.12, cx, cy, r);
            grad.addColorStop(0, '#ffffff');
            grad.addColorStop(0.55, '#f6f2ff');
            grad.addColorStop(1, '#dcd3fc');
            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.fillStyle = grad;
            ctx.fill();
            ctx.lineWidth = 1.65;
            ctx.strokeStyle = '#242038';
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(cx - r * 0.28, cy - r * 0.28, Math.max(0.75, r * 0.22), 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
            ctx.fill();
        }
    }
    private drawPadClick(ctx: CanvasRenderingContext2D): void {
        const mark = this.pad.clickMark();
        if (!mark || this.privacyMode)
            return;
        const p = this.padWorldPoint(mark.point);
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(this.kbTiltRad);
        const flatten = this.padDepth / (this.padWidth * PAD_DEPTH_RATIO);
        ctx.transform(1, 0, this.padShear * flatten, flatten, 0, 0);
        ctx.globalAlpha *= mark.opacity;
        drawClickMark(ctx, 6.8 * mark.scale);
        ctx.restore();
    }
    private drawMiniMouse(ctx: CanvasRenderingContext2D): void {
        const mx = this.mouseBaseX + this.mouseOffsetX;
        const my = this.mouseBaseY + this.mouseOffsetY + this.deskHopY * 1.35;
        if (this.isMilkTeaRgbMouse()) {
            this.drawMilkTeaRgbMouse(ctx, mx, my);
            return;
        }
        const rx = 18.5;
        const ry = 23.0;
        const lPress = this.mouseLeftPress;
        const rPress = this.mouseRightPress;
        const mPress = Math.max(this.mouseMiddlePress, this.mouseScrollFlash);
        const colors = this.getMouseButtonColors();
        ctx.save();
        ctx.translate(mx, my);
        ctx.rotate(-0.06);
        // Soft 3D base rim / drop shadow
        ctx.save();
        if (!this.chromaKeyBg && true) {
            ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
            ctx.shadowBlur = 0; /* perf: no per-frame blur */
            ctx.shadowOffsetY = 3.5;
        }
        ctx.fillStyle = '#c8cac4';
        ctx.beginPath();
        ctx.ellipse(0, 1.8, 18.5, 23, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        // Main mouse palm shell (rear/palm at TOP closest to cat; split L/R buttons at BOTTOM pointing away from cat)
        ctx.fillStyle = this.cachedLinearGradient('mouse:palm', 0, -23, 0, 2, [
            [0.0, '#ecece7'],
            [1.0, '#f4f4f0'],
        ]);
        ctx.beginPath();
        ctx.ellipse(0, 0, 18.5, 23, 0, 0, Math.PI * 2);
        ctx.fill();
        // Clip inside mouse silhouette to render strictly separated Left / Right front button plates!
        // Mouse always stays cat-facing (#92): palm at TOP, buttons at BOTTOM, L = +X (inner), R = -X (outer)
        ctx.save();
        ctx.beginPath();
        ctx.ellipse(0, 0, 18.5 - 0.5, 23 - 0.5, 0, 0, Math.PI * 2);
        ctx.clip();
        const traceSeam = () => {
            ctx.moveTo(-18.5 - 2, -0.8);
            ctx.quadraticCurveTo(0, 1.8, 18.5 + 2, -0.8);
        };
        // 1) Left Mouse Button plate (+X half -> inner-bottom in cat-facing orientation)
        ctx.beginPath();
        ctx.moveTo(0, 0.5);
        ctx.quadraticCurveTo(18.5 * 0.52, 0.4, 18.5 + 2, -0.8);
        ctx.lineTo(18.5 + 2, 23 + 2);
        ctx.lineTo(0, 23 + 2);
        ctx.closePath();
        ctx.fillStyle = lPress > 0.08 ? colors.left : '#fafaf7';
        ctx.fill();
        if (lPress > 0.08) {
            ctx.fillStyle = `rgba(18, 22, 28, ${(0.18 * lPress).toFixed(3)})`;
            ctx.fillRect(0, -1, 18.5 + 2, 3.8);
            ctx.fillRect(0, -1, 2.2, 23 + 2);
        }
        // 2) Right Mouse Button plate (-X half -> outer-bottom in cat-facing orientation)
        ctx.beginPath();
        ctx.moveTo(-18.5 - 2, -0.8);
        ctx.quadraticCurveTo(-18.5 * 0.52, 0.4, 0, 0.5);
        ctx.lineTo(0, 23 + 2);
        ctx.lineTo(-18.5 - 2, 23 + 2);
        ctx.closePath();
        ctx.fillStyle = rPress > 0.08 ? colors.right : '#fafaf7';
        ctx.fill();
        if (rPress > 0.08) {
            ctx.fillStyle = `rgba(18, 22, 28, ${(0.18 * rPress).toFixed(3)})`;
            ctx.fillRect(-18.5 - 2, -1, 18.5 + 2, 3.8);
            ctx.fillRect(-2.2, -1, 2.2, 23 + 2);
        }
        // Crisp horizontal palm-to-button seam & vertical center L/R split line
        ctx.strokeStyle = 'rgba(42, 45, 52, 0.56)';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        traceSeam();
        ctx.stroke();
        ctx.strokeStyle = 'rgba(42, 45, 52, 0.66)';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(0, 0.6);
        ctx.lineTo(0, 23 + 1);
        ctx.stroke();
        // Recessed scroll wheel housing + interactive wheel (middle click & scroll glow)
        ctx.fillStyle = '#2d2f36';
        this.roundRect(ctx, -2.5, 4.2, 5.0, 9.4, 2.5);
        ctx.fill();
        ctx.fillStyle = mPress > 0.12 ? colors.middle : '#6b6f78';
        this.roundRect(ctx, -1.7, 5.0 + this.mouseMiddlePress * 0.8, 3.4, 7.6, 1.7);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(-1.0, 8.8 + this.mouseMiddlePress * 0.8);
        ctx.lineTo(1.0, 8.8 + this.mouseMiddlePress * 0.8);
        ctx.stroke();
        // Always draw upright crisp L / R button legends in unobstructed front tips!
        ctx.font = '800 7.6px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = lPress > 0.12 ? '#14161a' : 'rgba(72, 76, 86, 0.56)';
        ctx.fillText('L', 7.4, 14.0 + lPress * 0.9);
        ctx.fillStyle = rPress > 0.12 ? '#ffffff' : 'rgba(72, 76, 86, 0.56)';
        ctx.fillText('R', -7.4, 14.0 + rPress * 0.9);
        ctx.restore(); // end mouse clip
        // Crisp outer silhouette stroke
        ctx.strokeStyle = '#2b2d34';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.ellipse(0, 0, 18.5, 23, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }
    private drawMilkTeaRgbMouse(ctx: CanvasRenderingContext2D, mx: number, my: number): void {
        const rx = 19.6;
        const ry = 24.8;
        const lPress = this.mouseLeftPress;
        const rPress = this.mouseRightPress;
        const mPress = Math.max(this.mouseMiddlePress, this.mouseScrollFlash);
        const anyAct = Math.max(lPress, rPress, mPress);
        ctx.save();
        ctx.translate(mx, my);
        ctx.rotate(-0.06);
        ctx.save();
        if (!this.chromaKeyBg && true) {
            ctx.shadowColor = 'rgba(72, 52, 36, 0.28)';
            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 3.2;
        }
        ctx.fillStyle = 'rgba(214, 196, 172, 0.88)';
        this.roundRect(ctx, -19.6, -24.8 + 1.8, 19.6 * 2, 24.8 * 2, 19.6 * 0.88);
        ctx.fill();
        ctx.restore();
        const shellGrad = ctx.createLinearGradient(-19.6, -24.8, 19.6, 24.8);
        shellGrad.addColorStop(0.0, 'rgba(247, 237, 223, 0.94)');
        shellGrad.addColorStop(0.5, 'rgba(239, 224, 203, 0.92)');
        shellGrad.addColorStop(1.0, 'rgba(229, 211, 187, 0.95)');
        ctx.fillStyle = shellGrad;
        this.roundRect(ctx, -19.6, -24.8, 19.6 * 2, 24.8 * 2, 19.6 * 0.88);
        ctx.fill();
        ctx.fillStyle = 'rgba(252, 245, 236, 0.65)';
        this.roundRect(ctx, -19.6 + 2.3, -24.8 + 2.3, (19.6 - 2.3) * 2, (24.8 - 2.3) * 2, (19.6 - 2.3) * 0.84);
        ctx.fill();
        const ringCx = 0;
        const ringCy = -8.6;
        const outerR = 12.6;
        const innerR = 6.9;
        const haloGrad = ctx.createRadialGradient(0, ringCy, 6.9 * 0.8, 0, ringCy, 12.6 + 3.2);
        haloGrad.addColorStop(0, `rgba(255, 198, 226, ${(0.28 + anyAct * 0.16).toFixed(2)})`);
        haloGrad.addColorStop(0.65, `rgba(146, 222, 255, ${(0.22 + anyAct * 0.14).toFixed(2)})`);
        haloGrad.addColorStop(1, 'rgba(255, 220, 190, 0)');
        ctx.fillStyle = haloGrad;
        ctx.beginPath();
        ctx.arc(0, ringCy, 12.6 + 3.2, 0, Math.PI * 2);
        ctx.fill();
        const segCount = 16;
        const stepAng = (Math.PI * 2) / 16;
        const rotBase = this.foundationRgbPhase * 0.7;
        for (let i = 0; i < 16; i++) {
            const a0 = rotBase + i * stepAng + 0.04;
            const a1 = rotBase + (i + 1) * stepAng - 0.04;
            const hue = ((i / 16) * 360 + this.foundationRgbPhase * 55) % 360;
            ctx.fillStyle = `hsla(${hue.toFixed(1)}, 94%, ${anyAct > 0.1 ? 74 : 70}%, 0.94)`;
            ctx.beginPath();
            ctx.arc(0, ringCy, 12.6, a0, a1);
            ctx.arc(0, ringCy, 6.9, a1, a0, true);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.lineWidth = 0.55;
            ctx.stroke();
        }
        ctx.fillStyle = '#f5ead9';
        ctx.strokeStyle = '#d4be9f';
        ctx.lineWidth = 1.05;
        ctx.beginPath();
        ctx.arc(0, ringCy, 6.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        const badgeImg = null;
        {
            // Cute minimalist pastel paw emblem fallback when no custom badge image is provided
            ctx.fillStyle = '#d69eb3';
            ctx.beginPath();
            ctx.ellipse(0, ringCy + 1.4, 2.5, 1.9, 0, 0, Math.PI * 2);
            ctx.fill();
            for (const [tx, ty] of [[-2.4, -1.2], [0, -2.1], [2.4, -1.2]]) {
                ctx.beginPath();
                ctx.arc(0 + tx, ringCy + ty, 1.05, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        const drawSplitCap = (isLeft: boolean, press: number) => {
            const bx = isLeft ? 3.5 : -15.4;
            const by = 4.6 + press * 1.15;
            const bw = 11.9;
            const bh = 17.6;
            ctx.save();
            ctx.fillStyle = press > 0.1 ? '#e298b2' : '#d5c4ae';
            this.roundRect(ctx, bx, by + 1.2, 11.9, 17.6, 5.4);
            ctx.fill();
            const capGrad = ctx.createLinearGradient(bx, by, bx, by + 17.6);
            if (press > 0.1) {
                capGrad.addColorStop(0, '#ffd8e6');
                capGrad.addColorStop(1, '#ffb8d1');
            }
            else {
                capGrad.addColorStop(0, '#fffcf7');
                capGrad.addColorStop(1, '#f4eadc');
            }
            ctx.fillStyle = capGrad;
            ctx.strokeStyle = press > 0.1 ? '#d17b9c' : '#cbb79e';
            ctx.lineWidth = 0.85;
            this.roundRect(ctx, bx, by, 11.9, 17.6, 5.4);
            ctx.fill();
            ctx.stroke();
            ctx.strokeStyle = 'rgba(202, 182, 158, 0.34)';
            ctx.lineWidth = 0.5;
            ctx.beginPath();
            for (let gy = by + 4.2; gy <= by + 17.6 - 4.2; gy += 3.2) {
                ctx.moveTo(bx + 2.5, gy);
                ctx.lineTo(bx + 11.9 - 2.5, gy);
            }
            ctx.stroke();
            ctx.font = '700 6.2px "Segoe UI", system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = press > 0.1 ? '#7a2b48' : 'rgba(138, 114, 92, 0.55)';
            ctx.fillText(isLeft ? 'L' : 'R', bx + 11.9 * 0.5, by + 17.6 * 0.64);
            ctx.restore();
        };
        drawSplitCap(true, lPress);
        drawSplitCap(false, rPress);
        ctx.fillStyle = '#ddd0be';
        this.roundRect(ctx, -2.5, 9.6, 5.0, 9.4, 2.4);
        ctx.fill();
        const wheelGrad = ctx.createLinearGradient(-2, 10, 2, 18);
        wheelGrad.addColorStop(0, mPress > 0.12 ? '#ff9ec2' : '#fcf7ef');
        wheelGrad.addColorStop(1, mPress > 0.12 ? '#e06e9a' : '#e4d5c0');
        ctx.fillStyle = wheelGrad;
        ctx.strokeStyle = '#b9a286';
        ctx.lineWidth = 0.7;
        this.roundRect(ctx, -1.9, 10.2 + this.mouseMiddlePress * 0.7, 3.8, 8.2, 1.8);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = 'rgba(155, 134, 112, 0.55)';
        ctx.lineWidth = 0.6;
        for (let wy = 11.8; wy <= 16.8; wy += 1.6) {
            ctx.beginPath();
            ctx.moveTo(-1.3, wy + this.mouseMiddlePress * 0.7);
            ctx.lineTo(1.3, wy + this.mouseMiddlePress * 0.7);
            ctx.stroke();
        }
        const dpiGrad = ctx.createLinearGradient(-2.6, 3.4, 2.6, 8.6);
        dpiGrad.addColorStop(0.0, '#9e5870');
        dpiGrad.addColorStop(0.35, '#f8d5e1');
        dpiGrad.addColorStop(0.62, '#d1849e');
        dpiGrad.addColorStop(1.0, '#8d4c63');
        ctx.fillStyle = dpiGrad;
        ctx.strokeStyle = 'rgba(116, 62, 82, 0.72)';
        ctx.lineWidth = 0.75;
        this.roundRect(ctx, -2.3, 3.3, 4.6, 5.6, 2.1);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(-2.5, -2.0, 19.6 - 3.0, Math.PI * 1.10, Math.PI * 1.56);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(196, 174, 148, 0.92)';
        ctx.lineWidth = 1.35;
        this.roundRect(ctx, -19.6, -24.8, 19.6 * 2, 24.8 * 2, 19.6 * 0.88);
        ctx.stroke();
        ctx.restore();
    }
    private drawKeyboard(ctx: CanvasRenderingContext2D): void {
        const layout = getKeyboardLayout(this.keyboardLayout);
        const isCatFacing = this.keyboardOrientation === 'cat';
        const mac = layout.id === 'macbook';
        const isFoundationRgb = this.isFoundationRgbKeyboard() && !mac;
        const finish = macbookFinishes[this.whiteKeyboard ? 'white' : 'black'];
        const isDenseLayout = this.keyboardLayout === '108' || this.keyboardLayout === '98';
        const padX = 7;
        const padY = 6;
        const innerW = this.kbWidth - 7 * 2;
        const innerH = this.kbHeight - 6 * 2;
        ctx.save();
        ctx.translate(this.kbCenterX, this.kbCenterY + this.kbBounce * 1.1 + this.deskHopY);
        ctx.rotate(this.kbTiltRad);
        // True 3D desk trapezoid perspective: far edge (top) is narrower, near edge (bottom) is wider,
        // cleanly re-projected for BOTH cat-facing (Spacebar at narrow top) and viewer-facing (Esc/F-row at narrow top)!
        const topHalfW = (this.kbWidth * this.deskWidthScale(-this.kbHeight / 2)) / 2;
        const botHalfW = (this.kbWidth * this.deskWidthScale(this.kbHeight / 2)) / 2;
        const halfH = this.kbHeight / 2;
        const rowH = innerH / layout.totalRows;
        const unitW = innerW / layout.totalUnits;
        const gap = isDenseLayout ? 0.85 : 0.9;
        const drawSingleKey = (targetCtx: CanvasRenderingContext2D, key: KeySpec, press: number, isTailSelected: boolean, isTailHovered: boolean, pickerAccentTop: string, pickerAccentSide: string) => {
            const rY = key.rowY ?? key.row;
            const rSpan = key.rowSpan ?? 1;
            const screenRowTop = isCatFacing ? layout.totalRows - (rY + rSpan) : rY;
            const screenUStart = isCatFacing
                ? layout.totalUnits - (key.uStart + key.uWidth)
                : key.uStart;
            const rowCenterFrac = (screenRowTop + rSpan * 0.5) / layout.totalRows;
            const depthScale = 0.94 + rowCenterFrac * 0.09;
            const rawX = -innerW / 2 + screenUStart * unitW + gap * 0.5;
            const rawW = key.uWidth * unitW - gap;
            const x = rawX * depthScale;
            const w = rawW * depthScale;
            const y = -innerH / 2 + screenRowTop * rowH + gap * 0.5 + press * 2.0;
            const h = rSpan * rowH - gap - 0.8;
            if (isFoundationRgb) {
                if (this.keyboardLayout === '98' &&
                    (key.id === 'ins' || key.id === 'del' || key.id === 'pgup' || key.id === 'pgdn')) {
                    return;
                }
                const hue = (((key.uStart + key.uWidth * 0.5) / layout.totalUnits) * 260 + 95 + this.foundationRgbPhase * 32) % 360;
                let fTopColor: string;
                let fSideColor: string;
                if (press > 0.14) {
                    fTopColor = `hsl(${hue.toFixed(0)}, 92%, 86%)`;
                    fSideColor = `hsl(${hue.toFixed(0)}, 75%, 68%)`;
                }
                else if (isTailSelected) {
                    fTopColor = '#ff9ec2';
                    fSideColor = '#d66e98';
                }
                else {
                    fTopColor = '#fdf9f2';
                    fSideColor = '#e6d7c3';
                }
                if (press > 0.08) {
                    targetCtx.save();
                    targetCtx.fillStyle = `hsla(${hue.toFixed(0)}, 95%, 72%, ${(0.55 * press).toFixed(2)})`;
                    this.roundRect(targetCtx, x - 1.1, y - 0.9, w + 2.2, h + 2.4, 2.8);
                    targetCtx.fill();
                    targetCtx.restore();
                }
                targetCtx.fillStyle = fSideColor;
                this.roundRect(targetCtx, x, y + 1.35, w, h, 2.4);
                targetCtx.fill();
                targetCtx.fillStyle = fTopColor;
                this.roundRect(targetCtx, x, y, w, h - 0.85, 2.4);
                targetCtx.fill();
                targetCtx.strokeStyle = press > 0.14 ? 'rgba(255,255,255,0.85)' : 'rgba(255, 252, 246, 0.90)';
                targetCtx.lineWidth = 0.55;
                this.roundRect(targetCtx, x + 0.35, y + 0.3, w - 0.7, h - 1.45, 2.0);
                targetCtx.stroke();
                const legend = key.id === 'space' ? (isTailSelected ? '␣' : '') : key.id === 'esc' ? 'Esc' : key.label;
                if (legend) {
                    const isWideWord = legend.length >= 3;
                    const fontSize = isDenseLayout
                        ? isWideWord
                            ? 4.9
                            : legend.length === 2
                                ? 5.7
                                : 7.0
                        : isWideWord
                            ? 5.5
                            : legend.length === 2
                                ? 6.3
                                : 7.6;
                    targetCtx.save();
                    targetCtx.translate(x + w * 0.5, y + (h - 0.85) * 0.50);
                    if (isCatFacing) {
                        targetCtx.rotate(Math.PI);
                    }
                    targetCtx.font = `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
                    targetCtx.fillStyle = press > 0.14 || isTailSelected ? '#5a2c3e' : '#7b6554';
                    targetCtx.textAlign = 'center';
                    targetCtx.textBaseline = 'middle';
                    targetCtx.fillText(legend, 0, 0);
                    targetCtx.restore();
                }
                return;
            }
            let topColor = mac ? finish.top : '#f8f8f5';
            let sideColor = mac ? finish.side : '#d0d2cc';
            if (press > 0.14) {
                topColor =
                    '#d2f244';
                sideColor =
                    '#8cb014';
            }
            else if (isTailSelected) {
                topColor = pickerAccentTop;
                sideColor = pickerAccentSide;
            }
            else if (key.accent === 'orange') {
                topColor = '#f4a524';
                sideColor = '#c27a10';
            }
            else if (key.accent === 'mod') {
                topColor = '#efefeb';
                sideColor = '#c7c9c3';
            }
            // When overdrawing an animated key onto the cached base, paint the inner keybed strip behind it
            if (press > 0.01) {
                targetCtx.fillStyle = mac ? finish.plate : '#d4d6d1';
                targetCtx.fillRect(x - 0.4, -innerH / 2 + screenRowTop * rowH + gap * 0.5 - 0.4, w + 0.8, h + 3.8);
            }
            targetCtx.fillStyle = sideColor;
            this.roundRect(targetCtx, x, y + 1.4, w, h, 1.8);
            targetCtx.fill();
            targetCtx.fillStyle = topColor;
            this.roundRect(targetCtx, x, y, w, h - 0.9, 1.8);
            targetCtx.fill();
            if (isTailHovered) {
                targetCtx.save();
                targetCtx.strokeStyle = isTailSelected ? '#111214' : pickerAccentTop;
                targetCtx.lineWidth = 1.65;
                this.roundRect(targetCtx, x - 0.3, y - 0.3, w + 0.6, h - 0.3, 2.0);
                targetCtx.stroke();
                targetCtx.restore();
            }
            else if (isTailSelected) {
                targetCtx.save();
                targetCtx.strokeStyle = 'rgba(17, 18, 20, 0.55)';
                targetCtx.lineWidth = 0.85;
                this.roundRect(targetCtx, x + 0.25, y + 0.25, w - 0.5, h - 1.4, 1.6);
                targetCtx.stroke();
                targetCtx.restore();
            }
            if (mac) {
                targetCtx.save();
                targetCtx.translate(x + w / 2, y + (h - 0.9) / 2);
                paintMacBookLegend(targetCtx, key, w, h - 0.9, isCatFacing, press > 0.14 || isTailSelected ? '#111214' : finish.ink);
                targetCtx.restore();
                return;
            }
            const legend = key.id === 'space' ? (isTailSelected ? '␣' : '') : key.id === 'esc' ? 'Esc' : key.label;
            if (legend) {
                const isWideWord = legend.length >= 3;
                const fontSize = isDenseLayout
                    ? isWideWord
                        ? 5.0
                        : legend.length === 2
                            ? 5.8
                            : 7.2
                    : isWideWord
                        ? 5.6
                        : legend.length === 2
                            ? 6.4
                            : 7.8;
                targetCtx.save();
                targetCtx.translate(x + w * 0.5, y + (h - 0.9) * 0.50);
                if (isCatFacing) {
                    targetCtx.rotate(Math.PI);
                }
                targetCtx.font = `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
                targetCtx.fillStyle = press > 0.14 || isTailSelected
                    ? '#111214'
                    : key.accent === 'orange'
                        ? '#ffffff'
                        : '#2c2f36';
                targetCtx.textAlign = 'center';
                targetCtx.textBaseline = 'middle';
                targetCtx.fillText(legend, 0, 0);
                targetCtx.restore();
            }
        };
        const pickerAccentTop = isFoundationRgb
            ? '#ff9ec2'
            :
                '#c8f538';
        const pickerAccentSide = isFoundationRgb
            ? '#d86e96'
            :
                '#8cb014';
        if (isFoundationRgb) {
            ctx.save();
            if (!this.chromaKeyBg && true) {
                ctx.shadowColor = 'rgba(82, 58, 38, 0.30)';
                ctx.shadowBlur = 0;
                ctx.shadowOffsetY = 4.5;
            }
            ctx.fillStyle = '#c8b499';
            this.trapezoidPath(ctx, topHalfW, botHalfW, -halfH + 3.2, halfH + 5.2, 8.2);
            ctx.fill();
            ctx.restore();
            const shellGrad = ctx.createLinearGradient(0, -halfH, 0, halfH);
            shellGrad.addColorStop(0.0, '#f5ead8');
            shellGrad.addColorStop(0.55, '#eee0ca');
            shellGrad.addColorStop(1.0, '#e3d0b5');
            ctx.fillStyle = shellGrad;
            ctx.strokeStyle = '#d4bfa2';
            ctx.lineWidth = 1.25;
            this.trapezoidPath(ctx, topHalfW, botHalfW, -halfH, halfH, 8.2);
            ctx.fill();
            ctx.stroke();
            ctx.strokeStyle = 'rgba(255, 252, 246, 0.72)';
            ctx.lineWidth = 1.0;
            this.trapezoidPath(ctx, topHalfW - 1.2, botHalfW - 1.2, -halfH + 0.9, halfH - 0.9, 7.4);
            ctx.stroke();
            const shift = Math.sin(this.foundationRgbPhase) * 0.06;
            const rgbPlate = ctx.createLinearGradient(-botHalfW + 8, 0, botHalfW - 8, 0);
            rgbPlate.addColorStop(0.0, '#a4f56b');
            rgbPlate.addColorStop(Math.max(0.12, Math.min(0.32, 0.22 + shift)), '#ffc668');
            rgbPlate.addColorStop(Math.max(0.38, Math.min(0.62, 0.50 + shift)), '#ff82c4');
            rgbPlate.addColorStop(Math.max(0.66, Math.min(0.84, 0.76 + shift)), '#ba8aff');
            rgbPlate.addColorStop(1.0, '#72c8ff');
            ctx.fillStyle = rgbPlate;
            this.trapezoidPath(ctx, topHalfW - 4.6, botHalfW - 4.6, -halfH + 3.8, halfH - 3.8, 4.6);
            ctx.fill();
            ctx.fillStyle = 'rgba(255, 248, 240, 0.28)';
            this.trapezoidPath(ctx, topHalfW - 4.6, botHalfW - 4.6, -halfH + 3.8, halfH - 3.8, 4.6);
            ctx.fill();
            const selectedTailKeys = this.tailKeyIdSet;
            for (const key of layout.keys) {
                const anim = this.keyAnims.get(key.id);
                const press = anim ? anim.pressAmount : 0;
                const isTailSelected = false;
                const isTailHovered = false;
                drawSingleKey(ctx, key, press, false, false, pickerAccentTop, pickerAccentSide);
            }
            if (this.keyboardLayout === '98') {
                const rY = 0;
                const screenRowTop = isCatFacing ? layout.totalRows - 1 : 0;
                const rowCenterFrac = (screenRowTop + 0.5) / layout.totalRows;
                const depthScale = 0.94 + rowCenterFrac * 0.09;
                const oledUStart = isCatFacing ? layout.totalUnits - (15.5 + 2.72) : 15.5;
                const knobUStart = isCatFacing ? layout.totalUnits - (18.42 + 1.08) : 18.42;
                const ox = (-innerW / 2 + oledUStart * unitW + 0.6) * depthScale;
                const ow = (2.72 * unitW - 1.2) * depthScale;
                const oy = -innerH / 2 + screenRowTop * rowH + 0.4;
                const oh = rowH - 1.4;
                ctx.save();
                ctx.fillStyle = '#d3bea2';
                this.roundRect(ctx, ox - 0.8, oy - 0.5, ow + 1.6, oh + 1.4, 3.6);
                ctx.fill();
                const oledGrad = ctx.createLinearGradient(ox, oy, ox, oy + oh);
                oledGrad.addColorStop(0, '#181c26');
                oledGrad.addColorStop(1, '#0c0e14');
                ctx.fillStyle = oledGrad;
                this.roundRect(ctx, ox, oy, ow, oh, 3.0);
                ctx.fill();
                ctx.save();
                ctx.translate(ox + ow * 0.5, oy + oh * 0.5);
                if (isCatFacing)
                    ctx.rotate(Math.PI);
                const pulse = 0.72 + 0.28 * Math.sin(this.foundationRgbPhase * 2.2);
                ctx.font = '700 4.6px "Segoe UI", system-ui, sans-serif';
                ctx.fillStyle = `rgba(220, 242, 255, ${pulse.toFixed(2)})`;
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                ctx.fillText('Win', -ow * 0.42, -oh * 0.16);
                ctx.fillStyle = '#8ef5c4';
                ctx.fillText('100%', -ow * 0.42, oh * 0.22);
                const bx = ow * 0.14;
                const by = -oh * 0.20;
                const bw = Math.max(8, ow * 0.24);
                const bh = Math.max(4.2, oh * 0.40);
                ctx.strokeStyle = 'rgba(214, 238, 255, 0.88)';
                ctx.lineWidth = 0.7;
                this.roundRect(ctx, bx, by, bw, bh, 1.0);
                ctx.stroke();
                ctx.fillStyle = '#7bf0b8';
                ctx.fillRect(bx + 1.1, by + 1.0, bw - 2.4, bh - 2.0);
                ctx.restore();
                ctx.restore();
                const kx = (-innerW / 2 + (knobUStart + 0.54) * unitW) * depthScale;
                const ky = oy + oh * 0.5;
                const kr = Math.min(oh * 0.54, unitW * 0.54 * depthScale);
                ctx.save();
                ctx.translate(kx, ky);
                ctx.fillStyle = 'rgba(92, 68, 46, 0.34)';
                ctx.beginPath();
                ctx.arc(0, 1.1, kr + 0.4, 0, Math.PI * 2);
                ctx.fill();
                const rimGrad = ctx.createLinearGradient(-kr, -kr, kr, kr);
                rimGrad.addColorStop(0, '#fffaf2');
                rimGrad.addColorStop(0.5, '#d5bfa2');
                rimGrad.addColorStop(1, '#9f8769');
                ctx.fillStyle = rimGrad;
                ctx.beginPath();
                ctx.arc(0, 0, kr, 0, Math.PI * 2);
                ctx.fill();
                const capGrad = ctx.createRadialGradient(-kr * 0.25, -kr * 0.25, 0.5, 0, 0, kr * 0.82);
                capGrad.addColorStop(0, '#fffdf9');
                capGrad.addColorStop(1, '#efe2cf');
                ctx.fillStyle = capGrad;
                ctx.beginPath();
                ctx.arc(0, 0, kr * 0.80, 0, Math.PI * 2);
                ctx.fill();
                ctx.rotate(this.foundationKnobAngle);
                ctx.fillStyle = '#b49a7a';
                ctx.beginPath();
                ctx.arc(0, -kr * 0.48, 1.05, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();
            }
        }
        else {
            // Cache the entire static keyboard (chassis + Gaussian shadowBlur + all 65/108 unpressed keycaps & legends)
            // on an offscreen canvas so each active frame is just 1 drawImage() + 0-3 pressed keys!
            const { uniformScale } = this.getViewportTransform();
            const maxCacheScale = 2;
            const cacheScale = Math.min(2, Math.max(1.5, Math.ceil(uniformScale * 2) / 2));
            const padMargin = 20;
            const cacheLogW = Math.ceil(botHalfW * 2 + 20 * 2);
            const cacheLogH = Math.ceil(this.kbHeight + 20 * 2);
            const nextKey = `${this.keyboardLayout}|${this.whiteKeyboard}|${this.keyboardOrientation}|${this.kbWidth}|${this.kbHeight}|${cacheScale}|${this.chromaKeyBg ? 1 : 0}`;
            if (!this.kbCacheCanvas || this.kbCacheKey !== nextKey) {
                if (!this.kbCacheCanvas)
                    this.kbCacheCanvas = document.createElement('canvas');
                const nextCacheW = Math.round(cacheLogW * cacheScale);
                const nextCacheH = Math.round(cacheLogH * cacheScale);
                if (this.kbCacheCanvas.width !== nextCacheW || this.kbCacheCanvas.height !== nextCacheH) {
                    this.kbCacheCanvas.width = nextCacheW;
                    this.kbCacheCanvas.height = nextCacheH;
                }
                const cg = this.kbCacheCanvas.getContext('2d');
                if (cg) {
                    cg.clearRect(0, 0, this.kbCacheCanvas.width, this.kbCacheCanvas.height);
                    cg.save();
                    cg.scale(cacheScale, cacheScale);
                    cg.translate(cacheLogW * 0.5, cacheLogH * 0.5);
                    cg.save();
                    if (!this.chromaKeyBg) {
                        cg.shadowColor = 'rgba(0, 0, 0, 0.34)';
                        cg.shadowBlur = 11;
                        cg.shadowOffsetY = 5;
                    }
                    cg.fillStyle = '#191a1e';
                    this.trapezoidPath(cg, topHalfW, botHalfW, -halfH + 3.5, halfH + 5.5, 6.5);
                    cg.fill();
                    cg.restore();
                    cg.fillStyle = mac ? finish.shell : '#24262c';
                    cg.strokeStyle = '#363840';
                    cg.lineWidth = 1.1;
                    this.trapezoidPath(cg, topHalfW, botHalfW, -halfH, halfH, 6.5);
                    cg.fill();
                    cg.stroke();
                    cg.fillStyle = mac ? finish.plate : '#d4d6d1';
                    this.trapezoidPath(cg, topHalfW - 5, botHalfW - 5, -halfH + 4, halfH - 4, 3.5);
                    cg.fill();
                    for (const key of layout.keys) {
                        drawSingleKey(cg, key, 0, false, false, pickerAccentTop, pickerAccentSide);
                    }
                    cg.restore();
                    this.kbCacheKey = nextKey;
                }
            }
            if (this.kbCacheCanvas) {
                ctx.drawImage(this.kbCacheCanvas, -cacheLogW * 0.5, -cacheLogH * 0.5, cacheLogW, cacheLogH);
                for (const key of layout.keys) {
                    const anim = this.keyAnims.get(key.id);
                    const press = anim ? anim.pressAmount : 0;
                    if (press > 0.01) {
                        drawSingleKey(ctx, key, press, false, false, pickerAccentTop, pickerAccentSide);
                    }
                }
            }
        }
        if (this.privacyClose > 0.08) {
            ctx.save();
            ctx.globalAlpha = this.privacyClose;
            ctx.fillStyle = 'rgba(15, 20, 32, 0.74)';
            this.trapezoidPath(ctx, topHalfW - 2, botHalfW - 2, -halfH + 1.5, halfH - 1.5, 5.5);
            ctx.fill();
            ctx.strokeStyle = 'rgba(244, 114, 182, 0.45)';
            ctx.lineWidth = 1.4;
            ctx.stroke();
            ctx.font = '700 11.5px "Segoe UI", "PingFang SC", "Microsoft YaHei", "Yu Gothic UI", "Malgun Gothic", "Noto Sans", sans-serif';
            ctx.fillStyle = '#fbcfe8';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const dots = performance.now() - this.privacyTypingAt < 350 ? ' • • •' : '';
            const label = t('privacy.keys_hidden');
            ctx.fillText(label + dots, 0, 0, Math.max(80, topHalfW * 1.88));
            ctx.restore();
        }
        ctx.restore();
    }
    private drawKeyBubbles(ctx: CanvasRenderingContext2D): void {
        const now = performance.now();
        for (const b of this.bubbles) {
            const age = now - b.createdAt;
            const t = Math.min(1, age / b.lifetime);
            let scale = 1;
            if (t < 0.11) {
                const p = t / 0.11;
                scale = 0.62 + Math.sin(p * Math.PI * 0.65) * 0.44;
            }
            else if (t > 0.76) {
                scale = 1 - ((t - 0.76) / 0.24) * 0.1;
            }
            const alpha = t < 0.72 ? 1 : Math.max(0, 1 - (t - 0.72) / 0.28);
            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.translate(b.x, b.y);
            ctx.rotate(b.rot);
            ctx.scale(scale, scale);
            ctx.font = '700 12px "Segoe UI", system-ui, sans-serif';
            const textW = ctx.measureText(b.label).width;
            const boxW = b.isSpace ? 40 : Math.max(24, textW + 13);
            const boxH = 24;
            const bx = -boxW / 2;
            const by = -24 / 2;
            if (!this.chromaKeyBg && true) {
                ctx.shadowColor = 'rgba(0, 0, 0, 0.22)';
                ctx.shadowBlur = 0; /* perf: no per-frame blur */
                ctx.shadowOffsetY = 2;
            }
            ctx.fillStyle = '#c8cac6';
            this.roundRect(ctx, bx, by + 2.2, boxW, 24, 5.5);
            ctx.fill();
            {
                ctx.shadowBlur = 0; /* perf: no per-frame blur */
            }
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = 'rgba(38, 40, 46, 0.42)';
            ctx.lineWidth = 1.05;
            this.roundRect(ctx, bx, by, boxW, 24 - 1.3, 5.5);
            ctx.fill();
            ctx.stroke();
            if (b.isSpace) {
                ctx.strokeStyle = '#222429';
                ctx.lineWidth = 1.55;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(-9, -1);
                ctx.lineTo(-9, 2.0);
                ctx.lineTo(9, 2.0);
                ctx.lineTo(9, -1);
                ctx.stroke();
            }
            else {
                ctx.fillStyle = '#1e2025';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(b.label, 0, -0.5);
            }
            ctx.restore();
        }
    }
    private drawMouseBadges(ctx: CanvasRenderingContext2D): void {
        const now = performance.now();
        for (let i = 0; i < this.mouseBadges.length; i++) {
            const b = this.mouseBadges[i];
            const t = Math.min(1, (now - b.createdAt) / b.lifetime);
            let scale = 1;
            if (t < 0.14) {
                scale = 0.65 + Math.sin((t / 0.14) * Math.PI * 0.65) * 0.42;
            }
            else if (t > 0.72) {
                scale = 1 - ((t - 0.72) / 0.28) * 0.12;
            }
            const alpha = t < 0.68 ? 1 : Math.max(0, 1 - (t - 0.68) / 0.32);
            const liftY = t * 14 + (this.mouseBadges.length - 1 - i) * 18;
            ctx.save();
            ctx.globalAlpha = alpha;
            ctx.translate(b.x, b.y - liftY);
            ctx.scale(scale, scale);
            const boxW = 34;
            const boxH = 19;
            const bx = -34 / 2;
            const by = -19 / 2;
            if (!this.chromaKeyBg && true) {
                ctx.shadowColor = 'rgba(0, 0, 0, 0.24)';
                ctx.shadowBlur = 0; /* perf: no per-frame blur */
                ctx.shadowOffsetY = 1.5;
            }
            ctx.fillStyle = '#22242a';
            this.roundRect(ctx, bx, by + 1.6, 34, 19, 5);
            ctx.fill();
            {
                ctx.shadowBlur = 0; /* perf: no per-frame blur */
            }
            ctx.fillStyle = b.color;
            ctx.strokeStyle = 'rgba(20, 22, 28, 0.45)';
            ctx.lineWidth = 1.0;
            this.roundRect(ctx, bx, by, 34, 19 - 1.0, 5);
            ctx.fill();
            ctx.stroke();
            ctx.font = '800 9.5px "Segoe UI", system-ui, sans-serif';
            ctx.fillStyle = b.label === 'RMB' && b.color === '#ff7b3b' ? '#ffffff' : '#14161a';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(b.label, 0, -0.3);
            ctx.restore();
        }
    }
    private roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
        const rad = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + rad, y);
        ctx.arcTo(x + w, y, x + w, y + h, rad);
        ctx.arcTo(x + w, y + h, x, y + h, rad);
        ctx.arcTo(x, y + h, x, y, rad);
        ctx.arcTo(x, y, x + w, y, rad);
        ctx.closePath();
    }
    private trapezoidPath(ctx: CanvasRenderingContext2D, topHalfW: number, botHalfW: number, topY: number, botY: number, r: number): void {
        ctx.beginPath();
        ctx.moveTo(-topHalfW + r, topY);
        ctx.lineTo(topHalfW - r, topY);
        ctx.quadraticCurveTo(topHalfW, topY, topHalfW + 1, topY + r);
        ctx.lineTo(botHalfW, botY - r);
        ctx.quadraticCurveTo(botHalfW, botY, botHalfW - r, botY);
        ctx.lineTo(-botHalfW + r, botY);
        ctx.quadraticCurveTo(-botHalfW, botY, -botHalfW, botY - r);
        ctx.lineTo(-topHalfW - 1, topY + r);
        ctx.quadraticCurveTo(-topHalfW, topY, -topHalfW + r, topY);
        ctx.closePath();
    }
}
