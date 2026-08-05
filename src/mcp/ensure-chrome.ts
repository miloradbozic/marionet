import { spawn } from "node:child_process";

export async function isCdpReachable(cdpEndpoint: string): Promise<boolean> {
  try {
    const res = await fetch(`${cdpEndpoint}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureChrome(cdpEndpoint: string): Promise<void> {
  if (await isCdpReachable(cdpEndpoint)) return;

  console.log("Chrome not detected — starting Chrome...");
  const child = spawn(
    "google-chrome",
    ["--remote-debugging-port=9222", "--user-data-dir=/tmp/marionet-chrome"],
    { detached: true, stdio: "ignore" },
  );
  child.unref();

  // Poll until CDP responds (up to 10s)
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isCdpReachable(cdpEndpoint)) return;
  }
  throw new Error(`Chrome did not become reachable at ${cdpEndpoint} after 10s`);
}
