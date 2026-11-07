import "./globals.css";
import { TooltipLayer } from "./components/tooltip-layer";

export const metadata = { title:"Order Flow Intelligence", description:"Executed-trade footprint terminal" };
export default function RootLayout({children}:{children:React.ReactNode}) {
  return <html lang="en"><body>{children}<TooltipLayer /></body></html>;
}
