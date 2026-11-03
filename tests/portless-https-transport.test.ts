import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";

for (const mode of ["default", "http1"] as const) {
  test(`Portless HTTPS ${mode} supports WebSockets and subsequent page requests`, async () => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node.js is required for the Portless transport test");
    const directory = mkdtempSync(path.join(import.meta.dirname, ".portless-transport-"));
    const env = { ...process.env };
    if (mode === "http1") env.PORTLESS_HTTP2 = "0";
    else delete env.PORTLESS_HTTP2;
    const child = Bun.spawn(
      [
        node,
        path.join(import.meta.dirname, "fixtures/portless-https-transport.mjs"),
        mode,
        directory,
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const killTimer = setTimeout(() => child.kill(), 12000);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      const result = JSON.parse(stdout);
      expect(result.protocol).toBe(mode === "http1" ? "http/1.1" : "h2");
      expect(result.webSocketEcho).toBe(true);
      expect(result.pages).toBe(50);
      expect(result.errors).toEqual([]);
      if (mode === "default") {
        expect(result.sessionErrors).toHaveLength(1);
        expect(result.sessionErrors[0]).toContain("HTTP/2 session error:");
        expect(result.sessionErrors[0]).toContain("code=ERR_HTTP2_ERROR");
      } else {
        expect(result.sessionErrors).toEqual([]);
      }
    } finally {
      clearTimeout(killTimer);
      child.kill();
      await child.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15000);
}
