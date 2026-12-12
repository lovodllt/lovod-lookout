import { useLayoutEffect, useState } from "react";

export const accents = { blue: "靛蓝", graphite: "石墨", iris: "鸢尾紫" } as const;
export type Accent = keyof typeof accents;
export type ThemeMode = "system" | "light" | "dark";

function saved(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function useAppearance() {
  const [mode, setMode] = useState<ThemeMode>(() =>
    [new URLSearchParams(location.search).get("theme"), saved("board-theme")]
      .find(value => value === "light" || value === "dark" || value === "system") ?? "system");
  const [accent, setAccent] = useState<Accent>(() => {
    const key = saved("board-accent");
    return key && Object.hasOwn(accents, key) ? key as Accent : "blue";
  });
  const [media] = useState(() => matchMedia("(prefers-color-scheme: dark)"));
  const [systemDark, setSystemDark] = useState(media.matches);
  const theme = mode === "system" ? (systemDark ? "dark" : "light") : mode;
  const [saveFailed, setSaveFailed] = useState(false);

  useLayoutEffect(() => {
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [media]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const url = new URL(location.href);
    if (url.searchParams.has("theme") && url.searchParams.get("theme") !== mode) {
      url.searchParams.set("theme", mode);
      history.replaceState(history.state, "", url);
    }
    root.dataset.theme = theme;
    root.dataset.accent = accent;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = getComputedStyle(root).getPropertyValue("--panel").trim();
    try {
      localStorage.setItem("board-theme", mode);
      localStorage.setItem("board-accent", accent);
      setSaveFailed(false);
    } catch { setSaveFailed(true); }
  }, [theme, mode, accent]);

  return { theme, mode, setMode, accent, setAccent, saveFailed };
}
