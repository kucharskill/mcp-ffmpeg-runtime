import { open } from "node:fs/promises";
import { extname } from "node:path";
export async function isNativeExecutable(file, platform = process.platform) {
  if (/\.(?:cmd|bat|sh|bash|zsh|fish|ps1|py|js|mjs|cjs)$/i.test(extname(file)))
    return false;
  let handle;
  try {
    handle = await open(file, "r");
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, 64, 0);
    if (bytesRead < 4) return false;
    if (platform === "win32") {
      if (header.toString("ascii", 0, 2) !== "MZ" || bytesRead < 64)
        return false;
      const offset = header.readUInt32LE(60);
      if (offset < 64 || offset > 1048576) return false;
      const signature = Buffer.alloc(4);
      await handle.read(signature, 0, 4, offset);
      return signature.equals(Buffer.from([0x50, 0x45, 0, 0]));
    }
    if (platform === "linux")
      return header
        .subarray(0, 4)
        .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    if (platform === "darwin")
      return [
        "feedface",
        "cefaedfe",
        "feedfacf",
        "cffaedfe",
        "cafebabe",
        "bebafeca",
        "cafebabf",
        "bfbafeca",
      ].includes(header.subarray(0, 4).toString("hex"));
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}
