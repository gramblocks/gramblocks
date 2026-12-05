/**
 * Theme, viewport, and safe-area CSS binding for Telegram Mini Apps.
 *
 * Applies official CSS custom properties and keeps them in sync via WebApp
 * events. dispose() removes every listener this binder registered.
 */

/** ThemeParams keys mirrored as --tg-theme-<key-with-underscores-as-hyphens> */
export const THEME_PARAM_KEYS = Object.freeze([
  "bg_color",
  "text_color",
  "hint_color",
  "link_color",
  "button_color",
  "button_text_color",
  "secondary_bg_color",
  "header_bg_color",
  "accent_text_color",
  "section_bg_color",
  "section_header_text_color",
  "section_separator_color",
  "subtitle_text_color",
  "destructive_text_color",
  "bottom_bar_bg_color",
]);

/**
 * @param {string} key
 * @returns {string}
 */
export function themeCssVar(key) {
  return `--tg-theme-${key.replace(/_/g, "-")}`;
}

/**
 * @param {object | null | undefined} inset
 * @param {string} prefix e.g. --tg-safe-area-inset
 * @param {{ setProperty: (name: string, value: string) => void }} style
 */
function applyInset(inset, prefix, style) {
  for (const side of ["top", "bottom", "left", "right"]) {
    const px = inset && typeof inset[side] === "number" ? inset[side] : 0;
    style.setProperty(`${prefix}-${side}`, `${px}px`);
  }
}

/**
 * Snapshot theme / viewport / insets onto a CSSStyleDeclaration-like target.
 *
 * @param {object} webApp
 * @param {{ setProperty: (name: string, value: string) => void }} style
 * @returns {{ colorScheme: string, viewportHeight: number | null, viewportStableHeight: number | null }}
 */
export function applyThemeViewport(webApp, style) {
  const theme = webApp?.themeParams || {};
  for (const key of THEME_PARAM_KEYS) {
    const value = theme[key];
    if (typeof value === "string" && value.length > 0) {
      style.setProperty(themeCssVar(key), value);
    }
  }

  const colorScheme =
    webApp?.colorScheme === "dark" || webApp?.colorScheme === "light"
      ? webApp.colorScheme
      : "light";
  style.setProperty("--tg-color-scheme", colorScheme);

  const viewportHeight =
    typeof webApp?.viewportHeight === "number" ? webApp.viewportHeight : null;
  const viewportStableHeight =
    typeof webApp?.viewportStableHeight === "number"
      ? webApp.viewportStableHeight
      : null;

  if (viewportHeight != null) {
    style.setProperty("--tg-viewport-height", `${viewportHeight}px`);
  }
  if (viewportStableHeight != null) {
    style.setProperty("--tg-viewport-stable-height", `${viewportStableHeight}px`);
  }

  applyInset(webApp?.safeAreaInset, "--tg-safe-area-inset", style);
  applyInset(
    webApp?.contentSafeAreaInset,
    "--tg-content-safe-area-inset",
    style,
  );

  return { colorScheme, viewportHeight, viewportStableHeight };
}

/**
 * Bind listeners and apply CSS. Returns a disposable session.
 *
 * @param {object} webApp Telegram.WebApp
 * @param {object} [options]
 * @param {{ style: { setProperty: Function }, dataset?: DOMStringMap }} [options.root]
 *   Defaults to document.documentElement when available.
 * @param {(snapshot: object) => void} [options.onChange]
 * @returns {{ dispose: () => void, refresh: () => object, disposed: boolean }}
 */
export function bindThemeViewport(webApp, options = {}) {
  if (!webApp || typeof webApp.onEvent !== "function") {
    throw new Error("bindThemeViewport requires webApp.onEvent");
  }
  if (typeof webApp.offEvent !== "function") {
    throw new Error("bindThemeViewport requires webApp.offEvent");
  }

  const root =
    options.root ||
    (typeof document !== "undefined" ? document.documentElement : null);
  if (!root?.style || typeof root.style.setProperty !== "function") {
    throw new Error("bindThemeViewport requires a root element with style.setProperty");
  }

  let disposed = false;
  const refresh = () => {
    const snapshot = applyThemeViewport(webApp, root.style);
    if (root.dataset) {
      root.dataset.tgColorScheme = snapshot.colorScheme;
    }
    if (typeof options.onChange === "function") {
      options.onChange(snapshot);
    }
    return snapshot;
  };

  const onTheme = () => refresh();
  const onViewport = () => refresh();
  const onSafeArea = () => refresh();
  const onContentSafeArea = () => refresh();

  webApp.onEvent("themeChanged", onTheme);
  webApp.onEvent("viewportChanged", onViewport);
  webApp.onEvent("safeAreaChanged", onSafeArea);
  webApp.onEvent("contentSafeAreaChanged", onContentSafeArea);

  refresh();

  return {
    get disposed() {
      return disposed;
    },
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      webApp.offEvent("themeChanged", onTheme);
      webApp.offEvent("viewportChanged", onViewport);
      webApp.offEvent("safeAreaChanged", onSafeArea);
      webApp.offEvent("contentSafeAreaChanged", onContentSafeArea);
    },
  };
}
