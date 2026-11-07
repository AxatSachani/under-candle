"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * One floating tooltip for every element with `data-tip` (and an optional `data-tip-title`).
 * It opens after a short hover or on keyboard focus, stays inside the viewport, and switches
 * instantly between neighbouring controls once open. Elements with `data-tip-follow` (the
 * chart canvas) set their text per region and the tooltip follows the pointer.
 */
type Tip = { title: string | null; text: string; anchor: { left: number; top: number; right: number; bottom: number } };

const OPEN_DELAY_MS = 350;

export function TooltipLayer() {
  const [tip, setTip] = useState<Tip | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer = 0;
    let open = false;
    let target: HTMLElement | null = null;
    // A clicked control keeps its tooltip closed until the pointer moves to another one.
    let suppressed: HTMLElement | null = null;

    const read = (element: HTMLElement, pointer?: { x: number; y: number }): Tip | null => {
      const text = element.dataset.tip;
      if (!text) return null;
      const rect = element.getBoundingClientRect();
      const anchor = pointer && element.dataset.tipFollow !== undefined
        ? { left: pointer.x, right: pointer.x, top: pointer.y, bottom: pointer.y + 14 }
        : { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      return { title: element.dataset.tipTitle ?? null, text, anchor };
    };
    const hide = () => {
      window.clearTimeout(timer);
      target = null;
      open = false;
      setTip(null);
    };
    const show = (element: HTMLElement, pointer?: { x: number; y: number }) => {
      window.clearTimeout(timer);
      if (element === suppressed && element.dataset.tipFollow === undefined) return;
      target = element;
      const next = read(element, pointer);
      if (!next) {
        // A follow element without text for this region (e.g. the price plot) closes the tip.
        if (open) setTip(null);
        open = false;
        return;
      }
      if (open) {
        setTip(next);
        return;
      }
      timer = window.setTimeout(() => {
        if (target !== element) return;
        open = true;
        setTip(read(element, pointer));
      }, OPEN_DELAY_MS);
    };
    const tipped = (node: EventTarget | null) => (node instanceof Element ? (node.closest("[data-tip], [data-tip-follow]") as HTMLElement | null) : null);

    const onOver = (event: MouseEvent) => {
      const element = tipped(event.target);
      if (element !== suppressed) suppressed = null;
      if (element === target) return;
      if (!element) {
        hide();
        return;
      }
      show(element, { x: event.clientX, y: event.clientY });
    };
    const onMove = (event: MouseEvent) => {
      const element = tipped(event.target);
      if (!element || element.dataset.tipFollow === undefined) return;
      show(element, { x: event.clientX, y: event.clientY });
    };
    const onFocus = (event: FocusEvent) => {
      const element = tipped(event.target);
      if (element && element.dataset.tipFollow === undefined) show(element);
    };

    document.addEventListener("mouseover", onOver);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", hide);
    const onPress = (event: PointerEvent) => {
      suppressed = tipped(event.target);
      hide();
    };
    document.addEventListener("pointerdown", onPress);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mouseover", onOver);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", onPress);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // Below the anchor, centred, kept 8 px inside the viewport; above it when there is no room.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !tip) return;
    const { width, height } = box.getBoundingClientRect();
    const centre = (tip.anchor.left + tip.anchor.right) / 2;
    const left = Math.min(Math.max(8, centre - width / 2), window.innerWidth - width - 8);
    const below = tip.anchor.bottom + 8;
    const top = below + height > window.innerHeight - 8 ? Math.max(8, tip.anchor.top - height - 8) : below;
    box.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }, [tip]);

  if (!tip) return null;
  return (
    <div ref={boxRef} className="tip-layer" role="tooltip">
      {tip.title && <b>{tip.title}</b>}
      <span>{tip.text}</span>
    </div>
  );
}
