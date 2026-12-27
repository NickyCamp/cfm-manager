"use client";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { DEFAULT_COLOR, themeAt } from "@/lib/theme";

// Keeps the seasonal look right after the first paint (the <head> script sets that one): a tab or installed app left
// open past a date changes on the next page or return to it. Also colors the phone's browser bar to match.
export function SeasonWatch() {
  const path = usePathname();
  useEffect(() => {
    const apply = () => {
      const theme = themeAt(Date.now());
      if (theme) document.documentElement.setAttribute("data-theme", theme.name);
      else document.documentElement.removeAttribute("data-theme");
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme?.color ?? DEFAULT_COLOR);
    };
    apply();
    document.addEventListener("visibilitychange", apply);
    return () => document.removeEventListener("visibilitychange", apply);
  }, [path]);
  return null;
}
