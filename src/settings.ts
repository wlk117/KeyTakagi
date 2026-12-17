import type {KeyboardLayoutId} from './keyboardLayout';
import type {KeyboardOrientation,TailKeyMode} from './tailKeyTypes';
export interface Settings {
  x:number|null;y:number|null;scale:number;opacity:number;alwaysOnTop:boolean;autostart:boolean;
  showKeyBubbles:boolean;soundEnabled:boolean;typingSoundEnabled:boolean;idlePurrEnabled:boolean;soundVolume:number;
  keyboardLayout:KeyboardLayoutId;keyboardOrientation:KeyboardOrientation;whiteKeyboard:boolean;
  tailKeyMode:TailKeyMode;tailKeyIds:string[];fpsCap:number;
  linuxDetailedInput?:boolean;
}
export interface PlatformInfo {linux:boolean;globalInput:boolean;message:string}
export type InputEvent =
  | {kind:'keyDown';vk:number;repeat:boolean}|{kind:'keyUp';vk:number}
  | {kind:'mouseMove';nx:number;ny:number}|{kind:'mouseDown'|'mouseUp';button:string}
  | {kind:'mouseWheel';delta:number}|{kind:'privacyTyping'};
