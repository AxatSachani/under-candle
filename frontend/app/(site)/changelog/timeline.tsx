"use client";

import { motion, useMotionValueEvent, useReducedMotion, useScroll } from "motion/react";
import { useEffect, useRef, useState } from "react";

type Release = { date: string; title: string; tag?: string; items: string[] };

const RAIL = 64;

/**
 * Release history as a chart that draws itself down the page: each release is a candle on a
 * line that climbs toward the newest one, lit as the line reaches it.
 */
export function Timeline({ releases }: { releases: Release[] }) {
  const reduce = useReducedMotion();
  const list = useRef<HTMLOListElement>(null);
  const items = useRef<(HTMLLIElement | null)[]>([]);
  const [points, setPoints] = useState<{ x: number; y: number }[]>([]);
  const [height, setHeight] = useState(0);
  const [reached, setReached] = useState(0);
  const { scrollYProgress } = useScroll({ target: list, offset: ["start 0.75", "end 0.75"] });

  useEffect(() => {
    const measure = () => {
      const element = list.current;
      if (!element) return;
      setHeight(element.offsetHeight);
      const count = releases.length;
      // Newest at the top sits furthest right (highest "price"), with a little noise.
      setPoints(items.current.map((item, index) => ({ x: 12 + ((count - 1 - index) / Math.max(1, count - 1)) * (RAIL - 26) + (index % 2 ? -4 : 4), y: (item?.offsetTop ?? 0) + 30 })));
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, [releases.length]);

  useMotionValueEvent(scrollYProgress, "change", (value) => {
    if (reduce || !height) return;
    const y = value * height;
    setReached(points.filter((point) => point.y <= y + 4).length);
  });

  const lit = reduce ? releases.length : reached;
  const path = points.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");

  return (
    <div className="s-chartline">
      <svg className="s-chartline-rail" width={RAIL} height={height} viewBox={`0 0 ${RAIL} ${height || 1}`} aria-hidden="true">
        <path d={path} className="s-chartline-ghost" />
        <motion.path d={path} className="s-chartline-path" style={{ pathLength: reduce ? 1 : scrollYProgress }} />
        {points.map((point, index) => {
          return (
            <g key={index} className={index < lit ? "lit" : undefined} transform={`translate(${point.x} ${point.y})`}>
              <line y1={-11} y2={11} className="s-chartline-wick" />
              <rect x={-4.5} y={-6} width={9} height={12} rx={2} className="s-chartline-body" />
            </g>
          );
        })}
      </svg>
      <ol ref={list} className="s-timeline">
        {releases.map((release, index) => (
          <li key={`${release.date}-${release.title}`} ref={(node) => void (items.current[index] = node)} className={`s-timeline-item s-glass${index < lit ? " lit" : ""}`}>
            <time>{release.date}</time>
            <h3>
              {release.title}
              {release.tag && <span className="s-tag">{release.tag}</span>}
            </h3>
            <ul>
              {release.items.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}
