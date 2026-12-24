// Starts the real Python files from api/, connected to the local stand-in for Supabase.
import { spawn } from "node:child_process";

const root = new URL("../../", import.meta.url).pathname;
const RUNNER = `
import importlib.util, sys, threading
from http.server import ThreadingHTTPServer
ports = []
for name in sys.argv[2:]:
    spec = importlib.util.spec_from_file_location("api_" + name, sys.argv[1] + "api/" + name + ".py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    server = ThreadingHTTPServer(("127.0.0.1", 0), module.handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    ports.append(server.server_port)
print(*ports, flush=True)
threading.Event().wait()
`;

export async function startApi(server, names) {
  const python = spawn("python3", ["-c", RUNNER, root, ...names], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", SUPABASE_URL: server.url, SUPABASE_ANON_KEY: "anon-key", SYNTGRID_ORIGIN: "https://syntgrid.vercel.app" }
  });
  let errors = "";
  python.stderr.on("data", (chunk) => { errors += chunk; });
  const ports = await new Promise((resolve, reject) => {
    python.stdout.once("data", (chunk) => resolve(String(chunk).trim().split(" ")));
    python.once("exit", () => reject(new Error(errors)));
  });
  return { urls: Object.fromEntries(names.map((name, i) => [name, `http://127.0.0.1:${ports[i]}/api/${name}`])), stop: () => python.kill(), errors: () => errors };
}
