import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { FORCE_DESKTOP } from "../components/force-desktop";

export const metadata: Metadata = { title: "Terminal" };
export const viewport: Viewport = { width: 1280, themeColor: "#03050a" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: FORCE_DESKTOP }} />
      {children}
    </>
  );
}
