import { normalizeClientConfig } from "../shared/client-config.mjs";

function loadShellScript(source: string) {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = source;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Pocket startup resource unavailable"));
    document.head.append(script);
  });
}

async function openPocket() {
  // Independent requests let theme/language apply while the profile is pending.
  // No application module may read the profile until its script has succeeded.
  await Promise.all([
    loadShellScript("/client-config.js"),
    loadShellScript("/theme.js"),
    loadShellScript("/language.js?v=boot"),
  ]);
  if (!globalThis.POCKET_CLIENT_CONFIG) throw new Error("Pocket client configuration unavailable");
  normalizeClientConfig(globalThis.POCKET_CLIENT_CONFIG);
  // A CSS-free entry makes Vite load the application's CSS dynamically rather
  // than placing a render-blocking stylesheet ahead of the HTML boot screen.
  await import("./main");
}

void openPocket().catch(() => {
  // Keep the original shell and explicit, deep-link-preserving reload. A late
  // resource or online event never reloads an application with unsent input.
  document.getElementById("pocket-boot")?.setAttribute("data-startup-state", "unavailable");
});
