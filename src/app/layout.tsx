import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { BOT_INVITE_URL } from "@/lib/discord/invite";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/josefin-sans/600";
import "@fontsource/josefin-sans/700";
import "@fontsource/barlow-condensed/600.css";
import "@fontsource/barlow-condensed/700.css";
import "@fontsource/barlow-condensed/800.css";
import "@fontsource/berkshire-swash/400.css";
import "./globals.css";
import { currentUser, supabaseConfigured } from "@/lib/supabase/server";
import { HolidayTrim } from "@/components/HolidayTrim";
import { RegisterServiceWorker } from "@/components/RegisterServiceWorker";

export const metadata: Metadata = {
  title: { default: "CFM Manager", template: "%s · CFM Manager" },
  description: "A home for your Madden franchise league: standings, scores, cap space and contracts, synced from EA.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "CFM Manager", statusBarStyle: "black-translucent" },
  icons: { icon: [{ url: "/favicon.ico", sizes: "any" }, { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }], apple: "/icons/apple-touch-icon.png" },
};

export const viewport: Viewport = {
  themeColor: "#0b2218",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = supabaseConfigured() ? await currentUser() : null;
  return (
    <html lang="en">
      <body>
        <header className="site-head">
          <div className="wrap">
            <Link href={user ? "/dashboard" : "/"} className="brand">
              <img src="/icons/mark.png" alt="" width={30} height={30} />
              CFM Manager
            </Link>
            <nav className="head-links" aria-label="Account">
              <Link href="/macro">Macro Builder</Link>
              <a href={BOT_INVITE_URL} target="_blank" rel="noreferrer" title="Add the CFM Manager bot to a Discord server you manage"><span className="hide-narrow">Add to </span>Discord</a>
              {user ? (
                <>
                  <Link href="/dashboard">My leagues</Link>
                  <form action="/auth/signout" method="post">
                    <button type="submit">Sign out</button>
                  </form>
                </>
              ) : (
                <Link href="/login">Sign in</Link>
              )}
            </nav>
          </div>
        </header>
        {children}
        <HolidayTrim />
        <RegisterServiceWorker />
      </body>
    </html>
  );
}
