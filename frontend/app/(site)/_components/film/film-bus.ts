import type { GameState, Wall } from "./market-game.ts";

/**
 * What the DOM layer and the WebGL scene share, without React re-renders: the scene reads the
 * pointer and the scroll. It writes numbers and label positions straight into DOM elements.
 */
export type FilmBus = {
  progress: () => number;
  pointer: { x: number; y: number; at: number; inside: boolean };
  played: boolean; // the visitor has moved the price themselves
  touch: boolean; // coarse pointer: tap instead of hover
  game: GameState;
  els: {
    price: HTMLElement | null;
    delta: HTMLElement | null;
    swept: HTMLElement | null;
    walls: HTMLElement | null;
    mode: HTMLElement | null;
    priceTag: HTMLElement | null;
    wallTags: (HTMLElement | null)[];
    callouts: Record<string, HTMLElement | null>;
  };
  onBreak: (wall: Wall, game: GameState) => void;
  onReady: () => void;
};
