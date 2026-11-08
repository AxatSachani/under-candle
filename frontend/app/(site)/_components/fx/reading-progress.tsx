"use client";

import { motion, useScroll, useSpring } from "motion/react";

/** A thin bar along the top edge showing how far through the page you are. */
export function ReadingProgress() {
  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, { stiffness: 200, damping: 30, restDelta: 0.001 });
  return <motion.div className="s-progress" style={{ scaleX }} aria-hidden="true" />;
}
