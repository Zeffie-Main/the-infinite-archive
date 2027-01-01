import { fork, spawn, type ChildProcess, type ForkOptions } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface Launch {
  file: string;
  args: string[];
}

export function forkLocalAiWatcher(launch: Launch, key: string): ChildProcess {
  const path = fileURLToPath(import.meta.url);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LLAMA_/iu.test(name)));
  const options: ForkOptions & { windowsHide: boolean } = {
    execArgv: path.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [],
    env: { ...env, LLAMA_API_KEY: key },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  };
  const watcher = fork(path, [], options);
  watcher.send(launch, (error) => {
    if (error && watcher.connected) watcher.disconnect();
  });
  return watcher;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url && process.send) {
  let engine: ChildProcess | undefined;
  process.once("disconnect", () => {
    if (engine) engine.kill("SIGKILL");
    else process.exit(0);
  });
  process.once("message", ({ file, args }: Launch) => {
    if (!process.connected) return;
    engine = spawn(file, args, { shell: false, windowsHide: true, stdio: "ignore" });
    engine.once("spawn", () => {
      if (process.connected) process.send?.(engine?.pid, () => {});
    });
    engine.once("error", () => process.exit(1));
    engine.once("exit", (code) => process.exit(code ?? 1));
  });
}
