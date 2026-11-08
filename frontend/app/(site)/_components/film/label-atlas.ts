import * as THREE from "three";

/**
 * Text for WebGL without a font library: every distinct label is drawn once into a canvas
 * texture (a grid of cells). Instances pick their cell by UV rectangle. Cell 0 stays blank.
 */

export const ATLAS_COLS = 8;
const CELL_W = 256;
const CELL_H = 44;

export type Atlas = { texture: THREE.CanvasTexture; rect: (label: string) => [number, number, number, number] };

export function buildAtlas(labels: string[], fontFamily: string): Atlas {
  const unique = ["", ...Array.from(new Set(labels.filter(Boolean)))];
  const rows = Math.ceil(unique.length / ATLAS_COLS);
  const canvas = document.createElement("canvas");
  canvas.width = CELL_W * ATLAS_COLS;
  canvas.height = CELL_H * rows;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#fff";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = `600 27px ${fontFamily}`;
  unique.forEach((label, index) => {
    const x = (index % ATLAS_COLS) * CELL_W;
    const y = Math.floor(index / ATLAS_COLS) * CELL_H;
    context.fillText(label, x + CELL_W / 2, y + CELL_H / 2 + 1, CELL_W - 12);
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = 4;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.needsUpdate = true;
  const index = new Map(unique.map((label, position) => [label, position]));
  return {
    texture,
    rect: (label) => {
      const position = index.get(label) ?? 0;
      const u = (position % ATLAS_COLS) / ATLAS_COLS;
      const row = Math.floor(position / ATLAS_COLS);
      // Canvas y runs down, texture v runs up (flipY).
      return [u, 1 - (row + 1) / rows, 1 / ATLAS_COLS, 1 / rows];
    },
  };
}

/** The site's mono font family as loaded by next/font, ready for canvas text. */
export async function monoFamily(): Promise<string> {
  const root = document.querySelector(".s-root");
  const family = root ? getComputedStyle(root).getPropertyValue("--font-mono").trim() : "";
  const stack = family ? `${family}, ui-monospace, monospace` : "ui-monospace, monospace";
  try {
    await document.fonts.load(`600 27px ${stack}`);
  } catch {
    // The fallback monospace is fine.
  }
  return stack;
}
